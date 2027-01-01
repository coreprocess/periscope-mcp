import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../../src/config/env.ts';
import { RESULT_TOOLS, type SourceConfig } from '../../src/config/sources.ts';
import { PeriscopeError } from '../../src/core/errors.ts';
import { compileFilter } from '../../src/core/glob.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { SourceAdapter } from '../../src/sources/adapter.ts';
import { DESCRIBE_TIMEOUT_MS, MAX_QUERY_CHARS } from '../../src/sources/common.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import { LOCAL_CALLER } from '../../src/tools/context.ts';
import { createMcpServer, MAX_READ_COLUMN_CHARS, MAX_READ_COLUMNS } from '../../src/tools/tools.ts';
import { createResultHarness, type ResultHarness } from '../helpers/results.ts';

const config = {
    name: 'files',
    type: 'blob',
    roles: [],
    labels: [],
    maxQueryDurationMs: 60_000,
    maxResultBytes: 1024,
} as unknown as SourceConfig;

const working: SourceAdapter = {
    config,
    init: async () => undefined,
    info: () => ({ name: 'files', queryLanguage: 'a glob' }) as ReturnType<SourceAdapter['info']>,
    describe: async (path, filter) => ({ level: 'containers', path: path ?? null, filter: filter ?? null }),
    validate: async (query, params, options) => ({ query, params, options }),
    execute: async () => ({ format: 'ndjson', batches: Readable.from([]) }),
    close: async () => undefined,
};

const never = (): Promise<never> => new Promise(() => undefined);

interface Answer {
    isError: boolean;
    body: { source?: { name: string; limits: object }; error?: { code: string; message: string }; resultId?: string };
}

describe('the tool of a source', () => {
    let harness: ResultHarness;
    const clients: Client[] = [];

    before(async () => {
        harness = await createResultHarness();
    });

    afterEach(async () => {
        mock.timers.reset();
        for (const client of clients.splice(0)) await client.close();
    });

    after(() => harness.dispose());

    const connect = async (overrides: Partial<SourceAdapter>): Promise<Client> => {
        const loggers = nullLoggers();
        const registry = new SourceRegistry([config], loggers.log, () => ({ ...working, ...overrides }));
        const server = createMcpServer(
            {
                config: loadConfig({ PERISCOPE_PORT: '0' }),
                service: harness.service,
                exports: harness.exports,
                registry,
                signer: harness.signer,
                loggers,
            },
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

    const call = async (client: Client, args: Record<string, unknown>): Promise<Answer> => {
        const result = await client.callTool({ name: 'files', arguments: args }, { timeout: 2 * DESCRIBE_TIMEOUT_MS });
        const [content] = result.content as { text: string }[];
        return { isError: result.isError === true, body: JSON.parse(content?.text ?? '{}') as Answer['body'] };
    };

    it('stands beside the tools for results, whose names no source can have', async () => {
        const { tools } = await (await connect({})).listTools();
        assert.deepEqual(tools.map((tool) => tool.name).sort(), ['files', ...Object.values(RESULT_TOOLS)].sort());
    });

    it('declares no extension over stdio, where no request carries a configuration', async () => {
        const client = await connect({});
        const capabilities = client.getServerCapabilities();
        assert.equal(capabilities?.extensions, undefined);
        assert.equal(capabilities?.resources, undefined);
        assert.ok(capabilities?.tools);
    });

    it('still tells how to query the source when its top level cannot be listed', async () => {
        const client = await connect({
            describe: async () => {
                throw new PeriscopeError('source_error', 'This request is not authorized');
            },
        });
        const { isError, body } = await call(client, {});
        assert.equal(isError, false);
        assert.equal(body.source?.name, 'files');
        assert.ok(body.source?.limits);
        assert.deepEqual(body.error, { code: 'source_error', message: 'This request is not authorized' });

        const level = await call(client, { path: 'docs' });
        assert.equal(level.isError, true);
        assert.equal(level.body.source, undefined);
        assert.equal(level.body.error?.code, 'source_error');
    });

    it('fails when the source cannot be reached at all', async () => {
        const client = await connect({
            init: async () => {
                throw new Error('connect ECONNREFUSED');
            },
        });
        const { isError, body } = await call(client, {});
        assert.equal(isError, true);
        assert.match(body.error?.message ?? '', /'files' is unavailable: connect ECONNREFUSED/);
    });

    it('answers within one time limit, whether the source gets ready or describes, and tells it to stop', async () => {
        const reached = Promise.withResolvers<AbortSignal | undefined>();
        const starting = await connect({
            init: () => {
                reached.resolve(undefined);
                return never();
            },
        });
        mock.timers.enable({ apis: ['setTimeout'] });
        const unready = call(starting, {});
        await reached.promise;
        mock.timers.tick(DESCRIBE_TIMEOUT_MS);
        assert.equal((await unready).body.error?.code, 'timeout');
        mock.timers.reset();

        const described = Promise.withResolvers<AbortSignal>();
        const initialized = Promise.withResolvers<void>();
        const initializing = Promise.withResolvers<void>();
        const slow = await connect({
            init: () => {
                initializing.resolve();
                return initialized.promise;
            },
            describe: (_path, _filter, signal) => {
                described.resolve(signal);
                return never();
            },
        });
        mock.timers.enable({ apis: ['setTimeout'] });
        const pending = call(slow, {});
        await initializing.promise;
        mock.timers.tick(DESCRIBE_TIMEOUT_MS - 1);
        initialized.resolve();
        const signal = await described.promise;
        assert.equal(signal.aborted, false);
        mock.timers.tick(1);
        assert.equal(signal.aborted, true);
        const { isError, body } = await pending;
        assert.equal(isError, false);
        assert.equal(body.source?.name, 'files');
        assert.equal(body.error?.code, 'timeout');
    });

    it('takes empty arguments as left out, and no argument that has no effect', async () => {
        const client = await connect({});
        const top = await call(client, { query: '', path: '', filter: '', params: null, options: {} });
        assert.equal(top.body.source?.name, 'files');
        const started = await call(client, { query: '**', path: '', filter: '' });
        assert.ok(started.body.resultId);

        const useless = [{ params: ['x'] }, { path: 'docs', options: { container: 'docs' } }];
        for (const args of [...useless, { query: '**', path: 'docs' }, { query: '**', filter: 'x' }]) {
            const { isError, body } = await call(client, args);
            assert.equal(isError, true, JSON.stringify(args));
            assert.equal(body.error?.code, 'invalid_argument');
        }
    });

    it('refuses a query that is longer than a query may be before the source reads it', async () => {
        const read: number[] = [];
        const client = await connect({
            validate: async (query, params, options) => {
                read.push(query.length);
                return { query, params, options };
            },
        });
        assert.equal(MAX_QUERY_CHARS, 100_000);
        const longest = await call(client, { query: 'x'.repeat(MAX_QUERY_CHARS) });
        assert.ok(longest.body.resultId);
        const refusal = (chars: number) => ({
            code: 'query_rejected',
            message: `The query is ${chars} characters long; a query may have at most 100000 characters`,
        });
        const longer = await call(client, { query: 'x'.repeat(MAX_QUERY_CHARS + 1) });
        assert.equal(longer.isError, true);
        assert.deepEqual(longer.body.error, refusal(100_001));
        // what a megabyte of it would cost the reader of a source is not found out: comment starts, which Postgres'
        // scanner reads again from each one, and a path of names for a lexer
        for (const query of [`select 1 ${'/**/'.repeat(250_000)}`, `select a${'.a'.repeat(500_000)}`]) {
            const { isError, body } = await call(client, { query });
            assert.equal(isError, true);
            assert.deepEqual(body.error, refusal(query.length));
        }
        // the length counts before what else is wrong with the call
        const both = await call(client, { query: 'x'.repeat(MAX_QUERY_CHARS + 1), path: 'docs' });
        assert.deepEqual(both.body.error, refusal(100_001));
        assert.deepEqual(read, [MAX_QUERY_CHARS]);
    });

    it('answers a filter that is longer than a filter may be like a level that cannot be listed', async () => {
        // as the adapters do: the filter is made a pattern before anything is listed
        const client = await connect({
            describe: async (path, filter) => ({ level: 'containers', path, matches: compileFilter(filter)('docs') }),
        });
        const refusal = {
            code: 'invalid_argument',
            message: 'The filter is 4097 characters long; a filter may have at most 4096 characters',
        };
        assert.equal((await call(client, { path: 'docs', filter: '*'.repeat(4096) })).isError, false);
        const below = await call(client, { path: 'docs', filter: '*'.repeat(4097) });
        assert.equal(below.isError, true);
        assert.deepEqual(below.body.error, refusal);
        // without a path the answer still tells how to query the source
        const top = await call(client, { filter: '*'.repeat(4097) });
        assert.equal(top.isError, false);
        assert.equal(top.body.source?.name, 'files');
        assert.deepEqual(top.body.error, refusal);
    });

    it('refuses more columns, and longer ones, than a window of a result names, before any row is read', async () => {
        const documents = Array.from({ length: 500 }, (_, i) => ({ a: { b: i }, c: 'x' }));
        const client = await connect({
            execute: async () => ({ format: 'ndjson', batches: Readable.from([documents]) }),
        });
        const { resultId } = (await call(client, { query: '**' })).body;
        const tool = async (
            name: string,
            args: Record<string, unknown>
        ): Promise<{ isError: boolean; text: string }> => {
            const result = await client.callTool({ name, arguments: { resultId, ...args } });
            const [content] = result.content as { text: string }[];
            return { isError: result.isError === true, text: content?.text ?? '' };
        };
        let status = 'queued';
        while (status === 'queued' || status === 'running') {
            status = (JSON.parse((await tool(RESULT_TOOLS.get, { wait: 5 })).text) as { status: string }).status;
        }
        assert.equal(status, 'succeeded');
        const read = (columns: string[]) => tool(RESULT_TOOLS.read, { limit: 500, columns });
        assert.equal(MAX_READ_COLUMNS, 500);
        assert.equal(MAX_READ_COLUMN_CHARS, 256);

        const most = await read([...Array.from({ length: MAX_READ_COLUMNS - 2 }, () => 'c'), 'a.b', 'x'.repeat(256)]);
        assert.equal(most.isError, false);
        const window = JSON.parse(most.text) as { columns: string[]; rows: unknown[][] };
        assert.equal(window.columns.length, 500);
        assert.deepEqual(window.rows[0]?.slice(-3), ['x', 0, null]);

        const tooMany =
            'Input validation error: Invalid arguments for tool read_result: columns: Too big: expected array to have <=500 items';
        const tooLong =
            'Input validation error: Invalid arguments for tool read_result: columns.0: Too big: expected string to have <=256 characters';
        assert.deepEqual(await read(Array.from({ length: MAX_READ_COLUMNS + 1 }, () => 'c')), {
            isError: true,
            text: tooMany,
        });
        assert.deepEqual(await read(['x'.repeat(MAX_READ_COLUMN_CHARS + 1)]), { isError: true, text: tooLong });
        // as many columns as a request holds, which were 130 million cells and a gigabyte before a byte limit counted,
        // and one path that was split anew for every row
        const started = performance.now();
        assert.deepEqual(await read(Array.from({ length: 260_000 }, () => 'c')), { isError: true, text: tooMany });
        assert.deepEqual(await read([`a${'.a'.repeat(250_000)}`]), { isError: true, text: tooLong });
        const took = performance.now() - started;
        assert.ok(took < 1000, `the two calls took ${took.toFixed(0)} ms`);
    });
});
