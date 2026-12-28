import type { ArtifactTarget, OutgoingFile } from '../artifacts/target.ts';
import { PeriscopeError } from '../core/errors.ts';
import { newExportId } from '../core/ids.ts';
import type { Loggers } from '../core/logger.ts';
import type { Caller } from '../results/service.ts';
import type { ResultStore } from '../results/store/store.ts';
import type { Manifest } from '../results/types.ts';
import type { FileProvider, FileReference } from '../sources/adapter.ts';
import { Export } from './export.ts';
import { originalsOf, partsOf } from './files.ts';
import { auditExportEnd, type ExportState, exportCancelPath, listExportIds, readExport } from './state.ts';

export interface ExportServiceOptions {
    store: ResultStore;
    maxConcurrentExportsPerUser: number;
    loggers: Loggers;
}

export interface ExportRequest {
    manifest: Manifest;
    target: ArtifactTarget;
    /** Original files of the source, instead of the parts of the result. */
    originals?: { provider: FileProvider; references: FileReference[] };
    caller: Caller;
}

const POLL_MS = 250;
/** How long `cancel` waits for an export of this replica to end. */
const CANCEL_WAIT_MS = 2_000;
/** The same for an export of another replica, which looks for cancel markers every 5 s. */
const REMOTE_CANCEL_WAIT_MS = 7_000;
/** How long a shutdown waits until interrupted exports have stored how they ended. */
const SHUTDOWN_WAIT_MS = 5_000;

const checkExportable = (manifest: Manifest, isWhole: boolean): void => {
    if (manifest.status === 'expired') {
        throw new PeriscopeError('expired', `Result '${manifest.resultId}' has expired; run the query again`);
    }
    if (manifest.status === 'queued' || manifest.status === 'running') {
        throw new PeriscopeError('invalid_argument', 'The query is still running; wait for its end with get_result');
    }
    if (isWhole && manifest.status !== 'succeeded' && manifest.files.length === 0) {
        throw new PeriscopeError('invalid_argument', `The query ${manifest.status} without rows; nothing to export`);
    }
};

/**
 * Exports of results. Like a query, an export runs in the replica that started it and keeps its state in the result
 * store, where every replica finds it and can ask for its cancellation. Its link is only in the memory of that one
 * replica: if it dies, the export has failed, and the agent starts it again.
 */
export class ExportService {
    readonly #options: ExportServiceOptions;
    readonly #exports = new Map<string, { running: Export; ended: Promise<void> }>();
    #closing = false;

    constructor(options: ExportServiceOptions) {
        this.#options = options;
    }

    /** Starts an export and returns its ID; everything that can go wrong from here on is in its state. */
    async start({ manifest, target, originals, caller }: ExportRequest): Promise<string> {
        if (this.#closing) {
            throw new PeriscopeError('internal', 'Periscope is shutting down; export again');
        }
        checkExportable(manifest, originals === undefined);
        const { store, loggers, maxConcurrentExportsPerUser } = this.#options;
        const active = [...this.#exports.values()].filter(({ running }) => running.state.creator === caller.oid).length;
        if (active >= maxConcurrentExportsPerUser) {
            throw new PeriscopeError(
                'limit_exceeded',
                `Too many concurrent exports (${active}) for this sign-in: every export that runs under it counts, also one ` +
                    'that somebody else who shares the sign-in started. Export again in a moment, or cancel one of your own'
            );
        }
        const now = new Date().toISOString();
        const { resultId, source } = manifest;
        const state: ExportState = {
            version: 1,
            exportId: newExportId(),
            resultId,
            source,
            creator: caller.oid,
            status: 'running',
            startedAt: now,
            heartbeatAt: now,
            progress: { files: 0, bytes: 0 },
        };
        const collect = async (signal: AbortSignal): Promise<OutgoingFile[]> => {
            if (!originals) return partsOf(store, manifest);
            const files = await originalsOf(originals.provider, originals.references, signal);
            state.paths = files.map((file) => file.path);
            return files;
        };
        const running = new Export(state, { store, target, collect, loggers });
        const stored = running.persist();
        // known before the first await, so that a start at the same time counts it and a shutdown reaches it
        const ended = stored.then(
            async () => {
                await running.run();
                auditExportEnd(loggers, state);
            },
            () => undefined
        );
        this.#exports.set(state.exportId, { running, ended });
        void ended.finally(() => this.#exports.delete(state.exportId));
        await stored;
        loggers.audit.info(
            {
                resultId,
                exportId: state.exportId,
                source,
                user: caller.oid,
                ...(originals ? { originals: originals.references.map((reference) => reference.name) } : {}),
            },
            'export.start'
        );
        return state.exportId;
    }

    /** The state of one export, waiting up to `waitMs` for its end. */
    async get(resultId: string, exportId: string, waitMs = 0): Promise<ExportState> {
        const [state] = await this.#read(resultId, [exportId], waitMs);
        if (!state) throw new PeriscopeError('not_found', `Unknown export '${exportId}'`);
        return state;
    }

    /**
     * All exports of a result: those that run first, then the latest first. Waits up to `waitMs` until one of those
     * that run has ended.
     */
    async list(resultId: string, waitMs = 0): Promise<ExportState[]> {
        const states = await this.#read(resultId, await listExportIds(this.#options.store, resultId), waitMs);
        const isRunning = ({ status }: ExportState): number => Number(status === 'running');
        return states.sort((a, b) => isRunning(b) - isRunning(a) || b.startedAt.localeCompare(a.startedAt));
    }

    async #read(resultId: string, exportIds: string[], waitMs: number): Promise<ExportState[]> {
        const until = Date.now() + waitMs;
        const states = new Map<string, ExportState>();
        const load = async (ids: string[]): Promise<void> => {
            await Promise.all(
                ids.map(async (id) => {
                    const local = this.#exports.get(id)?.running.snapshot();
                    const state = local ?? (await readExport(this.#options.store, resultId, id));
                    if (state) states.set(id, state);
                })
            );
        };
        const active = (): string[] =>
            [...states.values()].filter((state) => state.status === 'running').map((state) => state.exportId);
        await load(exportIds);
        const running = active();
        while (running.length > 0 && active().length === running.length && Date.now() < until) {
            await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, Math.max(until - Date.now(), 0))));
            await load(running);
        }
        return [...states.values()];
    }

    /** Cancels all exports of a result that still run, and returns all its exports. */
    async cancel(resultId: string): Promise<ExportState[]> {
        let wait = 0;
        for (const { exportId, status } of await this.list(resultId)) {
            if (status !== 'running') continue;
            const local = this.#exports.get(exportId);
            if (local) local.running.cancel();
            else {
                await this.#options.store.put(exportCancelPath(resultId, exportId), '{}\n', 'application/json');
            }
            wait = Math.max(wait, local ? CANCEL_WAIT_MS : REMOTE_CANCEL_WAIT_MS);
        }
        const until = Date.now() + wait;
        let states = await this.list(resultId, wait);
        while (states.some((state) => state.status === 'running') && Date.now() < until) {
            states = await this.list(resultId, until - Date.now());
        }
        return states;
    }

    /** Remote cancellation: running exports look for a marker written by another replica. */
    async pollRemoteCancellations(): Promise<void> {
        for (const [exportId, { running }] of this.#exports) {
            const path = exportCancelPath(running.state.resultId, exportId);
            const marker = await this.#options.store.head(path).catch(() => undefined);
            if (marker) running.cancel();
        }
    }

    /** Ends running exports on shutdown and waits until that is stored. */
    async shutdown(): Promise<void> {
        this.#closing = true;
        const ended = [...this.#exports.values()].map((entry) => {
            entry.running.interrupt();
            return entry.ended;
        });
        await Promise.race([
            Promise.allSettled(ended),
            new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref()),
        ]);
    }
}
