import type { Logger } from 'pino';
import { unlessAborted } from '../core/abort.ts';
import { PeriscopeError, toPeriscopeError } from '../core/errors.ts';
import { toJson } from '../core/values.ts';
import type {
    DocumentStream,
    ExecutionContext,
    FileReference,
    ResultStream,
    TabularStream,
} from '../sources/adapter.ts';
import { SchemaInferrer } from './infer.ts';
import { type NdjsonPartResult, NdjsonPartWriter, type PartResult } from './ndjson.ts';
import type { StoreDescriptor } from './parquet/protocol.ts';
import { ParquetPartWriter, sliceRows } from './parquet/sink.ts';
import { putJson, type ResultStore } from './store/store.ts';
import {
    type BlockIndex,
    type ColumnInfo,
    type JobState,
    MANIFEST_PATH,
    type Manifest,
    type PartInfo,
    partIndexPath,
    partPath,
    type ResultError,
    STATE_PATH,
} from './types.ts';

export const FIRST_PART_ROWS = 5_000;
export const FIRST_PART_MS = 5_000;
export const HEARTBEAT_MS = 5_000;
/** A row of this size begins a new part if it could take the open one beyond its target size. */
const LARGE_ROW_BYTES = 4 * 1024 * 1024;

interface PartWriter {
    readonly rowCount: number;
    readonly bytes: number;
    /** Block positions come with a format that has no index of its own. */
    finish(): Promise<PartResult & Partial<NdjsonPartResult>>;
    abort(): Promise<void>;
}

export interface JobOptions {
    store: ResultStore;
    storeDescriptor: StoreDescriptor;
    partBytes: number;
    maxResultBytes: number;
    log: Logger;
    fileReference: (resultId: string, reference: FileReference) => string;
}

/** Marks a result as ended, in place: a query cut off by `cancelled` is cancelled, any other error fails it. */
export const concludeResult = (manifest: Manifest, state: JobState, error?: PeriscopeError): void => {
    const status = error === undefined ? 'succeeded' : error.code === 'cancelled' ? 'cancelled' : 'failed';
    manifest.status = status;
    state.status = status;
    manifest.rowCount = manifest.files.reduce((sum, part) => sum + part.rowCount, 0);
    manifest.completedAt = new Date().toISOString();
    if (!error) return;
    const failure: ResultError = { code: error.code, message: error.message, partial: manifest.files.length > 0 };
    manifest.error = failure;
    state.error = failure;
};

/**
 * Iterates `source` until the signal fires, then throws the abort reason without waiting for the source. The
 * source is told to stop through the same signal; a client that ignores it, or is stuck in a call, is left
 * behind and cannot hold the job.
 */
async function* untilAborted<T>(source: AsyncIterable<T>, signal: AbortSignal): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]();
    let done = false;
    try {
        for (;;) {
            const next = await unlessAborted(iterator.next(), signal);
            if (next.done) {
                done = true;
                return;
            }
            yield next.value;
            // The consumer has written the batch. After an abort the source is not asked for another one: it
            // was told to stop while it had nothing running, and a new read would start work nobody cancels.
            if (signal.aborted) throw signal.reason;
        }
    } finally {
        // lets the source release what it holds; after an abort that goes on without the job waiting for it
        if (!done) await unlessAborted(Promise.resolve(iterator.return?.()), signal).catch(() => undefined);
    }
}

/**
 * Runs one query to completion: streams batches from the source into parts, writes
 * indexes, keeps the public manifest and the internal state up to date, and enforces
 * duration, size and cancellation. Once the query is aborted the job ends, whether or not
 * the source reacts.
 */
export class Job {
    readonly #options: JobOptions;
    readonly manifest: Manifest;
    readonly state: JobState;
    readonly #controller = new AbortController();
    readonly #started = Date.now();
    readonly #listeners = new Set<() => void>();
    readonly #costs: Record<string, number> = {};
    #heartbeat: NodeJS.Timeout | undefined;
    #persisting: Promise<void> = Promise.resolve();
    #stored: { manifest: Manifest; state: JobState } | undefined;
    #inferrer: SchemaInferrer | undefined;
    #writer: PartWriter | undefined;

    constructor(manifest: Manifest, state: JobState, options: JobOptions) {
        this.manifest = manifest;
        this.state = state;
        this.#options = options;
    }

    get signal(): AbortSignal {
        return this.#controller.signal;
    }

    /**
     * The manifest and state as last written to the store. Callers see only this, so a
     * status never runs ahead of the manifest that exports and other replicas read.
     */
    get stored(): { manifest: Manifest; state: JobState } | undefined {
        return this.#stored;
    }

    /** Notifies `listener` whenever a new manifest is stored. Returns an unsubscribe function. */
    onChange(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }

    cancel(): void {
        this.state.cancelRequested = true;
        this.#controller.abort(new PeriscopeError('cancelled', 'Query cancelled'));
    }

    /** Stops the query because the server shuts down; it fails like a stopped replica, to be run again. */
    interrupt(): void {
        this.#controller.abort(
            new PeriscopeError('internal', 'Periscope restarted while the query was running; run the query again')
        );
    }

    context(deadline: number, log: Logger): ExecutionContext {
        return {
            signal: this.#controller.signal,
            deadline,
            log,
            addCost: (cost) => {
                for (const [key, value] of Object.entries(cost)) this.#costs[key] = (this.#costs[key] ?? 0) + value;
            },
            fileReference: (reference) => this.#options.fileReference(this.manifest.resultId, reference),
        };
    }

    #notify(): void {
        for (const listener of this.#listeners) listener();
    }

    /** Persists manifest and state; serialized so writes never interleave. */
    persist(): Promise<void> {
        this.state.heartbeatAt = new Date().toISOString();
        this.state.stats = {
            elapsedMs: Date.now() - this.#started,
            ...(Object.keys(this.#costs).length ? { sourceCost: { ...this.#costs } } : {}),
        };
        const manifest = structuredClone(this.manifest);
        const state = structuredClone(this.state);
        const prefix = this.manifest.resultId;
        this.#persisting = this.#persisting
            .catch(() => undefined)
            .then(async () => {
                await putJson(this.#options.store, `${prefix}/${STATE_PATH}`, state);
                await putJson(this.#options.store, `${prefix}/${MANIFEST_PATH}`, manifest);
                this.#stored = { manifest, state };
                this.#notify();
            });
        return this.#persisting;
    }

    async run(open: () => Promise<ResultStream>, deadline: number): Promise<void> {
        const timer = setTimeout(
            () => this.#controller.abort(new PeriscopeError('timeout', 'Maximum query duration exceeded')),
            Math.max(deadline - Date.now(), 0)
        );
        this.#heartbeat = setInterval(() => void this.persist().catch(() => undefined), HEARTBEAT_MS);
        this.manifest.status = 'running';
        this.state.status = 'running';
        try {
            // inside the try: a store that fails here must not leave the timers running and the result as running
            await this.persist();
            this.#throwIfAborted();
            const stream = await unlessAborted(open(), this.#controller.signal);
            this.manifest.format = stream.format;
            if (stream.format === 'ndjson') this.manifest.compression = 'gzip';
            else delete this.manifest.compression;
            await this.#consume(stream);
            // sources may end their stream quietly when aborted; the result is then cut off, not complete
            this.#throwIfAborted();
            const last = this.#writer;
            this.#writer = undefined;
            if (last && last.rowCount > 0) await this.#closePart(last, stream);
            else await last?.abort();
            this.#finishSchema(stream);
            if (stream.format === 'ndjson') this.#documentExtras(stream);
            concludeResult(this.manifest, this.state);
        } catch (error) {
            await this.#writer?.abort().catch(() => undefined);
            this.#writer = undefined;
            const reason = this.#controller.signal.aborted ? this.#controller.signal.reason : error;
            const failure = toPeriscopeError(reason, 'source_error');
            if (failure.code !== 'cancelled' && failure.cause !== undefined) {
                this.#options.log.warn({ err: failure, resultId: this.manifest.resultId }, 'query failed');
            }
            concludeResult(this.manifest, this.state, failure);
        } finally {
            clearTimeout(timer);
            clearInterval(this.#heartbeat);
            await this.persist().catch((error: unknown) =>
                this.#options.log.error({ err: error, resultId: this.manifest.resultId }, 'failed to persist result')
            );
        }
    }

    #throwIfAborted(): void {
        if (this.#controller.signal.aborted) throw this.#controller.signal.reason;
    }

    async #consume(stream: ResultStream): Promise<void> {
        const firstPartStarted = Date.now();
        const isFull = (w: PartWriter): boolean => w.bytes >= this.#options.partBytes;
        const isTooFullFor =
            (bytes: number) =>
            (w: PartWriter): boolean =>
                bytes >= LARGE_ROW_BYTES && w.rowCount > 0 && w.bytes + bytes > this.#options.partBytes;
        const isFirstDue = (w: PartWriter): boolean =>
            this.manifest.files.length === 0 &&
            (w.rowCount >= FIRST_PART_ROWS || (w.rowCount > 0 && Date.now() - firstPartStarted >= FIRST_PART_MS));
        const closeIf = async (isDue: (w: PartWriter) => boolean): Promise<void> => {
            const writer = this.#writer;
            if (!writer || !isDue(writer)) return;
            this.#writer = undefined;
            await this.#closePart(writer, stream);
        };
        // a part that is full closes within a batch, which may be large; the first one closes early between batches
        if (stream.format === 'parquet') {
            this.manifest.schema = { columns: stream.columns.map((c) => c.info) };
            for await (const batch of untilAborted(stream.batches, this.#controller.signal)) {
                for (const slice of sliceRows(batch)) {
                    this.#throwIfAborted();
                    await closeIf(isTooFullFor(slice.estimatedBytes));
                    const writer = (this.#writer as ParquetPartWriter | undefined) ?? (await this.#openParquet(stream));
                    this.#writer = writer;
                    await writer.add(slice);
                    this.#progress(writer, slice.rows.length);
                    await closeIf(isFull);
                }
                await closeIf(isFirstDue);
            }
        } else {
            this.#inferrer = new SchemaInferrer();
            for await (const batch of untilAborted(stream.batches, this.#controller.signal)) {
                this.#throwIfAborted();
                for (const document of batch) {
                    const line = toJson(document);
                    await closeIf(isTooFullFor(Buffer.byteLength(line)));
                    const writer = (this.#writer as NdjsonPartWriter | undefined) ?? this.#openNdjson();
                    this.#writer = writer;
                    this.#inferrer.observe(document);
                    await writer.add(line);
                    this.#progress(writer, 1);
                    await closeIf(isFull);
                }
                await closeIf(isFirstDue);
            }
        }
    }

    #progress(writer: PartWriter, rows: number): void {
        this.state.progress.rows += rows;
        const bytes = this.manifest.bytes + writer.bytes;
        this.state.progress.bytes = bytes;
        if (bytes > this.#options.maxResultBytes) {
            throw new PeriscopeError(
                'too_large',
                `Result exceeds the maximum size of ${this.#options.maxResultBytes} bytes; narrow the query`
            );
        }
    }

    #openParquet(stream: TabularStream): Promise<ParquetPartWriter> {
        const path = `${this.manifest.resultId}/${partPath(this.manifest.files.length, 'parquet')}`;
        return ParquetPartWriter.open(this.#options.storeDescriptor, path, stream.columns);
    }

    #openNdjson(): NdjsonPartWriter {
        const path = `${this.manifest.resultId}/${partPath(this.manifest.files.length, 'ndjson')}`;
        return new NdjsonPartWriter(this.#options.store.appendWriter(path));
    }

    async #closePart(writer: PartWriter, stream: ResultStream): Promise<void> {
        const number = this.manifest.files.length;
        const result = await writer.finish();
        const file = partPath(number, stream.format);
        const indexPath = result.blocks && partIndexPath(number);
        if (indexPath && result.blocks) {
            const index: BlockIndex = {
                version: 1,
                file,
                unit: 'gzip-member',
                columns: ['rowStart', 'rowCount', 'byteOffset', 'byteLength'],
                blocks: result.blocks,
            };
            await putJson(this.#options.store, `${this.manifest.resultId}/${indexPath}`, index);
        }
        const rowStart = this.manifest.files.reduce((sum, part) => sum + part.rowCount, 0);
        const part: PartInfo = {
            path: file,
            rowStart,
            rowCount: result.rowCount,
            bytes: result.bytes,
            sha256: result.sha256,
            ...(indexPath ? { index: indexPath } : {}),
        };
        this.manifest.files.push(part);
        this.manifest.bytes += result.bytes;
        this.state.progress.files = this.manifest.files.length;
        if (stream.format === 'ndjson') this.#finishSchema(stream);
        await this.persist();
    }

    #finishSchema(stream: ResultStream): void {
        if (stream.format === 'ndjson' && this.#inferrer) {
            const columns: ColumnInfo[] = this.#inferrer.columns();
            this.manifest.schema = { columns };
        }
    }

    #documentExtras(stream: DocumentStream): void {
        if (stream.mayContainDuplicates?.()) this.manifest.mayContainDuplicates = true;
        if (stream.limitReached?.()) this.manifest.limitReached = true;
        const totals = stream.blobTotals?.();
        if (totals) {
            this.manifest.blobCount = totals.count;
            this.manifest.blobBytes = totals.bytes;
        }
    }
}
