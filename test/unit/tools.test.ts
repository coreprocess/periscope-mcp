import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { after, afterEach, before, describe, it, mock } from 'node:test';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { loadConfig } from '../../src/config/env.ts';
import { RESULT_TOOLS, type SourceConfig } from '../../src/config/sources.ts';
import { PeriscopeError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { SourceAdapter } from '../../src/sources/adapter.ts';
import { DESCRIBE_TIMEOUT_MS } from '../../src/sources/common.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import { LOCAL_CALLER } from '../../src/tools/context.ts';
import { createMcpServer } from '../../src/tools/tools.ts';
import { createResultHarness, type ResultHarness } from '../helpers/results.ts';

const config = {
    name: 'files',
    type: 'blob',
    roles: [],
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
            LOCAL_CALLER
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
});
