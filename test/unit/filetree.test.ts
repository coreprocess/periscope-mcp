import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PeriscopeError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { ExecutionContext } from '../../src/sources/adapter.ts';
import { checkTreePath, compileTreePattern } from '../../src/sources/filetree/pattern.ts';
import { SessionPool } from '../../src/sources/filetree/pool.ts';
import {
    DirectoryUnreadableError,
    type OpenTreeFile,
    pinOf,
    type TreeEntry,
    type TreeSession,
    type TreeTarget,
} from '../../src/sources/filetree/session.ts';
import { FileTree } from '../../src/sources/filetree/tree.ts';
import { noLimit } from '../helpers/results.ts';

/** A tree in memory. A string is a file's content, `{ to }` a link (`null`: to somewhere outside the root). */
type Node = string | { to: string | null } | { denied: true } | { [name: string]: Node };

const MODIFIED = Date.UTC(2026, 0, 2);
const isLink = (node: Node | undefined): node is { to: string | null } =>
    typeof node === 'object' && 'to' in node && (node.to === null || typeof node.to === 'string');
const isDenied = (node: Node | undefined): node is { denied: true } =>
    typeof node === 'object' && 'denied' in node && node.denied === true;
const kindOf = (node: Node): TreeEntry['kind'] =>
    typeof node === 'string' ? 'file' : isLink(node) ? 'symlink' : 'directory';

/** A session on a tree in memory that keeps count of what was asked of it. */
class MemorySession implements TreeSession {
    readonly root: Node;
    readonly pageSize: number;
    readonly listed: string[] = [];
    alive = true;
    closedFiles = 0;

    constructor(root: Node, pageSize = 100) {
        this.root = root;
        this.pageSize = pageSize;
    }

    /** The node at a path, following no links. */
    #at(path: string): Node | undefined {
        let node: Node | undefined = this.root;
        for (const name of path === '' ? [] : path.split('/')) {
            if (typeof node !== 'object' || isLink(node) || isDenied(node)) return undefined;
            node = node[name];
        }
        return node;
    }

    /** Where a path leads with every link followed, as a server's REALPATH would say. */
    #resolve(path: string, hops = 0): string | undefined {
        let real = '';
        for (const name of path === '' ? [] : path.split('/')) {
            const next = real === '' ? name : `${real}/${name}`;
            const node = this.#at(next);
            if (node === undefined) return undefined;
            if (!isLink(node)) {
                real = next;
                continue;
            }
            if (node.to === null || hops > 8) return undefined;
            const target = this.#resolve(node.to, hops + 1);
            if (target === undefined) return undefined;
            real = target;
        }
        return real;
    }

    async *list(path: string): AsyncGenerator<TreeEntry[]> {
        this.listed.push(path);
        const node = this.#at(path);
        if (node === undefined) throw new DirectoryUnreadableError(path, true);
        if (isDenied(node)) throw new DirectoryUnreadableError(path, false);
        if (typeof node !== 'object' || isLink(node)) throw new Error(`listed something that is no directory: ${path}`);
        const entries = Object.entries(node).map(([name, child]) => ({
            name,
            addressable: !name.includes('\ufffd'),
            kind: kindOf(child),
            size: typeof child === 'string' ? child.length : 0,
            modified: MODIFIED,
        }));
        for (let at = 0; at < entries.length; at += this.pageSize) yield entries.slice(at, at + this.pageSize);
    }

    async follow(path: string): Promise<TreeTarget | undefined> {
        const real = this.#resolve(path);
        const node = real === undefined ? undefined : this.#at(real);
        if (real === undefined || node === undefined) return undefined;
        return { path: real, kind: kindOf(node), size: typeof node === 'string' ? node.length : 0, modified: MODIFIED };
    }

    async open(path: string): Promise<OpenTreeFile> {
        const target = await this.follow(path);
        const node = target ? this.#at(target.path) : undefined;
        if (typeof node !== 'string') throw new PeriscopeError('not_found', 'The file no longer exists at the source');
        return {
            size: node.length,
            modified: MODIFIED,
            read: async function* (offset, length) {
                yield Buffer.from(node.slice(offset, offset + length));
            },
            close: async () => {
                this.closedFiles++;
            },
        };
    }

    destroy(): void {
        this.alive = false;
    }
}

const LIMITS = { maxDepth: 8, maxEntries: 10_000, maxQueryDurationMs: 60_000 };

const contextOf = (signal = new AbortController().signal): ExecutionContext => ({
    signal,
    deadline: Date.now() + 60_000,
    log: nullLoggers().log,
    addCost: () => undefined,
    fileReference: (reference) => `files/${reference.name}@${reference.etag}`,
});

interface Row {
    path: string;
    kind: string;
    file?: string;
    target?: string | null;
    targetKind?: string | null;
    unreadable?: true;
    unreadableName?: true;
}

const treeOf = (session: MemorySession, limits = LIMITS): FileTree =>
    new FileTree(new SessionPool(async () => session, 2), limits);

const query = async (tree: FileTree, pattern: string): Promise<{ rows: Row[]; batches: number }> => {
    const stream = tree.execute(tree.validate(pattern, {}), contextOf());
    const rows: Row[] = [];
    let batches = 0;
    for await (const batch of stream.batches) {
        batches++;
        rows.push(...(batch as Row[]));
    }
    return { rows, batches };
};

const pathsOf = async (tree: FileTree, pattern: string): Promise<string[]> =>
    (await query(tree, pattern)).rows.map((row) => row.path).sort();

describe('file tree pattern', () => {
    it('starts at the deepest directory the pattern names and enters only what can match', () => {
        const glob = compileTreePattern('/inbound/partner-*/2026/*.csv');
        assert.equal(glob.start, 'inbound');
        assert.equal(glob.matches('inbound/partner-a/2026/a.csv'), true);
        assert.equal(glob.matches('inbound/partner-a/2026/sub/a.csv'), false);
        assert.deepEqual(
            ['inbound', 'inbound/partner-a', 'inbound/partner-a/2026', 'inbound/other', 'inbound/partner-a/2025'].map(
                glob.enters
            ),
            [true, true, true, false, false]
        );
        assert.equal(glob.enters('inbound/partner-a/2026/sub'), false, 'the last segment names files');

        const anyDepth = compileTreePattern('outbound/**/*.xml');
        assert.equal(anyDepth.start, 'outbound');
        assert.equal(anyDepth.enters('outbound/a/b/c'), true);
        assert.equal(anyDepth.matches('outbound/a/b/c/d.xml'), true);

        const prefix = compileTreePattern('archive/2026-');
        assert.equal(prefix.start, 'archive');
        assert.equal(prefix.matches('archive/2026-01/a.txt'), true);
        assert.deepEqual(['archive/2026-01', 'archive/2026-01/deep', 'archive/2025-12'].map(prefix.enters), [
            true,
            true,
            false,
        ]);
        assert.equal(compileTreePattern('').start, '');
        assert.equal(compileTreePattern('').enters('anything/at/all'), true);
    });

    it('refuses paths that could leave the root', () => {
        for (const path of ['..', '../outside', 'inbound/../../outside', './inbound', 'inbound/./a', 'a\0b']) {
            assert.throws(() => checkTreePath(path), { code: 'invalid_argument' }, path);
            assert.throws(() => compileTreePattern(path), { code: 'invalid_argument' }, path);
        }
        checkTreePath('inbound/..hidden/a...b');
    });
});

describe('file tree', () => {
    const exchange = (): Node => ({
        inbound: { 'partner-a': { 'a.csv': 'a;b', 'b.csv': 'c;d', 'note.txt': 'hello' }, 'partner-b': {} },
        outbound: { 'big.bin': 'x'.repeat(1000) },
        'Aufträge März.csv': 'ä',
    });

    it('lists what matches, with a pinned reference for each file, and reads only the directories it must', async () => {
        const session = new MemorySession(exchange());
        const tree = treeOf(session);
        const { rows } = await query(tree, 'inbound/partner-a/*.csv');
        assert.deepEqual(rows.map((row) => row.path).sort(), ['inbound/partner-a/a.csv', 'inbound/partner-a/b.csv']);
        assert.equal(rows[0]?.file, `files/${rows[0]?.path}@"${MODIFIED}-3"`);
        assert.deepEqual(session.listed, ['inbound/partner-a'], 'the walk starts where the pattern does');
        session.listed.length = 0;
        await query(tree, 'inbound/*-a/*.csv');
        assert.deepEqual(session.listed, ['inbound', 'inbound/partner-a'], 'partner-b cannot match');

        assert.deepEqual(await pathsOf(tree, ''), [
            'Aufträge März.csv',
            'inbound',
            'inbound/partner-a',
            'inbound/partner-a/a.csv',
            'inbound/partner-a/b.csv',
            'inbound/partner-a/note.txt',
            'inbound/partner-b',
            'outbound',
            'outbound/big.bin',
        ]);
        assert.deepEqual(await pathsOf(tree, 'inbound/partner-b'), ['inbound/partner-b']);
        await assert.rejects(query(tree, 'missing/*.csv'), { code: 'not_found' });
        await assert.rejects(query(tree, 'outbound/big.bin/x'), { code: 'not_found' });
    });

    it('hands a large directory on page by page and counts files and bytes', async () => {
        const many = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`f${i}.txt`, 'abc']));
        const tree = treeOf(new MemorySession({ many }, 100));
        const stream = tree.execute(tree.validate('many/*.txt', {}), contextOf());
        let batches = 0;
        let rows = 0;
        for await (const batch of stream.batches) {
            batches++;
            assert.ok(batch.length <= 100);
            rows += batch.length;
        }
        assert.deepEqual([batches, rows], [25, 2500]);
        assert.deepEqual(stream.blobTotals?.(), { count: 2500, bytes: 7500 });
    });

    it('follows links only to what lies under the root, and never in a circle', async () => {
        const session = new MemorySession({
            outbound: { 'big.bin': 'x'.repeat(10) },
            alias: { to: 'outbound' },
            shortcut: { to: 'outbound/big.bin' },
            escape: { to: null },
            dangling: { to: 'nowhere' },
            inbound: { up: { to: '' }, self: { to: 'inbound' } },
            ring: { a: { x: { to: 'ring/b' } }, b: { y: { to: 'ring/a' } } },
        });
        const tree = treeOf(session);
        const { rows } = await query(tree, '');
        const byPath = Object.fromEntries(rows.map((row) => [row.path, row]));
        assert.deepEqual(
            [byPath.alias?.target, byPath.alias?.targetKind, byPath['alias/big.bin']?.kind],
            ['outbound', 'directory', 'file']
        );
        assert.deepEqual([byPath.shortcut?.target, byPath.shortcut?.targetKind], ['outbound/big.bin', 'file']);
        assert.match(String(byPath.shortcut?.file), /^files\/outbound\/big\.bin@/);
        for (const path of ['escape', 'dangling']) {
            assert.deepEqual(
                [byPath[path]?.target, byPath[path]?.targetKind, byPath[path]?.file],
                [null, null, undefined]
            );
        }
        // links that lead back to where the walk is are listed and not entered
        assert.deepEqual(
            rows
                .map((row) => row.path)
                .filter((path) => /^(inbound|ring)\//.test(path))
                .sort(),
            ['inbound/self', 'inbound/up', 'ring/a', 'ring/a/x', 'ring/a/x/y', 'ring/b', 'ring/b/y', 'ring/b/y/x']
        );

        await assert.rejects(query(tree, 'escape/*'), { code: 'not_found' });
        await assert.rejects(tree.describe('escape', undefined, noLimit), { code: 'not_found' });
        assert.deepEqual(await pathsOf(tree, 'alias/*'), ['alias/big.bin']);
        // a followed link is read where it leads, so the session never lists through a link
        assert.ok(!session.listed.includes('alias') && session.listed.includes('outbound'));
    });

    it('fails with a clear error when the tree is deeper or larger than the limits', async () => {
        const deep: Node = { a: { b: { c: { d: { 'e.txt': 'e' } } } }, 'top.txt': 't' };
        await assert.rejects(query(treeOf(new MemorySession(deep), { ...LIMITS, maxDepth: 2 }), '**'), {
            code: 'limit_exceeded',
            message: /'a\/b\/c' lies deeper than MAX_DEPTH \(2\)/,
        });
        assert.equal((await query(treeOf(new MemorySession(deep), { ...LIMITS, maxDepth: 4 }), '**')).rows.length, 6);
        // the limit counts from the root, wherever the pattern starts
        await assert.rejects(query(treeOf(new MemorySession(deep), { ...LIMITS, maxDepth: 2 }), 'a/b/c/*'), {
            code: 'limit_exceeded',
        });

        const wide = { many: Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`f${i}`, ''])) };
        await assert.rejects(query(treeOf(new MemorySession(wide), { ...LIMITS, maxEntries: 250 }), 'many/f1'), {
            code: 'limit_exceeded',
            message: /more than MAX_ENTRIES \(250\)/,
        });
        assert.equal(
            (await query(treeOf(new MemorySession(wide), { ...LIMITS, maxEntries: 301 }), '')).rows.length,
            301
        );
    });

    it('says where a result is incomplete, and lists names it cannot ask for again without entering them', async () => {
        const session = new MemorySession({
            open: { 'a.txt': 'a' },
            locked: { denied: true },
            'bad\ufffdname': { 'b.txt': 'b' },
        });
        const tree = treeOf(session);
        const { rows } = await query(tree, '**/*.txt');
        assert.deepEqual(rows, [
            { path: 'locked', name: 'locked', kind: 'directory', unreadable: true },
            {
                path: 'open/a.txt',
                name: 'a.txt',
                kind: 'file',
                size: 1,
                modified: '2026-01-02T00:00:00.000Z',
                file: rows[1]?.file,
            },
        ]);
        assert.ok(!session.listed.includes('bad\ufffdname'));
        const all = (await query(tree, '')).rows;
        assert.equal(all.find((row) => row.path === 'bad\ufffdname')?.unreadableName, true);
        await assert.rejects(query(tree, 'locked/*'), /'locked' cannot be listed: permission denied/);
    });

    it('describes one level with the number of entries of each directory', async () => {
        const tree = treeOf(new MemorySession(exchange()));
        assert.deepEqual(await tree.describe(undefined, undefined, noLimit), {
            level: 'directory',
            path: '',
            counts: { directories: 2, files: 1 },
            directories: [
                { name: 'inbound', entries: 2 },
                { name: 'outbound', entries: 1 },
            ],
            files: [{ name: 'Aufträge März.csv', kind: 'file', size: 1, modified: '2026-01-02T00:00:00.000Z' }],
            truncated: false,
        });
        const level = (await tree.describe('/inbound/', 'partner-a', noLimit)) as {
            path: string;
            directories: unknown[];
        };
        assert.deepEqual([level.path, level.directories], ['inbound', [{ name: 'partner-a', entries: 3 }]]);
        await assert.rejects(tree.describe('inbound/../..', undefined, noLimit), { code: 'invalid_argument' });
        await assert.rejects(tree.describe('outbound/big.bin', undefined, noLimit), { code: 'not_found' });
    });

    it('reads a file or a part of it, and refuses one that changed since it was listed', async () => {
        const session = new MemorySession(exchange());
        const tree = treeOf(session);
        const reference = {
            container: 'root',
            name: 'outbound/big.bin',
            etag: pinOf({ size: 1000, modified: MODIFIED }),
        };
        const bytesOf = async (range?: { offset: number; length: number }): Promise<number> => {
            const content = await tree.openFile(reference, range);
            assert.equal(content.size, 1000);
            let bytes = 0;
            for await (const chunk of content.stream) bytes += (chunk as Buffer).length;
            return bytes;
        };
        assert.equal(await bytesOf(), 1000);
        assert.equal(await bytesOf({ offset: 900, length: 500 }), 100);
        const part = await tree.openFile(reference, { offset: 10, length: 20 });
        assert.deepEqual(part.range, { start: 10, end: 29 });
        part.stream.destroy();
        await assert.rejects(tree.openFile({ ...reference, etag: pinOf({ size: 999, modified: MODIFIED }) }), {
            code: 'precondition_failed',
        });
        await assert.rejects(tree.openFile({ ...reference, name: 'outbound' }), { code: 'not_found' });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(session.closedFiles, 4, 'every opened file is closed again');
    });
});

describe('file tree connections', () => {
    const sessions: MemorySession[] = [];
    const poolOf = (max: number): SessionPool =>
        new SessionPool(async () => {
            const session = new MemorySession({});
            sessions.push(session);
            return session;
        }, max);

    it('keeps a connection that was given back whole, and closes one whose user was cancelled', async () => {
        sessions.length = 0;
        const pool = poolOf(2);
        const first = await pool.acquire(new AbortController().signal);
        first.release();
        first.release();
        const again = await pool.acquire(new AbortController().signal);
        assert.equal(again.session, first.session, 'the connection is used again');

        const cancel = new AbortController();
        const cancelled = await pool.acquire(cancel.signal);
        cancel.abort(new Error('cancelled'));
        assert.equal(cancelled.session.alive, false, 'the connection ends with the query, not with its release');
        cancelled.release();
        again.release();
        const next = await pool.acquire(new AbortController().signal);
        assert.equal(next.session, again.session);
        assert.equal(sessions.length, 2);
        await assert.rejects(pool.acquire(AbortSignal.abort(new Error('too late'))), /too late/);

        next.release();
        pool.close();
        assert.ok(sessions.every((session) => !session.alive));
        await assert.rejects(pool.acquire(new AbortController().signal), { code: 'internal' });
    });

    it('keeps track of every connection it holds for later', async () => {
        sessions.length = 0;
        const pool = poolOf(3);
        const leases = await Promise.all([1, 2, 3].map(() => pool.acquire(new AbortController().signal)));
        for (const lease of leases) lease.release();
        // one of the three is lost at the server meanwhile, one is taken again
        (sessions[2] as MemorySession).alive = false;
        const taken = await pool.acquire(new AbortController().signal);
        assert.equal(taken.session, sessions[1]);
        pool.close();
        assert.equal(sessions[0]?.alive, false, 'a kept connection was forgotten, and stays open');
        assert.equal(taken.session.alive, true);
        taken.release();
        assert.equal(taken.session.alive, false);
        assert.equal(sessions.length, 3);
    });

    it('lets no more users in than it has connections, and a waiting one leave', async () => {
        sessions.length = 0;
        const pool = poolOf(1);
        const only = await pool.acquire(new AbortController().signal);
        const impatient = new AbortController();
        const gaveUp = pool.acquire(impatient.signal);
        let entered = false;
        const waiting = pool.acquire(new AbortController().signal).then((lease) => {
            entered = true;
            return lease;
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(entered, false);
        impatient.abort(new Error('gave up'));
        await assert.rejects(gaveUp, /gave up/);
        only.release();
        (await waiting).release();
        assert.equal(sessions.length, 1);
        pool.close();
    });

    it('ends a query with its connection when it is cancelled', async () => {
        const many = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`f${i}`, '']));
        const session = new MemorySession({ many }, 10);
        const tree = treeOf(session);
        const cancel = new AbortController();
        const stream = tree.execute(tree.validate('many/*', {}), contextOf(cancel.signal));
        let batches = 0;
        for await (const _ of stream.batches) {
            if (++batches === 3) break;
        }
        assert.equal(session.alive, true, 'a listing that was read to where its reader wanted keeps its connection');
        const second = tree.execute(tree.validate('many/*', {}), contextOf(cancel.signal));
        const reader = second.batches[Symbol.asyncIterator]();
        await reader.next();
        cancel.abort(new Error('cancelled'));
        assert.equal(session.alive, false);
        await reader.return?.();
        await assert.rejects(
            (async () => {
                for await (const _ of tree.execute(tree.validate('', {}), contextOf(cancel.signal)).batches) break;
            })(),
            /cancelled/
        );
    });
});
