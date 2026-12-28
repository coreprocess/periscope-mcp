import { Readable } from 'node:stream';
import { z } from 'zod';
import { PeriscopeError } from '../../core/errors.ts';
import { compileFilter } from '../../core/glob.ts';
import { mediaTypeOf } from '../../core/media.ts';
import { inTurn } from '../../core/turns.ts';
import type { DocumentStream, ExecutionContext, FileContent, FileReference, PreparedQuery } from '../adapter.ts';
import { parseOptions } from '../common.ts';
import { checkTreePath, compileTreePattern, type TreePattern } from './pattern.ts';
import type { SessionPool } from './pool.ts';
import { DirectoryUnreadableError, pinOf, type TreeEntry, type TreeSession, type TreeTarget } from './session.ts';

/** The `container` of every file reference: a file tree source has one root. */
const REFERENCE_CONTAINER = 'root';
/** Most directories and files `describe` lists for one level. */
const DESCRIBE_LIMIT = 1000;
/** Most entries `describe` reads of the level it describes. */
const DESCRIBE_SCAN_LIMIT = 200_000;
/** `describe` counts the entries of each subdirectory up to this number… */
const DESCRIBE_COUNT_LIMIT = 10_000;
/** …several at a time, for this long in all. */
const DESCRIBE_COUNT_CONCURRENCY = 8;
const DESCRIBE_COUNT_BUDGET_MS = 15_000;

export interface FileTreeLimits {
    /** Deepest directory level below the root a query enters. */
    maxDepth: number;
    /** Most directory entries one query reads. */
    maxEntries: number;
    maxQueryDurationMs: number;
}

interface Directory {
    /** The path the directory was reached by, which its entries are listed under. */
    path: string;
    /** Where the directory really lies, with links followed: the path it is read by. */
    real: string;
    /** Where the directories lie whose links were followed on the way here: what keeps the walk out of loops. */
    linkedFrom: string[];
}

const join = (directory: string, name: string): string => (directory === '' ? name : `${directory}/${name}`);
const depthOf = (path: string): number => (path === '' ? 0 : path.split('/').length);
const isoOf = (modified: number | undefined): string | null =>
    modified === undefined ? null : new Date(modified).toISOString();
const withinOrSame = (path: string, ancestor: string): boolean =>
    ancestor === '' || path === ancestor || path.startsWith(`${ancestor}/`);

/**
 * Queries, describes and reads a tree of files through sessions of a pool: the part of the file tree sources that
 * does not depend on their protocol. A query's result is the listing; contents stay at the source and are read
 * through file references, pinned to the size and modification time listed (concept §6.1).
 */
export class FileTree {
    readonly #pool: SessionPool;
    readonly #limits: FileTreeLimits;

    constructor(pool: SessionPool, limits: FileTreeLimits) {
        this.#pool = pool;
        this.#limits = limits;
    }

    validate(query: string, options: Record<string, unknown>): PreparedQuery {
        parseOptions(z.object({}).strict(), options);
        compileTreePattern(query);
        return { query, params: null, options: {} };
    }

    execute(prepared: PreparedQuery, context: ExecutionContext): DocumentStream {
        const pattern = compileTreePattern(prepared.query);
        let files = 0;
        let bytes = 0;
        const link = (target: { path: string; size: number; modified: number | undefined }): string => {
            files++;
            bytes += target.size;
            return context.fileReference({ container: REFERENCE_CONTAINER, name: target.path, etag: pinOf(target) });
        };
        const pool = this.#pool;
        const limits = this.#limits;
        // the connection is taken when the listing is first read and given back when it ends, however it ends
        const batches = async function* (): AsyncGenerator<unknown[]> {
            const lease = await pool.acquire(context.signal);
            try {
                yield* walk(lease.session, pattern, limits, link, context.signal);
            } finally {
                lease.release();
            }
        };
        return { format: 'ndjson', batches: batches(), blobTotals: () => ({ count: files, bytes }) };
    }

    /** One level of the tree: its directories with the number of their entries, and its files. */
    async describe(
        path: string | undefined,
        filter: string | undefined,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        const directory = (path ?? '').replace(/^\/+|\/+$/g, '').replace(/\/{2,}/g, '/');
        checkTreePath(directory);
        const matches = compileFilter(filter);
        const lease = await this.#pool.acquire(signal);
        try {
            const real = await directoryOf(lease.session, directory);
            const directories: { name: string; entries: number | null; more?: true }[] = [];
            const files: { name: string; kind: string; size: number; modified: string | null }[] = [];
            const counts = { directories: 0, files: 0 };
            let scanned = 0;
            let truncated = false;
            scan: for await (const page of lease.session.list(real)) {
                for (const entry of page) {
                    if (++scanned > DESCRIBE_SCAN_LIMIT) {
                        truncated = true;
                        break scan;
                    }
                    await inTurn(signal);
                    if (!matches(entry.name)) continue;
                    const isDirectory = entry.kind === 'directory';
                    counts[isDirectory ? 'directories' : 'files']++;
                    if (directories.length + files.length >= DESCRIBE_LIMIT) {
                        truncated = true;
                    } else if (isDirectory) {
                        directories.push({ name: entry.name, entries: null });
                    } else {
                        const { name, kind, size } = entry;
                        files.push({ name, kind, size, modified: isoOf(entry.modified) });
                    }
                }
            }
            await countEntries(lease.session, real, directories);
            return { level: 'directory', path: directory, counts, directories, files, truncated };
        } finally {
            lease.release();
        }
    }

    /** Reads a referenced file, if it still is as it was listed. */
    async openFile(reference: FileReference, range?: { offset: number; length: number }): Promise<FileContent> {
        const limit = AbortSignal.timeout(this.#limits.maxQueryDurationMs);
        const lease = await this.#pool.acquire(limit);
        try {
            const file = await lease.session.open(reference.name);
            if (reference.etag !== undefined && reference.etag !== pinOf(file)) {
                await file.close().catch(() => undefined);
                throw new PeriscopeError(
                    'precondition_failed',
                    'The file changed after the query; run the query again'
                );
            }
            const start = Math.min(range?.offset ?? 0, file.size);
            const end = range ? Math.min(start + Math.max(range.length, 1), file.size) : file.size;
            const stream = Readable.from(file.read(start, end - start));
            // a read that takes too long loses its connection; the stream ends too, also one nobody reads from
            const onLimit = (): void => void stream.destroy(limit.reason);
            limit.addEventListener('abort', onLimit, { once: true });
            // on close, not in the generator: a stream destroyed before it is read never starts its generator
            stream.once('close', () => {
                limit.removeEventListener('abort', onLimit);
                void file
                    .close()
                    .catch(() => undefined)
                    .finally(lease.release);
            });
            return {
                size: file.size,
                contentType: mediaTypeOf(reference.name),
                stream,
                ...(range ? { range: { start, end: end - 1 } } : {}),
            };
        } catch (error) {
            lease.release();
            throw error;
        }
    }
}

/** Where a directory a caller named really lies. A path that leads out of the root is treated as not there. */
const directoryOf = async (session: TreeSession, path: string): Promise<string> => {
    const target = await session.follow(path);
    if (target?.kind !== 'directory') {
        throw new PeriscopeError('not_found', `'${path}' is not a directory under the root`);
    }
    return target.path;
};

/**
 * Lists what matches the pattern, depth first, and fails when the tree is deeper or larger than the limits. A
 * directory below the start that is gone by the time it is read is left out; one the server's user may not read is
 * listed as a row with `unreadable: true`, so the result says where it is incomplete.
 */
async function* walk(
    session: TreeSession,
    pattern: TreePattern,
    limits: FileTreeLimits,
    link: (target: { path: string; size: number; modified: number | undefined }) => string,
    signal: AbortSignal
): AsyncGenerator<unknown[]> {
    const start = await directoryOf(session, pattern.start);
    const pending: Directory[] = [{ path: pattern.start, real: start, linkedFrom: [] }];
    let scanned = 0;
    for (let directory = pending.pop(); directory; directory = pending.pop()) {
        if (depthOf(directory.path) > limits.maxDepth) {
            throw new PeriscopeError(
                'limit_exceeded',
                `'${directory.path}' lies deeper than MAX_DEPTH (${limits.maxDepth}) below the root; narrow the pattern`
            );
        }
        const { path: parent, real, linkedFrom } = directory;
        try {
            for await (const page of session.list(real)) {
                scanned += page.length;
                if (scanned > limits.maxEntries) {
                    throw new PeriscopeError(
                        'limit_exceeded',
                        `The query read more than MAX_ENTRIES (${limits.maxEntries}) directory entries; narrow the pattern to a deeper directory`
                    );
                }
                const rows: unknown[] = [];
                for (const entry of page) {
                    const path = join(parent, entry.name);
                    await inTurn(signal);
                    const listed = pattern.matches(path);
                    const entered = entry.addressable && pattern.enters(path);
                    if (!listed && !entered) continue;
                    const target =
                        entry.addressable && entry.kind === 'symlink' ? await session.follow(path) : undefined;
                    if (entered && entry.kind === 'directory') {
                        pending.push({ path, real: join(real, entry.name), linkedFrom });
                    }
                    // a link to a directory the walk is in, or to one above such a directory, leads around in a circle
                    const inside = [...linkedFrom, real];
                    if (
                        entered &&
                        target?.kind === 'directory' &&
                        !inside.some((place) => withinOrSame(place, target.path))
                    ) {
                        pending.push({ path, real: target.path, linkedFrom: inside });
                    }
                    if (listed) rows.push(rowOf(path, entry, target, link));
                }
                if (rows.length > 0) yield rows;
            }
        } catch (error) {
            if (!(error instanceof DirectoryUnreadableError) || directory.path === pattern.start) throw error;
            if (!error.gone)
                yield [{ path: parent, name: parent.split('/').at(-1), kind: 'directory', unreadable: true }];
        }
    }
}

const rowOf = (
    path: string,
    entry: TreeEntry,
    target: TreeTarget | undefined,
    link: (target: { path: string; size: number; modified: number | undefined }) => string
): Record<string, unknown> => {
    const { name, kind, size, modified } = entry;
    const row = { path, name, kind, size, modified: isoOf(modified) };
    if (!entry.addressable) return { ...row, unreadableName: true };
    if (kind === 'file') return { ...row, file: link({ path, size, modified }) };
    if (kind !== 'symlink') return row;
    // a link that leads out of the root, or nowhere, is listed and not followed
    if (!target) return { ...row, target: null, targetKind: null };
    return {
        ...row,
        size: target.size,
        modified: isoOf(target.modified),
        target: target.path,
        targetKind: target.kind,
        ...(target.kind === 'file' ? { file: link(target) } : {}),
    };
};

/** Fills in how many entries each directory has, as far as the count limit and the time for it reach. */
const countEntries = async (
    session: TreeSession,
    parent: string,
    directories: { name: string; entries: number | null; more?: true }[]
): Promise<void> => {
    const deadline = Date.now() + DESCRIBE_COUNT_BUDGET_MS;
    const queue = [...directories];
    const count = async (): Promise<void> => {
        for (let directory = queue.shift(); directory && Date.now() < deadline; directory = queue.shift()) {
            let entries = 0;
            try {
                for await (const page of session.list(join(parent, directory.name))) {
                    entries += page.length;
                    if (entries >= DESCRIBE_COUNT_LIMIT) {
                        directory.more = true;
                        break;
                    }
                }
                directory.entries = entries;
            } catch (error) {
                // a directory the user may not list keeps its count open; a lost connection ends describe
                if (!session.alive) throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: DESCRIBE_COUNT_CONCURRENCY }, count));
};
