import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { type Config, loadConfig } from '../../src/config/env.ts';
import type { SourceConfig } from '../../src/config/sources.ts';
import { CONFIGURATION_EXTENSION } from '../../src/configuration/extension.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { createHttpApp } from '../../src/server/http.ts';
import type { SourceAdapter, SourceInfo } from '../../src/sources/adapter.ts';
import { LogAnalyticsAdapter } from '../../src/sources/loganalytics/adapter.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import type { ToolContext } from '../../src/tools/context.ts';
import { ARM_TOKEN, QUERY_TOKEN } from './azure.ts';
import { createResultHarness } from './results.ts';

/**
 * A Periscope for tests of the configuration extension: the real server over http on localhost, without
 * authorization. Its Log Analytics sources are real adapters, which a test points at a stand-in for Azure
 * (`azure.ts`); every other source is an adapter that answers from memory.
 */

/** An adapter that never leaves the process: it describes itself and returns one row that names it. */
export const memoryAdapter = (config: SourceConfig): SourceAdapter => ({
    config,
    init: async () => undefined,
    info: () => ({ name: config.name, type: config.type, queryLanguage: 'made-up' }) as SourceInfo,
    describe: async (path) => ({ level: 'top', of: config.name, path: path ?? null }),
    validate: async (query, params, options) => ({ query, params, options }),
    execute: async () => ({ format: 'ndjson', batches: Readable.from([[{ source: config.name }]]) }),
    close: async () => undefined,
});

const adapterFor = (config: SourceConfig): SourceAdapter =>
    config.type === 'loganalytics'
        ? new LogAnalyticsAdapter(config, {
              tokenProvider: async () => QUERY_TOKEN,
              discoveryTokenProvider: async () => ARM_TOKEN,
          })
        : memoryAdapter(config);

/** The configuration a request carries: a value, the mark of a host that is configuring, or none. */
export type Carried = { value: unknown } | { configuring: true } | undefined;

export interface JsonRpcAnswer {
    status: number;
    /** The id the answer names: the one of its request, or null where the answer is for no single request. */
    id?: unknown;
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: Record<string, unknown> };
}

export interface ToolAnswer {
    isError: boolean;
    /** The text of the answer, read as JSON where it is JSON. */
    body: Record<string, unknown>;
    text: string;
    structuredContent?: Record<string, unknown>;
}

export interface TestPeriscope {
    url: string;
    config: Config;
    context: ToolContext;
    /** Sends one JSON-RPC request the way a client of protocol version 2025-11-25 does. */
    request(method: string, params: Record<string, unknown>, carried?: Carried): Promise<JsonRpcAnswer>;
    /** The result of a request that the server may not refuse. */
    answer(method: string, params: Record<string, unknown>, carried?: Carried): Promise<Record<string, unknown>>;
    /** Sends a body as it is. */
    post(body: unknown): Promise<JsonRpcAnswer>;
    toolNames(carried?: Carried): Promise<string[]>;
    call(name: string, args: Record<string, unknown>, carried?: Carried): Promise<ToolAnswer>;
    /** Waits until a query has ended, and returns the status of its result. */
    ended(resultId: string, carried?: Carried): Promise<string>;
    /** Calls a tool, waits until the query it started has ended, and returns the rows of the result. */
    rows(name: string, args: Record<string, unknown>, carried?: Carried): Promise<unknown[]>;
    close(): Promise<void>;
}

/** The JSON-RPC message of an answer, which comes as JSON or as the one event of a stream. */
const messageOf = (contentType: string, text: string): Record<string, unknown> => {
    if (!contentType.includes('text/event-stream')) return text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const data = text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .join('');
    return JSON.parse(data) as Record<string, unknown>;
};

export const startPeriscope = async (env: Record<string, string>): Promise<TestPeriscope> => {
    const harness = await createResultHarness();
    const config = loadConfig({
        PERISCOPE_TRANSPORT: 'http',
        PERISCOPE_HOST: '127.0.0.1',
        PERISCOPE_PORT: '0',
        PERISCOPE_AUTH: 'none',
        PERISCOPE_RESULTS_STORE: 'filesystem',
        ...env,
    });
    const loggers = nullLoggers();
    const registry = new SourceRegistry(config.sources, loggers.log, adapterFor);
    const { service, exports, signer } = harness;
    const context: ToolContext = { config, service, exports, registry, signer, loggers };
    const server: Server = createHttpApp(config, context).listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    let nextId = 1;

    const post = async (body: unknown): Promise<JsonRpcAnswer> => {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify(body),
        });
        const message = messageOf(response.headers.get('content-type') ?? '', await response.text());
        return {
            status: response.status,
            id: message.id,
            result: message.result as JsonRpcAnswer['result'],
            error: message.error as JsonRpcAnswer['error'],
        };
    };
    const request: TestPeriscope['request'] = (method, params, carried) =>
        post({
            jsonrpc: '2.0',
            id: nextId++,
            method,
            params: { ...params, ...(carried ? { _meta: { [CONFIGURATION_EXTENSION]: carried } } : {}) },
        });
    const answer: TestPeriscope['answer'] = async (method, params, carried) => {
        const { result, error } = await request(method, params, carried);
        if (!result) throw new Error(`${method} was refused: ${JSON.stringify(error)}`);
        return result;
    };
    const call: TestPeriscope['call'] = async (name, args, carried) => {
        const result = await answer('tools/call', { name, arguments: args }, carried);
        const text = (result.content as { text?: string }[]).map((block) => block.text ?? '').join('');
        const body = text.startsWith('{') ? (JSON.parse(text) as Record<string, unknown>) : {};
        const structuredContent = result.structuredContent as ToolAnswer['structuredContent'];
        return { isError: result.isError === true, body, text, structuredContent };
    };

    const ended: TestPeriscope['ended'] = async (resultId, carried) => {
        for (;;) {
            const { body, isError, text } = await call('get_result', { resultId, wait: 10 }, carried);
            if (isError) throw new Error(`the result cannot be read: ${text}`);
            if (body.status !== 'queued' && body.status !== 'running') return body.status as string;
        }
    };

    return {
        url,
        config,
        context,
        request,
        answer,
        post,
        call,
        toolNames: async (carried) => {
            const { tools } = await answer('tools/list', {}, carried);
            return (tools as { name: string }[]).map((tool) => tool.name);
        },
        ended,
        rows: async (name, args, carried) => {
            const started = await call(name, args, carried);
            if (started.isError) throw new Error(`the query was not started: ${started.text}`);
            const resultId = started.body.resultId as string;
            const status = await ended(resultId, carried);
            if (status !== 'succeeded') throw new Error(`the query ended as ${status}`);
            return (await call('read_result', { resultId }, carried)).body.rows as unknown[];
        },
        close: async () => {
            await new Promise((resolve) => server.close(resolve));
            await harness.dispose();
        },
    };
};

/**
 * Asks `/healthz` of the server at `url` again and again until told to stop; answers with the longest time an
 * answer took. The server runs in this process, so a thread that is held also holds the next question back: the
 * time counts from when a question was due, not from when it could be sent.
 */
export const watchHealth = (url: string): { stop(): Promise<number> } => {
    let watching = true;
    const slowest = (async () => {
        let longest = 0;
        let due = performance.now();
        while (watching) {
            const response = await fetch(url.replace('/mcp', '/healthz'));
            assert.equal(response.status, 200);
            await response.arrayBuffer();
            longest = Math.max(longest, performance.now() - due);
            due = performance.now() + 10;
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return longest;
    })();
    return {
        stop: () => {
            watching = false;
            return slowest;
        },
    };
};
