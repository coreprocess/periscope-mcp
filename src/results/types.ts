/**
 * Types of the result model (concept §6), as they are stored. All of them are internal; an export describes a result
 * in a manifest of its own (`src/exports/files.ts`).
 */

export type ResultFormat = 'parquet' | 'ndjson';
export type ResultStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';

/** Normalized column types shared by all sources. */
export type NormalizedType =
    | 'string'
    | 'integer'
    | 'decimal'
    | 'number'
    | 'boolean'
    | 'date'
    | 'datetime'
    | 'time'
    | 'json'
    | 'binary'
    | 'list'
    | 'object'
    | 'mixed'
    | 'null';

export interface ColumnInfo {
    name: string;
    type: NormalizedType;
    sourceType?: string;
    parquetType?: string;
    nullable: boolean;
    /** Share of rows that contain the field (inferred schemas only). */
    presence?: number;
    note?: string;
}

export interface PartInfo {
    path: string;
    rowStart: number;
    rowCount: number;
    bytes: number;
    sha256: string;
    /** Where the block index of an NDJSON part is. A Parquet part has its index in its footer. */
    index?: string;
}

export interface ResultError {
    code: string;
    message: string;
    partial: boolean;
}

/**
 * Where the query of a result ran and what it named besides, so that a later read can be checked against the
 * configuration of its own request (concept §7.3).
 */
export interface ResultScope {
    /** The id of the member the query ran in, for a source that discovers its members. */
    member?: string;
    /** What the query named besides its own source or member, or `unrestricted` when that cannot be told. */
    named: string[] | 'unrestricted';
}

export interface Manifest {
    version: 1;
    resultId: string;
    source: string;
    /** A result that was stored before results had a scope has none. */
    scope?: ResultScope;
    status: ResultStatus;
    format: ResultFormat;
    compression?: 'gzip';
    rowCount: number | null;
    bytes: number;
    schema: { columns: ColumnInfo[] };
    files: PartInfo[];
    blobCount?: number;
    blobBytes?: number;
    mayContainDuplicates?: boolean;
    /** The result ended at the limit its query set: the source may hold more. */
    limitReached?: boolean;
    createdAt: string;
    completedAt?: string;
    expiresAt: string;
    error?: ResultError;
}

export interface JobState {
    version: 1;
    resultId: string;
    source: string;
    sourceType: string;
    creator: { oid: string; name?: string };
    queryHash: string;
    createdAt: string;
    heartbeatAt: string;
    status: ResultStatus;
    cancelRequested: boolean;
    progress: { rows: number; bytes: number; files: number };
    stats: { elapsedMs: number; sourceCost?: Record<string, number> };
    error?: ResultError;
}

export type BlockUnit = 'gzip-member' | 'lines';

export interface BlockIndex {
    version: 1;
    file: string;
    unit: BlockUnit;
    columns:
        | ['rowStart', 'rowCount', 'byteOffset', 'byteLength']
        | ['lineStart', 'lineCount', 'byteOffset', 'byteLength'];
    blocks: [number, number, number, number][];
}

export const MANIFEST_PATH = 'manifest.json';
export const STATE_PATH = 'state.json';
export const CANCEL_PATH = 'cancel.json';
export const partPath = (index: number, format: ResultFormat): string =>
    `part-${String(index).padStart(4, '0')}.${format === 'parquet' ? 'parquet' : 'ndjson.gz'}`;
export const partIndexPath = (index: number): string => `index/part-${String(index).padStart(4, '0')}.json`;
