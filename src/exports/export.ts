import { setTimeout as sleep } from 'node:timers/promises';
import {
    type ArtifactTarget,
    type Destination,
    type OutgoingFile,
    type TargetLimits,
    unconfirmed,
} from '../artifacts/target.ts';
import { unlessAborted } from '../core/abort.ts';
import { PeriscopeError, toPeriscopeError } from '../core/errors.ts';
import type { Loggers } from '../core/logger.ts';
import { putJson, type ResultStore } from '../results/store/store.ts';
import { concludeExport, type ExportState, exportStatePath } from './state.ts';

const HEARTBEAT_MS = 5_000;
/** No link works longer than an hour. */
const MAX_EXPORT_MS = 3_600_000;
/** How long the last step may take. It is not cut off by a cancellation, so that its outcome is known. */
const COMPLETE_MS = 120_000;
/** The longest pause between two attempts to store the outcome; well below the age at which a heartbeat is stale. */
const MAX_STORE_PAUSE_MS = 15_000;

const megabytes = (bytes: number): string => `${(bytes / 1e6).toFixed(1)} MB`;

const checkLimits = (files: OutgoingFile[], bytes: number, limits: TargetLimits): void => {
    const largest = files.reduce((max, file) => Math.max(max, file.size), 0);
    const over = [
        files.length > limits.files && `${files.length} files, of at most ${limits.files}`,
        bytes > limits.totalBytes && `${megabytes(bytes)} in total, of at most ${megabytes(limits.totalBytes)}`,
        largest > limits.fileBytes && `a file of ${megabytes(largest)}, of at most ${megabytes(limits.fileBytes)}`,
    ].filter((reason) => reason !== false);
    if (over.length === 0) return;
    throw new PeriscopeError(
        'too_large',
        `The export is larger than the artifact may be: ${over.join('; ')}. Nothing was uploaded. ` +
            'Narrow the query (fewer rows or columns, a shorter period) or name fewer files, and export again'
    );
};

export interface ExportOptions {
    store: ResultStore;
    target: ArtifactTarget;
    /** Finds out what goes out, with the size of every file. */
    collect: (signal: AbortSignal) => Promise<OutgoingFile[]>;
    loggers: Loggers;
}

/** One export on its way: runs in the replica that started it, and keeps its state in the result store up to date. */
export class Export {
    readonly state: ExportState;
    readonly #options: ExportOptions;
    readonly #controller = new AbortController();
    #persisting: Promise<void> = Promise.resolve();
    #stored: ExportState | undefined;

    constructor(state: ExportState, options: ExportOptions) {
        this.state = state;
        this.#options = options;
    }

    /** The state as callers see it: progress as it is, but an end only once the store and thus every replica has it. */
    snapshot(): ExportState {
        const shown = this.#stored && this.#stored.status !== this.state.status ? this.#stored : this.state;
        return structuredClone(shown);
    }

    cancel(): void {
        this.#controller.abort(new PeriscopeError('cancelled', 'Export cancelled'));
    }

    /** Stops the export because the server shuts down. */
    interrupt(): void {
        this.#controller.abort(
            new PeriscopeError(
                'internal',
                'Periscope restarted while the export was running; export again to a new target'
            )
        );
    }

    /** Stores the state; serialized so writes never interleave. */
    persist(): Promise<void> {
        this.state.heartbeatAt = new Date().toISOString();
        const state = structuredClone(this.state);
        this.#persisting = this.#persisting
            .catch(() => undefined)
            .then(async () => {
                await putJson(this.#options.store, exportStatePath(state.resultId, state.exportId), state);
                this.#stored = state;
            });
        return this.#persisting;
    }

    /** Runs to the end and never throws; the state says how it went. */
    async run(): Promise<void> {
        const { loggers, target } = this.#options;
        const { resultId, exportId } = this.state;
        const heartbeat = setInterval(() => void this.persist().catch(() => undefined), HEARTBEAT_MS);
        const deadline = setTimeout(
            () => this.#controller.abort(new PeriscopeError('timeout', 'The export took longer than an hour')),
            MAX_EXPORT_MS
        );
        let outcome: Destination | PeriscopeError;
        try {
            outcome = await this.#transfer(this.#controller.signal);
        } catch (error) {
            outcome = toPeriscopeError(error);
            if (outcome.cause !== undefined) {
                loggers.log.warn({ err: outcome, resultId, exportId }, 'export failed');
            }
            await target
                .discard()
                .catch((failure: unknown) =>
                    loggers.log.warn({ err: failure, resultId, exportId }, 'failed to clear away an export')
                );
        } finally {
            clearInterval(heartbeat);
            clearTimeout(deadline);
        }
        concludeExport(this.state, outcome);
        await this.#storeOutcome();
    }

    /**
     * Stores how the export ended, for as long as it takes: what the store does not know, a sweep would later report
     * differently. If the process stops before, the sweep closes the export, and only the sweep.
     */
    async #storeOutcome(): Promise<void> {
        const { resultId, exportId } = this.state;
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.persist();
            } catch (error) {
                this.#options.loggers.log.error(
                    { err: error, resultId, exportId },
                    'failed to store the outcome of an export, trying again'
                );
            }
            await sleep(Math.min(1_000 * 2 ** attempt, MAX_STORE_PAUSE_MS), undefined, { ref: false });
        }
    }

    async #transfer(signal: AbortSignal): Promise<Destination> {
        const { target, collect } = this.#options;
        const limits = await target.prepare(signal);
        const files = await unlessAborted(collect(signal), signal);
        const bytes = files.reduce((sum, file) => sum + file.size, 0);
        checkLimits(files, bytes, limits);
        this.state.total = { files: files.length, bytes };
        const { progress } = this.state;
        for (const file of files) {
            const before = progress.bytes;
            await target.write(file, {
                signal,
                onBytes: (written) => {
                    progress.bytes = before + written;
                },
            });
            progress.files++;
            progress.bytes = before + file.size;
        }
        // noted before it happens: if this replica stops from here on, the export may be complete all the same
        this.state.publishing = true;
        await unlessAborted(this.persist(), signal);
        return this.#complete({ files: files.length, bytes });
    }

    async #complete(total: { files: number; bytes: number }): Promise<Destination> {
        const limit = new AbortController();
        const timer = setTimeout(
            () => limit.abort(unconfirmed('the artifact service did not confirm the new version in time')),
            COMPLETE_MS
        );
        try {
            return await this.#options.target.complete(total, limit.signal);
        } finally {
            clearTimeout(timer);
        }
    }
}
