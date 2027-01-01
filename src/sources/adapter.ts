import type { Readable } from 'node:stream';
import type { Logger } from 'pino';
import type { SourceConfig, SourceType } from '../config/sources.ts';
import type { ParquetColumn } from '../results/parquet/columns.ts';

/**
 * The read-only contract every source implements. Adapters only describe, validate
 * and stream; jobs, parts, windows and exports are generic (concept §9.2).
 */

export type CredentialState = 'read-only verified' | 'unverified' | 'write-capable';

export interface SourceInfo {
    name: string;
    type: SourceType;
    description: string | undefined;
    /** Part of the description of the source's tool: from the configuration alone, not from what the server says. */
    queryLanguage: string;
    dialectHints: string[];
    options: Record<string, string>;
    params: string;
    readOnlyLayers: string[];
    credential: CredentialState;
    credentialNote?: string;
}

export interface PreparedQuery {
    query: string;
    params: unknown;
    options: Record<string, unknown>;
    /** Adapter-specific data computed during validation (e.g. the parsed command). */
    plan?: unknown;
    /** The id of the member the query runs in, for a source that discovers its members. */
    member?: string;
    /**
     * What the query names besides its own source or member, as its source reads it: the names in lower case, or
     * `unrestricted` when it reaches out in a way its source cannot tell. Left out: nothing.
     */
    named?: string[] | 'unrestricted';
}

/** One of the many a discovering source stands for. */
export interface SourceMember {
    /** Stable for as long as the member exists; what a configuration stores. */
    id: string;
    /** Readable, and unique among the members listed with it. */
    name: string;
    description: string;
    /** Other names by which a query of a source of this type can reach the member, in lower case. */
    aliases: string[];
}

export interface MemberList {
    members: SourceMember[];
    /** Set when the source stands for more members than it lists. */
    truncated: boolean;
}

/**
 * The optional part of the contract for a source that stands for many: it finds its members itself, at run time.
 * There is one adapter for all of them; `describe` and `validate` are told which member a call is for.
 */
export interface MemberDiscovery {
    /** The members as they are now. Nobody waits for the answer any more once `signal` fires. */
    list(signal: AbortSignal): Promise<MemberList>;
    /**
     * The members with these ids as they are now; an id that names none is left out. It finds a member also where
     * the source stands for more members than it lists.
     */
    find(ids: string[], signal: AbortSignal): Promise<SourceMember[]>;
}

/** Where a call goes, and what its query may name besides. */
export interface QueryTarget {
    /** The member the call is for; a source that discovers its members needs one, any other takes none. */
    member?: SourceMember;
    /**
     * Set where a query may reach only some of the other sources and members of its type. It is given the names a
     * query uses for them, in lower case, and answers with the first one the query may not use, or with nothing
     * when it may use them all. Left out, the source's own settings decide what a query may name.
     */
    uncovered?: (names: string[]) => Promise<string | undefined>;
    /** Whose call it is. Where the checks of queries wait for one another, they take turns by caller. */
    caller?: string;
}

export interface ExecutionContext {
    signal: AbortSignal;
    deadline: number;
    log: Logger;
    /** Adds to the per-result cost statistics, e.g. `{ ru: 3.2 }`. */
    addCost(cost: Record<string, number>): void;
    /** Builds the signed relative path (`files/…`) under which a referenced blob is read. */
    fileReference(reference: FileReference): string;
}

export interface TabularStream {
    format: 'parquet';
    columns: ParquetColumn[];
    /** Batches of row-major rows, values in the form the column kinds expect. */
    batches: AsyncIterable<unknown[][]>;
}

export interface DocumentStream {
    format: 'ndjson';
    batches: AsyncIterable<unknown[]>;
    /** Set when the stream may repeat rows (Redis SCAN beyond the dedupe budget). */
    mayContainDuplicates?: () => boolean;
    /** Blob results: number and total size of referenced blobs. */
    blobTotals?: () => { count: number; bytes: number };
    /** Set when the stream ended at the limit the caller set, so the source may hold more. */
    limitReached?: () => boolean;
}

export type ResultStream = TabularStream | DocumentStream;

/** Blob contents referenced by a result (`files/...`), read from the source. */
export interface FileReference {
    container: string;
    name: string;
    etag?: string;
    versionId?: string;
    snapshot?: string;
    /** The size in bytes the source announced when it linked the file, for content served without a length. */
    size?: number;
}

export interface FileContent {
    size: number;
    contentType: string;
    stream: Readable;
    range?: { start: number; end: number };
}

export interface FileProvider {
    openFile(reference: FileReference, range?: { offset: number; length: number }): Promise<FileContent>;
}

export interface SourceAdapter {
    readonly config: SourceConfig;
    /** Connects lazily and runs startup checks (inventory, credential posture). */
    init(log: Logger): Promise<void>;
    info(): SourceInfo;
    /**
     * One level of the source's metadata; without a path, its top level. Nobody waits for the answer any more once
     * `signal` fires; it goes with the requests whose client takes one.
     */
    describe(
        path: string | undefined,
        filter: string | undefined,
        signal: AbortSignal,
        member?: SourceMember
    ): Promise<Record<string, unknown>>;
    /** The read-only guard: rejects with QueryRejectedError before any result exists. */
    validate(
        query: string,
        params: unknown,
        options: Record<string, unknown>,
        target?: QueryTarget
    ): Promise<PreparedQuery>;
    execute(prepared: PreparedQuery, context: ExecutionContext): Promise<ResultStream>;
    files?: FileProvider;
    /** Present on a source that discovers its members. */
    members?: MemberDiscovery;
    /** The names by which a query of another source of this type can reach this one, in lower case. */
    aliases?(): string[];
    close(): Promise<void>;
}
