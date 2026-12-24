import { type Destination, unconfirmed } from '../artifacts/target.ts';
import { PeriscopeError } from '../core/errors.ts';
import type { Loggers } from '../core/logger.ts';
import { getJson, getVersionedJson, type ResultStore } from '../results/store/store.ts';

/**
 * What the result store knows about the exports of a result: `<resultId>/exports/<exportId>.json`, internal. The
 * link of an export is never part of it, so an export cannot be taken up by another replica.
 */

/** `unconfirmed`: everything was written, but whether the target took it as complete is not known. */
export type ExportStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'unconfirmed';

export interface ExportState {
    version: 1;
    exportId: string;
    resultId: string;
    source: string;
    creator: string;
    status: ExportStatus;
    startedAt: string;
    heartbeatAt: string;
    completedAt?: string;
    /** Known once the files have been looked at. */
    total?: { files: number; bytes: number };
    progress: { files: number; bytes: number };
    /** Set once all files are out and the target is about to be told that they are complete. */
    publishing?: boolean;
    /** The names original files were given, in the order they were asked for. */
    paths?: string[];
    destination?: Destination;
    error?: { code: string; message: string };
}

const DIRECTORY = 'exports';
const STATE_FILE = /^(e_[0-9A-Za-z]{22})\.json$/;

/** A heartbeat older than this means the replica running the export is gone. */
const STALE_MS = 30_000;
/** When a sweep stores that; as for queries, long after readers take the export as failed. */
const CLOSE_ORPHAN_MS = 5 * 60_000;

export const exportStatePath = (resultId: string, exportId: string): string =>
    `${resultId}/${DIRECTORY}/${exportId}.json`;
export const exportCancelPath = (resultId: string, exportId: string): string =>
    `${resultId}/${DIRECTORY}/${exportId}.cancel`;

export const isOrphaned = (state: ExportState, staleMs = STALE_MS): boolean =>
    state.status === 'running' && Date.now() - Date.parse(state.heartbeatAt) > staleMs;

/** Marks an export as ended, in place. */
export const concludeExport = (state: ExportState, outcome: Destination | PeriscopeError): void => {
    state.completedAt = new Date().toISOString();
    if (!(outcome instanceof PeriscopeError)) {
        state.status = 'succeeded';
        state.destination = outcome;
        return;
    }
    state.status = outcome.code === 'cancelled' || outcome.code === 'unconfirmed' ? outcome.code : 'failed';
    state.error = { code: outcome.code, message: outcome.message };
};

/** Marks an export whose replica died as ended, in place. */
const concludeOrphan = (state: ExportState): void =>
    concludeExport(
        state,
        state.publishing
            ? unconfirmed('the replica running this export stopped before the end was confirmed')
            : new PeriscopeError('internal', 'The replica running this export stopped; export again to a new target')
    );

/** The export as a reader sees it: one whose replica died has ended. */
export const readExport = async (
    store: ResultStore,
    resultId: string,
    exportId: string
): Promise<ExportState | undefined> => {
    const state = await getJson<ExportState>(store, exportStatePath(resultId, exportId));
    if (state && isOrphaned(state)) concludeOrphan(state);
    return state;
};

export const listExportIds = async (store: ResultStore, resultId: string): Promise<string[]> =>
    (await store.list(`${resultId}/${DIRECTORY}`)).flatMap((name) => STATE_FILE.exec(name)?.[1] ?? []);

export const auditExportEnd = (loggers: Loggers, state: ExportState): void => {
    const { destination } = state;
    loggers.audit.info(
        {
            resultId: state.resultId,
            exportId: state.exportId,
            source: state.source,
            user: state.creator,
            status: state.status,
            files: state.progress.files,
            bytes: state.progress.bytes,
            elapsedMs: Date.parse(state.completedAt ?? state.heartbeatAt) - Date.parse(state.startedAt),
            ...(destination && 'artifact' in destination
                ? { artifact: destination.artifact.id, artifactVersion: destination.artifact.version }
                : destination),
            ...(state.error ? { error: state.error.code } : {}),
        },
        'export.end'
    );
};

/**
 * For the sweep of the result store: closes exports whose replica died, so that each gets its `export.end` in the
 * audit log. Returns whether the result is still being exported.
 */
export const sweepExports = async (store: ResultStore, resultId: string, loggers: Loggers): Promise<boolean> => {
    let running = false;
    for (const exportId of await listExportIds(store, resultId)) {
        const path = exportStatePath(resultId, exportId);
        const stored = await getVersionedJson<ExportState>(store, path);
        const state = stored?.value;
        if (state?.status !== 'running') continue;
        if (!isOrphaned(state, CLOSE_ORPHAN_MS)) {
            running = true;
            continue;
        }
        concludeOrphan(state);
        // a replica that was only cut off from the store may tell the outcome in this moment; then it is right
        if (await stored?.replace(state)) auditExportEnd(loggers, state);
    }
    return running;
};
