import type { ParquetColumn } from './columns.ts';

/** Serializable description of the result store, so the worker can open its own client. */
export type StoreDescriptor =
    | { kind: 'filesystem'; dir: string }
    | { kind: 'azureblob'; accountUrl?: string | undefined; connectionString?: string | undefined; container: string };

export const ROW_GROUP_ROWS = 50_000;
/**
 * A part is closed by its written size, which grows by whole row groups: together with a slice of rows this is how far
 * a part can exceed its target size, however badly the rows compress.
 */
export const ROW_GROUP_BYTES = 8 * 1024 * 1024;
/** How much of a batch goes to the worker at once, unless a single row is larger. */
export const ROW_SLICE_BYTES = 2 * 1024 * 1024;
export const PAGE_SIZE = 64 * 1024;

export type ToWorker =
    | { type: 'open'; store: StoreDescriptor; path: string; columns: ParquetColumn[] }
    | { type: 'rows'; columns: unknown[][]; estimatedBytes: number }
    | { type: 'finish' }
    | { type: 'abort' };

export type FromWorker =
    | { type: 'ack'; bytes: number }
    | { type: 'done'; bytes: number; sha256: string; rowCount: number }
    | { type: 'error'; message: string };
