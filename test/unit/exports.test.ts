import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, describe, it } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { pino } from 'pino';
import { parseArtifactHosts, resolveArtifactLink } from '../../src/artifacts/hosts.ts';
import { UploadLink } from '../../src/artifacts/upload-link.ts';
import { loadConfig } from '../../src/config/env.ts';
import type { SourceConfig } from '../../src/config/sources.ts';
import { PeriscopeError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { ExportService } from '../../src/exports/service.ts';
import { type ExportState, exportStatePath } from '../../src/exports/state.ts';
import { ResultService } from '../../src/results/service.ts';
import { FilesystemResultStore } from '../../src/results/store/filesystem.ts';
import { getJson, putJson } from '../../src/results/store/store.ts';
import { MANIFEST_PATH, type Manifest } from '../../src/results/types.ts';
import type { ExecutionContext, FileContent, FileReference, SourceAdapter } from '../../src/sources/adapter.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import { LOCAL_CALLER } from '../../src/tools/context.ts';
import { createMcpServer } from '../../src/tools/tools.ts';
import { type LighttableMock, startLighttable } from '../helpers/lighttable.ts';
import { createResultHarness, type ResultHarness, testCaller } from '../helpers/results.ts';

const config = {
    name: 'files',
    type: 'blob',
    roles: [],
    labels: [],
    maxQueryDurationMs: 60_000,
    maxResultBytes: 1024 ** 3,
} as unknown as SourceConfig;

/** The original files of the source; the last one is what KIM calls every offloaded content. */
const ORIGINALS: Record<string, { data: Buffer; contentType: string }> = {
    'invoices/2025/report.pdf': { data: randomBytes(150_000), contentType: 'application/pdf' },
    'invoices/2026/Report.pdf': { data: randomBytes(10), contentType: 'application/pdf' },
    'odd/a\\b\u0001 ü.txt': { data: Buffer.from('odd'), contentType: 'text/plain' },
    'objects/1/content': { data: Buffer.from('%PDF'), contentType: 'application/pdf; charset=binary' },
};
const NAMES = Object.keys(ORIGINALS);

const openOriginal = async (
    reference: FileReference,
    range?: { offset: number; length: number }
): Promise<FileContent> => {
    const original = ORIGINALS[reference.name];
    if (!original) throw new PeriscopeError('not_found', 'The blob no longer exists');
    const { data, contentType } = original;
    const content = range ? data.subarray(range.offset, range.offset + range.length) : data;
    return { size: data.length, contentType, stream: Readable.from([content]) };
};

/** A source whose query lists the original files; the query text says how many rows follow them, or what goes wrong. */
const source: SourceAdapter = {
    config,
    init: async () => undefined,
    info: () => ({ name: 'files', queryLanguage: 'a number' }) as ReturnType<SourceAdapter['info']>,
    describe: async () => ({}),
    validate: async (query, params, options) => ({ query, params, options }),
    execute: async ({ query }, context: ExecutionContext) => ({
        format: 'ndjson',
        batches: (async function* () {
            if (query === 'fail') throw new PeriscopeError('source_error', 'connection lost');
            yield NAMES.map((name) => ({
                name,
                file: context.fileReference({ container: 'docs', name, etag: '"1"' }),
            }));
            if (query === 'endless') await new Promise(() => undefined);
            const rows = query === 'partial' ? 6000 : Number(query);
            for (let i = 0; i < rows; i += 1000) {
                yield Array.from({ length: 1000 }, (_, k) => ({ name: `row ${i + k}`, text: 'x'.repeat(2500) }));
            }
            if (query === 'partial') throw new PeriscopeError('source_error', 'connection lost');
        })(),
    }),
    files: { openFile: openOriginal },
    close: async () => undefined,
};

interface ExportAnswer {
    exportId: string;
    status: string;
    progress?: { files: number; bytes: number };
    total?: { files: number; bytes: number };
    paths?: string[];
    morePaths?: number;
    artifact?: { id: string; version: number; address: string };
    directory?: string;
    error?: { code: string; message: string };
}

describe('exports', () => {
    let lighttable: LighttableMock;
    let harness: ResultHarness;
    const logged: string[] = [];
    const clients: Client[] = [];

    before(async () => {
        lighttable = await startLighttable();
        const stream = { write: (line: string) => void logged.push(line) };
        harness = await createResultHarness({
            partBytes: 20_000,
            loggers: { log: pino({ level: 'debug' }, stream), audit: pino({ messageKey: 'event' }, stream) },
        });
    });
    afterEach(async () => {
        lighttable.fault = undefined;
        lighttable.requests.length = 0;
        logged.length = 0;
        for (const client of clients.splice(0)) await client.close();
    });
    after(async () => {
        await harness.dispose();
        await lighttable.stop();
    });

    const events = (name: string): Record<string, unknown>[] =>
        logged.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === name);

    const HTTP = {
        PERISCOPE_TRANSPORT: 'http',
        PERISCOPE_AUTH: 'none',
        PERISCOPE_HOST: '127.0.0.1',
        PERISCOPE_RESULTS_STORE: 'filesystem',
    };
    const connect = async (env: Record<string, string>, services: Partial<ResultHarness> = {}): Promise<Client> => {
        const { service, exports, signer } = { ...harness, ...services };
        const loggers = nullLoggers();
        const registry = new SourceRegistry([config], loggers.log, () => source);
        const server = createMcpServer(
            { config: loadConfig(env), service, exports, registry, signer, loggers },
            LOCAL_CALLER,
            { kind: 'none' }
        );
        const [here, there] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test', version: '1.0.0' });
        await server.connect(there);
        await client.connect(here);
        clients.push(client);
        return client;
    };
    const connectHttp = (services?: Partial<ResultHarness>): Promise<Client> =>
        connect({ ...HTTP, PERISCOPE_ARTIFACT_HOSTS: lighttable.origin }, services);

    const call = async <T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> => {
        const result = await client.callTool({ name, arguments: args });
        const [content] = result.content as { text: string }[];
        return JSON.parse(content?.text ?? '{}') as T;
    };
    const exportsOf = async (client: Client, resultId: string, wait = 0): Promise<ExportAnswer[]> =>
        (await call<{ exports?: ExportAnswer[] }>(client, 'get_result', { resultId, wait })).exports ?? [];

    /** The `file` values of the rows of a result. */
    const filesOf = async (resultId: string): Promise<string[]> =>
        (await harness.service.readRows(resultId, 0, NAMES.length, ['file'])).rows.map(([file]) => file as string);

    const isUpload = (method: string): boolean => method === 'PUT';

    it('exports a whole result as it is stored, with a description of it', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '9000');
        const version = lighttable.upload();
        const done = await call<ExportAnswer & { resultId: string }>(client, 'export_result', {
            resultId,
            link: version.link,
        });
        const { manifest } = await harness.service.snapshot(resultId);
        assert.ok(manifest.files.length >= 2);
        const bytes = [...version.files.values()].reduce((sum, file) => sum + file.length, 0);
        assert.equal(done.status, 'succeeded', JSON.stringify(done));
        assert.equal(done.resultId, resultId);
        assert.deepEqual(done.total, { files: manifest.files.length + 1, bytes });
        assert.deepEqual(done.artifact, {
            id: version.id,
            version: 1,
            address: `https://lighttable.example.com/a/${version.id}`,
        });

        assert.deepEqual([...version.files.keys()], [...manifest.files.map((part) => part.path), 'manifest.json']);
        let rows = 0;
        for (const part of manifest.files) {
            const data = version.files.get(part.path) as Buffer;
            assert.equal(createHash('sha256').update(data).digest('hex'), part.sha256);
            rows += gunzipSync(data).toString().trimEnd().split('\n').length;
        }
        assert.equal(rows, 9000 + NAMES.length);

        const description = JSON.parse((version.files.get('manifest.json') as Buffer).toString()) as object;
        assert.deepEqual(description, {
            version: 1,
            source: 'files',
            status: 'succeeded',
            format: 'ndjson',
            compression: 'gzip',
            rowCount: rows,
            bytes: manifest.bytes,
            schema: manifest.schema,
            files: manifest.files.map(({ index: _index, ...part }) => part),
            createdAt: manifest.createdAt,
            completedAt: manifest.completedAt,
        });

        assert.deepEqual(await exportsOf(client, resultId), [
            Object.fromEntries(Object.entries(done).filter(([key]) => key !== 'resultId')),
        ]);
        const [start] = events('export.start');
        const [end, ...more] = events('export.end');
        assert.equal(start?.resultId, resultId);
        assert.deepEqual(more, []);
        assert.deepEqual(
            [end?.status, end?.artifact, end?.artifactVersion, end?.files, end?.bytes],
            ['succeeded', version.id, 1, manifest.files.length + 1, bytes]
        );
    });

    it('never stores, logs or shows a link', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '0');
        const version = lighttable.upload();
        const answers: unknown[] = [];
        lighttable.fault = (method) =>
            isUpload(method) ? { status: 403, message: `Lost the right to ${version.link}.` } : undefined;
        answers.push(await call(client, 'export_result', { resultId, link: version.link }));
        answers.push(await call(client, 'export_result', { resultId, link: `${version.link}?x` }));
        answers.push(await call(client, 'get_result', { resultId }));
        const directory = join(harness.dir, resultId, 'exports');
        for (const name of await readdir(directory)) answers.push(await readFile(join(directory, name), 'utf8'));
        const everything = JSON.stringify([answers, logged]);
        assert.match(everything, /Lost the right to/);
        assert.ok(!everything.includes(version.token));
    });

    it('exports original files under names of their own', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '0');
        const files = await filesOf(resultId);
        const version = lighttable.upload();
        const done = await call<ExportAnswer>(client, 'export_result', { resultId, link: version.link, files });
        assert.equal(done.status, 'succeeded', JSON.stringify(done));
        assert.deepEqual(done.paths, ['report.pdf', 'Report (2).pdf', 'a_b_ ü.txt', 'content.pdf']);
        assert.deepEqual([...version.files.keys()], done.paths);
        assert.deepEqual(
            [...version.files.values()],
            NAMES.map((name) => ORIGINALS[name]?.data)
        );
        assert.deepEqual(events('export.start')[0]?.originals, NAMES);

        // only files the result has listed, and nothing of Periscope's own
        const other = await filesOf(await harness.run(source, '0'));
        for (const file of [other[0] as string, 'state.json', 'cancel.json', '../state.json', 'files/x/e~1/docs/a']) {
            const refused = await call<ExportAnswer>(client, 'export_result', {
                resultId,
                link: lighttable.upload().link,
                files: [files[0], file],
            });
            assert.equal(refused.error?.code, 'not_found', file);
        }
    });

    it('says when an original file has gone since the query', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '0');
        const [file] = await filesOf(resultId);
        const name = NAMES[0] as string;
        const original = ORIGINALS[name] as { data: Buffer; contentType: string };
        delete ORIGINALS[name];
        try {
            const version = lighttable.upload();
            const failed = await call<ExportAnswer>(client, 'export_result', {
                resultId,
                link: version.link,
                files: [file],
            });
            assert.equal(failed.status, 'failed');
            assert.deepEqual(failed.error, { code: 'not_found', message: 'The blob no longer exists' });
            assert.equal(version.completed, undefined);
        } finally {
            ORIGINALS[name] = original;
        }
    });

    it('refuses what is larger than the artifact may be before anything is uploaded', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '9000');
        for (const [limits, reason] of [
            [{ files: 2 }, /files, of at most 2/],
            [{ file_bytes: 1000 }, /a file of .* MB, of at most 0\.0 MB/],
            [{ artifact_bytes: 1000 }, /MB in total, of at most 0\.0 MB/],
        ] as const) {
            const refused = await call<ExportAnswer>(client, 'export_result', {
                resultId,
                link: lighttable.upload(limits).link,
            });
            assert.equal(refused.error?.code, 'too_large');
            assert.match(refused.error?.message ?? '', reason);
            assert.match(refused.error?.message ?? '', /Narrow the query/);
        }
        assert.ok(!lighttable.requests.some((request) => request.startsWith('PUT')));
    });

    it('exports what a failed query has left, and refuses a query that runs or left nothing', async () => {
        const client = await connectHttp();
        const link = lighttable.upload().link;
        const prepared = await source.validate('endless', undefined, {});
        const running = await harness.service.start(source, prepared, testCaller);
        const early = await call<ExportAnswer>(client, 'export_result', { resultId: running, link });
        assert.equal(early.error?.code, 'invalid_argument');
        assert.match(early.error?.message ?? '', /still running/);
        await harness.service.cancel(running);

        const partial = await call<ExportAnswer>(client, 'export_result', {
            resultId: await harness.run(source, 'partial'),
            link,
        });
        assert.equal(partial.status, 'succeeded', JSON.stringify(partial));

        const failed = await harness.run(source, 'fail');
        const nothing = await call<ExportAnswer>(client, 'export_result', { resultId: failed, link });
        assert.match(nothing.error?.message ?? '', /failed without rows/);
        const unknown = await call<ExportAnswer>(client, 'export_result', { resultId: 'r_nope', link });
        assert.equal(unknown.error?.code, 'not_found');
    });

    it('goes on in the background, and get_result follows it', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '9000');
        const { manifest } = await harness.service.snapshot(resultId);
        const { link } = lighttable.upload();
        lighttable.fault = (_method, path) => (path === 'files/part-0001.ndjson.gz' ? 'hang' : undefined);
        const exportId = await harness.exports.start({
            manifest,
            target: new UploadLink(resolveArtifactLink(link, parseArtifactHosts(lighttable.origin)), {
                pausesMs: [1],
                patienceMs: 1_500,
            }),
            caller: testCaller,
        });
        let [state] = await exportsOf(client, resultId, 0);
        while (state?.progress?.files === 0) [state] = await exportsOf(client, resultId, 0);
        assert.equal(state?.exportId, exportId);
        assert.equal(state?.status, 'running');
        assert.equal(state?.progress?.files, 1);
        assert.ok((state?.progress?.bytes ?? 0) >= (manifest.files[0]?.bytes ?? 0));
        assert.equal(state?.total?.files, manifest.files.length + 1);
        lighttable.fault = undefined;
        [state] = await exportsOf(client, resultId, 10);
        assert.equal(state?.status, 'succeeded', 'the hanging request was given up and sent again');
    });

    it('answers in time when it takes longer', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '0');
        lighttable.fault = (method) => (isUpload(method) ? 'hang' : undefined);
        const started = performance.now();
        const answer = await call<ExportAnswer & { next?: string }>(client, 'export_result', {
            resultId,
            link: lighttable.upload().link,
        });
        assert.ok(performance.now() - started < 12_000);
        assert.equal(answer.status, 'running');
        assert.match(answer.next ?? '', /get_result/);
        await harness.exports.cancel(resultId);
    });

    it('stops with cancel_query', async () => {
        const client = await connectHttp();
        const resultId = await harness.run(source, '9000');
        const version = lighttable.upload();
        lighttable.fault = (method) => (isUpload(method) ? 'hang' : undefined);
        const exporting = call<ExportAnswer>(client, 'export_result', { resultId, link: version.link });
        while (!lighttable.requests.some((request) => request.startsWith('PUT'))) {
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const cancelled = await call<{ status: string; exports: ExportAnswer[] }>(client, 'cancel_query', { resultId });
        assert.equal(cancelled.status, 'succeeded', 'the result itself stays');
        assert.equal(cancelled.exports[0]?.status, 'cancelled');
        assert.equal((await exporting).status, 'cancelled');
        assert.equal(version.completed, undefined);
        assert.equal(events('export.end')[0]?.status, 'cancelled');

        // a cancelled export does not stand in the way of the next one
        lighttable.fault = undefined;
        const again = await call<ExportAnswer>(client, 'export_result', { resultId, link: lighttable.upload().link });
        assert.equal(again.status, 'succeeded');
    });

    /** A second instance on the same store. */
    const secondInstance = (
        loggers = nullLoggers(),
        store = new FilesystemResultStore(harness.dir)
    ): Pick<ResultHarness, 'service' | 'exports'> => {
        return {
            service: new ResultService({
                store,
                storeDescriptor: { kind: 'filesystem', dir: harness.dir },
                retentionMs: 3_600_000,
                partBytes: 20_000,
                maxConcurrentQueriesPerUser: 8,
                read: { maxRows: 500, maxBytes: 65_536, maxValueChars: 2000 },
                loggers,
                signer: harness.signer,
            }),
            exports: new ExportService({ store, maxConcurrentExportsPerUser: 8, loggers }),
        };
    };

    it('is seen and cancelled by another instance', async () => {
        const second = secondInstance();
        const [here, there] = [await connectHttp(), await connectHttp(second)];
        const resultId = await harness.run(source, '9000');
        lighttable.fault = (method) => (isUpload(method) ? 'hang' : undefined);
        const exporting = call<ExportAnswer>(here, 'export_result', { resultId, link: lighttable.upload().link });
        let [seen] = await exportsOf(there, resultId);
        while (!seen) [seen] = await exportsOf(there, resultId);
        assert.equal(seen.status, 'running');
        const cancelling = call<{ exports: ExportAnswer[] }>(there, 'cancel_query', { resultId });
        // the first instance finds the marker some time later, as on its five-second timer
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await harness.exports.pollRemoteCancellations();
        assert.equal((await cancelling).exports[0]?.status, 'cancelled');
        assert.equal((await exporting).status, 'cancelled');

        // and the outcome of an export of one instance is the same on the other
        lighttable.fault = undefined;
        const done = await call<ExportAnswer>(here, 'export_result', { resultId, link: lighttable.upload().link });
        assert.deepEqual((await exportsOf(there, resultId))[0]?.artifact, done.artifact);
    });

    const abandoned = (resultId: string, heartbeatAt: number): ExportState => ({
        version: 1,
        exportId: `e_${'0'.repeat(22)}`,
        resultId,
        source: 'files',
        creator: 'user-of-the-dead-replica',
        status: 'running',
        startedAt: new Date(heartbeatAt - 1000).toISOString(),
        heartbeatAt: new Date(heartbeatAt).toISOString(),
        progress: { files: 1, bytes: 10 },
    });

    it('is reported as failed when its instance has died, and closed by the sweep', async () => {
        const client = await connectHttp();
        const { store } = harness.service;
        const resultId = await harness.run(source, '0');
        const state = abandoned(resultId, Date.now() - 60_000);
        const path = exportStatePath(resultId, state.exportId);
        await putJson(store, path, state);
        const [seen] = await exportsOf(client, resultId);
        assert.equal(seen?.status, 'failed');
        assert.match(seen?.error?.message ?? '', /replica .* stopped; export again/);
        const survivor = secondInstance(harness.loggers).service;
        await survivor.sweep();
        assert.equal((await getJson<ExportState>(store, path))?.status, 'running', 'it may only be slow');
        assert.equal(events('export.end').length, 0);

        await putJson(store, path, abandoned(resultId, Date.now() - 600_000));
        await survivor.sweep();
        await survivor.sweep();
        assert.equal((await getJson<ExportState>(store, path))?.status, 'failed');
        assert.deepEqual(
            events('export.end').map((event) => [event.user, event.status]),
            [['user-of-the-dead-replica', 'failed']]
        );
    });

    it('keeps the outcome that its instance stores while the sweep is about to close it', async () => {
        const { store } = harness.service;
        const resultId = await harness.run(source, '0');
        const state = { ...abandoned(resultId, Date.now() - 600_000), publishing: true };
        const path = exportStatePath(resultId, state.exportId);
        await putJson(store, path, state);
        const theirs = new FilesystemResultStore(harness.dir);
        const replace = theirs.replace.bind(theirs);
        theirs.replace = async (...args) => {
            await putJson(store, path, { ...state, status: 'succeeded' });
            return replace(...args);
        };
        await secondInstance(harness.loggers, theirs).service.sweep();
        assert.equal((await getJson<ExportState>(store, path))?.status, 'succeeded');
        assert.equal(events('export.end').length, 0, 'the instance reports it itself');
    });

    it('is reported as unconfirmed when its instance has died while it was completed', async () => {
        const client = await connectHttp();
        const { store } = harness.service;
        const resultId = await harness.run(source, '0');
        const state = { ...abandoned(resultId, Date.now() - 600_000), publishing: true };
        await putJson(store, exportStatePath(resultId, state.exportId), state);
        const [seen] = await exportsOf(client, resultId);
        assert.equal(seen?.status, 'unconfirmed');
        assert.equal(seen?.error?.code, 'unconfirmed');
        assert.match(seen?.error?.message ?? '', /may be complete: look at the artifact/);
        await secondInstance(harness.loggers).service.sweep();
        assert.deepEqual(
            events('export.end').map((event) => [event.status, event.error]),
            [['unconfirmed', 'unconfirmed']]
        );
    });

    it('notes the completion before it happens, and stores its outcome when the store fails at first', async () => {
        let failures = 1;
        class FailingStore extends FilesystemResultStore {
            override async put(path: string, body: Buffer | string): Promise<void> {
                if (path.includes('/exports/') && /"status":\s*"succeeded"/.test(String(body)) && failures-- > 0) {
                    throw new Error('store not available');
                }
                await super.put(path, body);
            }
        }
        const failing = await createResultHarness({
            store: (dir) => new FailingStore(dir),
            loggers: harness.loggers,
        });
        try {
            const resultId = await failing.run(source, '0');
            const directory = join(failing.dir, resultId, 'exports');
            const stored = (): ExportState => {
                const [name = ''] = readdirSync(directory).filter((entry) => entry.endsWith('.json'));
                return JSON.parse(readFileSync(join(directory, name), 'utf8')) as ExportState;
            };
            let before: ExportState | undefined;
            lighttable.fault = (_method, path) => {
                if (path === 'complete') before = stored();
                return undefined;
            };
            const client = await connectHttp(failing);
            const done = await call<ExportAnswer>(client, 'export_result', {
                resultId,
                link: lighttable.upload().link,
            });
            assert.deepEqual([before?.status, before?.publishing], ['running', true]);
            assert.equal(done.status, 'succeeded', JSON.stringify(done));
            assert.ok(failures < 1, 'the first attempt failed');
            assert.deepEqual(stored().destination, { artifact: done.artifact });
            assert.deepEqual(
                events('export.end').map((event) => event.status),
                ['succeeded']
            );
        } finally {
            await failing.dispose();
        }
    });

    it('lists the running or latest export in detail, ten more in short, and counts the rest', async () => {
        const client = await connectHttp();
        const { store } = harness.service;
        const resultId = await harness.run(source, '0');
        const paths = Array.from({ length: 60 }, (_, i) => `file ${i}.pdf`);
        const now = Date.now();
        const put = async (index: number, changes: Partial<ExportState>): Promise<string> => {
            const exportId = `e_${String(index).padStart(22, '0')}`;
            const state = { ...abandoned(resultId, now - index * 60_000), paths, ...changes, exportId };
            await putJson(store, exportStatePath(resultId, exportId), state);
            return exportId;
        };
        const directory = '/data/export';
        const ended: string[] = [];
        for (let i = 0; i < 14; i++) ended.push(await put(i, { status: 'succeeded', destination: { directory } }));
        const list = () => call<{ exports: ExportAnswer[]; moreExports?: number }>(client, 'get_result', { resultId });

        const { exports, moreExports } = await list();
        assert.deepEqual(
            exports.map((entry) => entry.exportId),
            ended.slice(0, 11)
        );
        assert.equal(moreExports, 3);
        assert.deepEqual([exports[0]?.paths, exports[0]?.morePaths], [paths.slice(0, 50), 10]);
        assert.deepEqual(Object.keys(exports[1] ?? {}).sort(), ['directory', 'exportId', 'startedAt', 'status']);

        const running = await put(99, { heartbeatAt: new Date().toISOString() });
        const during = await list();
        assert.equal(during.exports[0]?.exportId, running);
        assert.deepEqual(during.exports[0]?.progress, { files: 1, bytes: 10 });
        assert.equal(during.exports.length, 11);
        assert.equal(during.moreExports, 4);
    });

    it('keeps an expired result while it is exported, and exports no expired result', async () => {
        const client = await connectHttp();
        const { store } = harness.service;
        const resultId = await harness.run(source, '9000');
        const path = `${resultId}/${MANIFEST_PATH}`;
        const version = lighttable.upload();
        lighttable.fault = (_method, name) => (name === 'manifest.json' ? { status: 503 } : undefined);
        const exporting = call<ExportAnswer>(client, 'export_result', { resultId, link: version.link });
        while (lighttable.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));

        const manifest = (await getJson<Manifest>(store, path)) as Manifest;
        await putJson(store, path, { ...manifest, expiresAt: new Date(Date.now() - 1000).toISOString() });
        const second = secondInstance();
        assert.equal(await second.service.sweep(), 0, 'another instance leaves it alone as well');
        lighttable.fault = undefined;
        assert.equal((await exporting).status, 'succeeded');
        assert.ok(version.completed);

        const late = await second.service.snapshot(resultId);
        assert.equal(late.manifest.status, 'expired');
        const refused = await call<ExportAnswer>(await connectHttp(second), 'export_result', {
            resultId,
            link: lighttable.upload().link,
        });
        assert.equal(refused.error?.code, 'expired');
        assert.equal(await second.service.sweep(), 1, 'it goes with the next sweep');
    });

    it('fails cleanly when the store has deleted the result in the meantime', async () => {
        const resultId = await harness.run(source, '9000');
        const { manifest } = await harness.service.snapshot(resultId);
        const version = lighttable.upload();
        await rm(join(harness.dir, resultId, 'part-0001.ndjson.gz'));
        const failed = await call<ExportAnswer>(await connectHttp(), 'export_result', {
            resultId,
            link: version.link,
        });
        assert.ok(manifest.files.length > 1);
        assert.equal(failed.error?.code, 'expired');
        assert.equal(version.completed, undefined);
    });

    it('limits exports per user, and ends them when the server shuts down', async () => {
        const store = new FilesystemResultStore(harness.dir);
        const exports = new ExportService({ store, maxConcurrentExportsPerUser: 1, loggers: nullLoggers() });
        const resultId = await harness.run(source, '9000');
        const { manifest } = await harness.service.snapshot(resultId);
        lighttable.fault = () => 'hang';
        const start = (): Promise<string> =>
            exports.start({
                manifest,
                target: new UploadLink(
                    resolveArtifactLink(lighttable.upload().link, parseArtifactHosts(lighttable.origin))
                ),
                caller: testCaller,
            });
        const [first, second] = await Promise.allSettled([start(), start()]);
        assert.equal(first.status, 'fulfilled');
        assert.match(
            second.status === 'rejected' ? String(second.reason) : '',
            /Too many concurrent exports \(1\) for this sign-in: .* somebody else who shares the sign-in started\. Export again in a moment, or cancel one of your own$/
        );
        await exports.shutdown();
        const [state] = await secondInstance().exports.list(resultId);
        assert.equal(state?.status, 'failed');
        assert.match(state?.error?.message ?? '', /restarted .* export again/);
        await assert.rejects(start(), /shutting down/);
    });

    it('is a tool only where there is a place to export to', async () => {
        const inputs = async (env: Record<string, string>) => {
            const client = await connect(env);
            const { tools } = await client.listTools();
            const tool = tools.find(({ name }) => name === 'export_result');
            if (!tool) {
                assert.doesNotMatch(`${client.getInstructions()}${JSON.stringify(tools)}`, /export/i);
                return undefined;
            }
            assert.equal(tool.annotations?.readOnlyHint, false);
            assert.equal(tool.annotations?.destructiveHint, false);
            assert.match(client.getInstructions() ?? '', /export_result/);
            const { properties = {}, required = [] } = tool.inputSchema;
            return { inputs: Object.keys(properties).sort(), required: [...required].sort() };
        };
        const hosts = { PERISCOPE_ARTIFACT_HOSTS: 'https://lighttable.example.com' };
        assert.equal(await inputs(HTTP), undefined);
        assert.deepEqual(await inputs({ ...HTTP, ...hosts }), {
            inputs: ['files', 'link', 'resultId'],
            required: ['link', 'resultId'],
        });
        assert.deepEqual(await inputs({}), {
            inputs: ['directory', 'files', 'resultId'],
            required: ['directory', 'resultId'],
        });
        assert.deepEqual(await inputs(hosts), {
            inputs: ['directory', 'files', 'link', 'resultId'],
            required: ['resultId'],
        });
    });

    it('writes to a directory when started locally, or to a link, but not to both', async () => {
        const base = await mkdtemp(join(tmpdir(), 'periscope-export-'));
        try {
            const client = await connect({ PERISCOPE_ARTIFACT_HOSTS: lighttable.origin });
            const resultId = await harness.run(source, '0');
            const directory = join(base, 'new', 'export');
            const done = await call<ExportAnswer>(client, 'export_result', { resultId, directory });
            assert.equal(done.status, 'succeeded', JSON.stringify(done));
            assert.equal(done.directory, directory);
            assert.deepEqual((await readdir(directory)).sort(), ['manifest.json', 'part-0000.ndjson.gz']);

            const again = await call<ExportAnswer>(client, 'export_result', { resultId, directory });
            assert.match(again.error?.message ?? '', /is not empty/);
            const { link } = lighttable.upload();
            const linked = await call<ExportAnswer>(client, 'export_result', { resultId, link });
            assert.equal(linked.status, 'succeeded');
            const both = await call<ExportAnswer>(client, 'export_result', { resultId, link, directory });
            assert.match(both.error?.message ?? '', /not both/);
            const neither = await call<ExportAnswer>(client, 'export_result', { resultId, link: '' });
            assert.match(neither.error?.message ?? '', /link or directory/);
        } finally {
            await rm(base, { recursive: true, force: true });
        }
    });
});
