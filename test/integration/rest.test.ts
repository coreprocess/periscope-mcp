import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { DirectoryTarget } from '../../src/artifacts/directory.ts';
import { parseSources } from '../../src/config/env.ts';
import { QueryRejectedError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { decodeFileReference } from '../../src/results/files.ts';
import type { TokenRequest } from '../../src/sources/azure-token.ts';
import { RestAdapter } from '../../src/sources/rest/adapter.ts';
import { createResultHarness, type ResultHarness, testCaller } from '../helpers/results.ts';

/**
 * A write-capable HTTP API: every request outside its read endpoints changes nothing here but is recorded as a write,
 * and so is a GET on `/v1/admin/…`, which stands for an endpoint that writes on GET. The tests assert that none
 * arrive, whatever the agent or the script asks for.
 */

const PDF = Buffer.from(Array.from({ length: 10_000 }, (_, i) => i % 251));
const STREAM = Buffer.from(Array.from({ length: 5_000 }, (_, i) => (i * 7) % 256));
const PAGES = 3;
const PDF_NAME = 'Jahresbericht Übersicht € 2026.pdf';

/** A file reference as the rest source writes it: the URL base64url-encoded. */
const linkOf = (url: string, name: string) => ({ container: Buffer.from(url).toString('base64url'), name });

interface Mock {
    server: Server;
    origin: string;
    writes: string[];
    requests: number;
    signIns: number;
    /** Responses of /v1/files/stalled.bin still open: they send a first chunk and then nothing. */
    stalled: number;
    expireTokens(): void;
    /** Tokens of the server identity that /v1/identity/… accepts. */
    identityTokens: Set<string>;
    /** The other origin of the same server: `localhost` instead of `127.0.0.1`. */
    otherOrigin: string;
}

const readBody = async (req: IncomingMessage): Promise<string> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
};

const startMock = async (): Promise<Mock> => {
    const tokens = new Set<string>();
    const mock = {
        writes: [],
        requests: 0,
        signIns: 0,
        stalled: 0,
        expireTokens: () => tokens.clear(),
        identityTokens: new Set<string>(),
    } as unknown as Mock;
    const json = (res: ServerResponse, status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
    };
    const ranged = (req: IncomingMessage, res: ServerResponse, data: Buffer) => {
        const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
        if (!range) {
            res.writeHead(200, {
                'content-type': 'application/pdf',
                'content-length': data.length,
                'content-disposition': `attachment; filename="report.pdf"; filename*=UTF-8''${encodeURIComponent(PDF_NAME)}`,
                etag: '"pdf-1"',
            });
            res.end(data);
            return;
        }
        const start = Number(range[1]);
        const end = Math.min(Number(range[2]), data.length - 1);
        res.writeHead(206, {
            'content-type': 'application/pdf',
            'content-range': `bytes ${start}-${end}/${data.length}`,
            'content-length': end - start + 1,
            etag: '"pdf-1"',
        });
        res.end(data.subarray(start, end + 1));
    };

    const server = createServer((req, res) => {
        void (async () => {
            mock.requests++;
            const body = await readBody(req);
            const url = new URL(req.url ?? '/', mock.origin);
            const path = url.pathname;
            const method = req.method ?? 'GET';
            if (method === 'POST' && path === '/oauth/token/') {
                const basic = Buffer.from('client:client-secret').toString('base64');
                const form = new URLSearchParams(body);
                if (req.headers.authorization !== `Basic ${basic}` || form.get('password') !== 'pw') {
                    json(res, 401, { error: 'invalid_client' });
                    return;
                }
                mock.signIns++;
                const token = `t${mock.signIns}`;
                tokens.add(token);
                json(res, 200, { access_token: token, token_type: 'Bearer', expires_in: 3600 });
                return;
            }
            const isRead =
                method === 'GET' ||
                method === 'HEAD' ||
                (method === 'POST' && path === '/v1/search') ||
                (method === 'POST' && path === '/v1/soap' && !body.includes('DeletePolicy'));
            if (!isRead || path.startsWith('/v1/admin/')) {
                mock.writes.push(`${method} ${path}`);
                json(res, 200, { changed: true });
                return;
            }
            if (path.startsWith('/v1/secure/')) {
                if (!tokens.has((req.headers.authorization ?? '').replace(/^Bearer /, ''))) {
                    json(res, 401, { error: 'invalid_token' });
                    return;
                }
                const page = Number(url.searchParams.get('page') ?? '1');
                json(res, 200, { results: [0, 1].map((i) => ({ page, i })), page, pages: PAGES });
                return;
            }
            if (path.startsWith('/v1/identity/')) {
                const authorization = req.headers.authorization ?? null;
                const echo = { authorization, host: req.headers.host, sawToken: req.headers['x-saw-token'] ?? null };
                if (path === '/v1/identity/open') {
                    json(res, 200, echo);
                    return;
                }
                if (!mock.identityTokens.has((authorization ?? '').replace(/^Bearer /, ''))) {
                    json(res, 401, { error: 'invalid_token' });
                    return;
                }
                if (path === '/v1/identity/elsewhere') {
                    res.writeHead(302, { location: `${mock.otherOrigin}/v1/identity/open` });
                    res.end();
                    return;
                }
                if (path === '/v1/identity/report.pdf') ranged(req, res, PDF);
                else json(res, 200, echo);
                return;
            }
            switch (path) {
                case '/v1/soap':
                    res.writeHead(200, { 'content-type': 'text/xml' });
                    res.end(JSON.stringify({ body, checked: req.headers['x-check-saw'] ?? null }));
                    return;
                case '/v1/items':
                    json(res, 200, [{ id: 1 }, { id: 2 }, { id: 3 }]);
                    return;
                case '/v1/items/1':
                    json(res, 200, { id: 1, name: 'one' });
                    return;
                case '/v1/text':
                    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end('hello\nworld');
                    return;
                case '/v1/files/report.pdf':
                    ranged(req, res, PDF);
                    return;
                case '/v1/files/empty.csv':
                    res.writeHead(req.headers.range ? 416 : 200, { 'content-type': 'text/csv', 'content-length': 0 });
                    res.end();
                    return;
                case '/v1/files/stream.bin':
                    res.writeHead(200, { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' });
                    res.write(STREAM.subarray(0, 2_000));
                    res.end(STREAM.subarray(2_000));
                    return;
                case '/v1/files/unsized.bin': {
                    // supports Range, but never says how large the file is
                    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '') ?? [];
                    const isRange = start !== undefined;
                    res.writeHead(isRange ? 206 : 200, {
                        'content-type': 'application/octet-stream',
                        'transfer-encoding': 'chunked',
                        ...(isRange ? { 'content-range': `bytes ${start}-${end}/*` } : {}),
                    });
                    res.end(isRange ? STREAM.subarray(Number(start), Number(end) + 1) : STREAM);
                    return;
                }
                case '/v1/files/stalled.bin': {
                    // ignores Range, as many file servers do, and stalls after the first chunk
                    const sized = url.searchParams.get('length') === 'known';
                    res.writeHead(200, {
                        'content-type': 'application/octet-stream',
                        ...(sized ? { 'content-length': STREAM.length } : { 'transfer-encoding': 'chunked' }),
                    });
                    res.write(STREAM.subarray(0, 2_000));
                    mock.stalled++;
                    res.once('close', () => mock.stalled--);
                    return;
                }
                case '/v1/redirect':
                    res.writeHead(302, { location: '/v1/items/1' });
                    res.end();
                    return;
                case '/v1/redirect-out':
                    res.writeHead(307, { location: '/v1/admin/wipe' });
                    res.end();
                    return;
                case '/v1/fail':
                    res.writeHead(500, { 'content-type': 'text/plain' });
                    res.end('boom');
                    return;
                case '/v1/throttled':
                case '/v1/files/throttled.bin':
                    res.writeHead(429, {
                        'retry-after': '30',
                        'x-ms-ratelimit-remaining-reads': '0',
                        'x-ratelimit-reset': 'x'.repeat(500),
                        'x-request-id': 'not for the agent',
                    });
                    res.end();
                    return;
                case '/v1/odd':
                    res.writeHead(999, { 'content-type': 'text/plain' });
                    res.end('odd gateway');
                    return;
                case '/v1/search':
                    json(res, 200, { query: JSON.parse(body) as unknown });
                    return;
                default:
                    json(res, 404, { error: 'not found' });
            }
        })();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    mock.server = server;
    mock.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    mock.otherOrigin = mock.origin.replace('127.0.0.1', 'localhost');
    return mock;
};

/** Signs in with the password grant, pages through `{ results, page, pages }` and signs in again on a 401. */
const SCRIPT = `
let token;
let pending;

const signIn = async ({ vars, fetch, signal }) => {
    const response = await fetch(vars.TOKEN_URL, {
        method: 'POST',
        headers: {
            authorization: 'Basic ' + btoa(vars.CLIENT_ID + ':' + vars.CLIENT_SECRET),
            'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ grant_type: 'password', username: vars.USERNAME, password: vars.PASSWORD }),
        signal,
    });
    if (!response.ok) throw new Error('sign-in failed with ' + response.status);
    const body = await response.json();
    return { value: body.access_token, renewAt: Date.now() + body.expires_in * 500 };
};

export function check(request) {
    if (new URL(request.url).searchParams.get('page') === '13') throw new Error('page 13 is not allowed');
}

export async function prepare(request, context) {
    if (!token || Date.now() > token.renewAt) {
        pending ??= signIn(context).finally(() => { pending = undefined; });
        token = await pending;
    }
    request.headers.authorization = 'Bearer ' + token.value;
}

export async function transform(response, { request }) {
    if (response.status === 401 && !request.headers['x-retry']) {
        token = undefined;
        return { next: { ...request, headers: { ...request.headers, 'x-retry': '1' } } };
    }
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const body = await response.json();
    const url = new URL(request.url);
    url.searchParams.set('page', String(body.page + 1));
    const { 'x-retry': _, ...headers } = request.headers;
    return { documents: body.results, next: body.page < body.pages ? { ...request, url: url.href, headers } : undefined };
}
`;

describe('rest source', () => {
    let mock: Mock;
    let harness: ResultHarness;
    let plain: RestAdapter;
    let scripted: RestAdapter;

    const adapterOf = async (keys: Record<string, string>, tokenRequest?: TokenRequest): Promise<RestAdapter> => {
        const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1', PERISCOPE_SOURCE_0_TYPE: 'rest' };
        for (const [key, value] of Object.entries({ NAME: 'api', BASE_URL: `${mock.origin}/v1`, ...keys })) {
            env[`PERISCOPE_SOURCE_0_${key}`] = value;
        }
        const [config] = parseSources(env, { maxQueryDurationMs: 30_000, maxResultBytes: 1024 ** 3 });
        const adapter = new RestAdapter(config as never, tokenRequest ? { tokenRequest } : {});
        await adapter.init(nullLoggers().log);
        return adapter;
    };
    /** A stand-in for the server's identity: every token request is recorded and answered with a new token. */
    const identityOf = (lifetimeMs = 3_600_000) => {
        const requests: { scope: string; fresh: boolean }[] = [];
        const tokenRequest: TokenRequest = async (scope, fresh) => {
            requests.push({ scope, fresh });
            const token = `id-${mock.identityTokens.size + 1}`;
            mock.identityTokens.add(token);
            return { token, expiresOnTimestamp: Date.now() + lifetimeMs };
        };
        return { requests, tokenRequest };
    };
    const identityKeys = (keys: Record<string, string> = {}) => ({
        AUTH: 'azure',
        AUTH_SCOPE: 'api://reports/.default',
        ALLOW: `GET /identity/**, GET ${mock.otherOrigin}/v1/identity/open`,
        ...keys,
    });
    const rowsOf = async (adapter: RestAdapter, query: string, columns: string[]) => {
        const resultId = await harness.run(adapter, query);
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        return (await harness.service.readRows(resultId, 0, 10, columns)).rows;
    };
    const scriptKeys = () => ({
        ALLOW: 'GET /secure/**',
        SCRIPT,
        VAR_TOKEN_URL: `${mock.origin}/oauth/token/`,
        VAR_CLIENT_ID: 'client',
        VAR_CLIENT_SECRET: 'client-secret',
        VAR_USERNAME: 'reader',
        VAR_PASSWORD: 'pw',
    });
    const manifestOf = async (adapter: RestAdapter, query: string) =>
        (await harness.service.snapshot(await harness.run(adapter, query))).manifest;

    before(async () => {
        mock = await startMock();
        harness = await createResultHarness();
        plain = await adapterOf({
            ALLOW: 'GET /items, GET /items/**, GET /text, GET /files/*, GET /redirect, GET /redirect-out, GET /fail, GET /odd, GET /throttled, POST /search',
        });
        scripted = await adapterOf(scriptKeys());
    });
    after(async () => {
        mock.server.closeAllConnections();
        await new Promise((resolve) => mock.server.close(resolve));
        await harness.dispose();
        assert.deepEqual(mock.writes, []);
    });

    it('turns JSON, text and binary responses into documents', async () => {
        const items = await harness.run(plain, 'GET /items\naccept: application/json');
        assert.deepEqual((await harness.service.readRows(items, 0, 10, ['id'])).rows, [[1], [2], [3]]);
        const one = await harness.run(plain, `GET ${mock.origin}/v1/items/1`);
        assert.deepEqual((await harness.service.readRows(one, 0, 10, ['id', 'name'])).rows, [[1, 'one']]);
        const text = await harness.run(plain, 'GET /text');
        assert.deepEqual((await harness.service.readRows(text, 0, 10, ['text'])).rows, [['hello\nworld']]);
        const search = await harness.run(plain, 'POST /search\ncontent-type: application/json\n\n{"q":"x"}');
        assert.deepEqual((await harness.service.readRows(search, 0, 10, ['query'])).rows, [[{ q: 'x' }]]);
        const pdf = await harness.run(plain, 'GET /files/report.pdf');
        const [row] = (await harness.service.readRows(pdf, 0, 1, ['contentType', 'size', 'file'])).rows;
        assert.deepEqual(row?.slice(0, 2), ['application/pdf', PDF.length]);
        assert.match(String(row?.[2]), /^files\//);
    });

    it('serves linked files by fetching them again, with ranges whether or not the API supports them', async () => {
        const read = async (name: string, range?: { offset: number; length: number }) => {
            const content = await plain.openFile(linkOf(`${mock.origin}/v1/files/${name}`, name), range);
            const chunks: Buffer[] = [];
            for await (const chunk of content.stream) chunks.push(chunk as Buffer);
            return { size: content.size, data: Buffer.concat(chunks), contentType: content.contentType };
        };
        const part = await read('report.pdf', { offset: 100, length: 50 });
        assert.equal(part.size, PDF.length);
        assert.deepEqual(part.data, PDF.subarray(100, 150));
        assert.deepEqual((await read('report.pdf')).data, PDF);
        const streamed = await read('stream.bin', { offset: 1_990, length: 20 });
        assert.equal(streamed.size, STREAM.length);
        assert.deepEqual(streamed.data, STREAM.subarray(1_990, 2_010));
        const empty = await read('empty.csv', { offset: 0, length: 1 });
        assert.deepEqual(empty, { size: 0, data: Buffer.alloc(0), contentType: 'text/csv' });
        await assert.rejects(plain.openFile(linkOf(`${mock.origin}/v1/admin/wipe`, 'wipe')), {
            code: 'forbidden',
        });
    });

    it('streams files without a length, with the size of the link or one counted once', async () => {
        const counting = await adapterOf({ ALLOW: 'GET /files/*' });
        const url = `${mock.origin}/v1/files/stream.bin`;
        const read = async (
            link: ReturnType<typeof linkOf> & { size?: number },
            range?: { offset: number; length: number }
        ) => {
            const before = mock.requests;
            const content = await counting.openFile(link, range);
            const chunks: Buffer[] = [];
            for await (const chunk of content.stream) chunks.push(chunk as Buffer);
            return { size: content.size, data: Buffer.concat(chunks), requests: mock.requests - before };
        };
        // the link's size: one fetch, streamed as it comes
        const sized = await read({ ...linkOf(url, 's'), size: STREAM.length });
        assert.deepEqual(sized, { size: STREAM.length, data: STREAM, requests: 1 });
        // no size anywhere: counted in a first fetch that keeps nothing, then remembered
        const counted = await read(linkOf(url, 's'), { offset: 0, length: 1 });
        assert.deepEqual(counted, { size: STREAM.length, data: STREAM.subarray(0, 1), requests: 2 });
        assert.deepEqual(await read(linkOf(url, 's')), { size: STREAM.length, data: STREAM, requests: 1 });
        // the same when the source answers a range and leaves the size open
        const unsized = linkOf(`${mock.origin}/v1/files/unsized.bin`, 'u');
        const { size, data } = await read(unsized, { offset: 0, length: 1 });
        assert.deepEqual({ size, data }, { size: STREAM.length, data: STREAM.subarray(0, 1) });
        assert.deepEqual(await read(unsized, { offset: 5, length: 10 }), {
            size: STREAM.length,
            data: STREAM.subarray(5, 15),
            requests: 1,
        });
        // content that does not match the size it was linked with fails instead of passing as complete
        for (const size of [STREAM.length - 1, STREAM.length + 1]) {
            await assert.rejects(read({ ...linkOf(url, 's'), size }), { code: 'source_error' }, String(size));
        }
    });

    it('releases a file opened only for its size, even when the source ignores ranges', async () => {
        // exports and read_result open 1 byte to learn the size and destroy the stream unread
        const short = await adapterOf({ ALLOW: 'GET /files/*', MAX_QUERY_DURATION: 'PT1S' });
        const url = `${mock.origin}/v1/files/stalled.bin`;
        const probes = [
            short.openFile(linkOf(`${url}?length=known`, 's'), { offset: 0, length: 1 }),
            short.openFile({ ...linkOf(url, 's'), size: STREAM.length }, { offset: 0, length: 1 }),
            short.openFile({ ...linkOf(url, 's'), size: STREAM.length }),
        ];
        for (const head of await Promise.all(probes)) head.stream.destroy();
        for (let i = 0; i < 20 && mock.stalled > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(mock.stalled, 0, 'every connection is closed with its stream');
        // past MAX_QUERY_DURATION a leaked body would fail with an unhandled 'error' event and end the process
        await new Promise((resolve) => setTimeout(resolve, 1_200));
    });

    it('exports linked files under their own names', async () => {
        const resultId = await harness.run(plain, 'GET /files/report.pdf');
        const { manifest } = await harness.service.snapshot(resultId);
        const [[file]] = (await harness.service.readRows(resultId, 0, 1, ['file'])).rows as [[string]];
        const reference = decodeFileReference(harness.signer, resultId, file);
        assert.ok(reference);
        const directory = join(harness.dir, 'exported');
        const exportId = await harness.exports.start({
            manifest,
            target: new DirectoryTarget(directory),
            originals: { provider: plain, references: [reference] },
            caller: testCaller,
        });
        const state = await harness.exports.get(resultId, exportId, 10_000);
        assert.equal(state.status, 'succeeded', JSON.stringify(state.error));
        assert.deepEqual(state.paths, [PDF_NAME]);
        assert.deepEqual(await readFile(join(directory, PDF_NAME)), PDF);
    });

    it('follows redirects only within the allowlist', async () => {
        const redirected = await harness.run(plain, 'GET /redirect');
        assert.deepEqual((await harness.service.readRows(redirected, 0, 1, ['id'])).rows, [[1]]);
        const blocked = await manifestOf(plain, 'GET /redirect-out');
        assert.equal(blocked.status, 'failed');
        assert.equal(blocked.error?.code, 'forbidden');
    });

    it('reports HTTP errors with the start of the body', async () => {
        const failed = await manifestOf(plain, 'GET /fail');
        assert.equal(failed.status, 'failed');
        assert.match(failed.error?.message ?? '', /HTTP 500.*boom/);
        const odd = await manifestOf(plain, 'GET /odd');
        assert.equal(odd.status, 'failed');
        assert.match(odd.error?.message ?? '', /HTTP 999.*odd gateway/);
    });

    it('tells how long a throttling API asks to wait, and no other header', async () => {
        const expected = `HTTP 429 Too Many Requests (retry-after: 30, x-ms-ratelimit-remaining-reads: 0, x-ratelimit-reset: ${'x'.repeat(100)})`;
        const throttled = await manifestOf(plain, 'GET /throttled');
        assert.equal(throttled.status, 'failed');
        assert.equal(throttled.error?.message, expected);
        const file = linkOf(`${mock.origin}/v1/files/throttled.bin`, 'throttled.bin');
        await assert.rejects(plain.openFile(file), { code: 'source_error', message: expected });
    });

    it('signs in, pages and signs in again through the script', async () => {
        const first = await manifestOf(scripted, 'GET /secure/pages');
        assert.equal(first.status, 'succeeded', JSON.stringify(first.error));
        assert.equal(first.rowCount, PAGES * 2);
        assert.equal(mock.signIns, 1);
        mock.expireTokens();
        const second = await manifestOf(scripted, 'GET /secure/pages?page=2');
        assert.equal(second.status, 'succeeded', JSON.stringify(second.error));
        assert.equal(second.rowCount, (PAGES - 1) * 2);
        assert.equal(mock.signIns, 2);
    });

    it('rejects writes, method overrides and ambiguous paths before anything is sent', async () => {
        const sent = mock.requests;
        for (const query of [
            'DELETE /items/1',
            'PUT /items/1\ncontent-type: application/json\n\n{}',
            'PATCH /items/1\n\n{}',
            'POST /items\n\n{}',
            'GET /admin/wipe',
            'GET /items/../admin/wipe',
            'GET /items/%2e%2e/admin/wipe',
            'GET /items/1%2f..%2f..%2fadmin%2fwipe',
            'GET /items//1',
            'GET /items/1\nx-http-method-override: DELETE',
            'POST /search\nx-http-method: DELETE\n\n{}',
            'GET /items/1?_method=DELETE',
            'GET /items/1\nauthorization: Bearer stolen',
            `GET ${mock.origin}/v1/admin/wipe`,
            `GET ${mock.origin.replace('127.0.0.1', 'localhost')}/v1/items/1`,
            'GET /items/1\n\nbody',
        ]) {
            await assert.rejects(plain.validate(query, undefined, {}), QueryRejectedError, query);
        }
        await assert.rejects(scripted.validate('GET /secure/pages?page=13', undefined, {}), /page 13 is not allowed/);
        await assert.rejects(plain.validate('GET /items', { a: 1 }, {}), { code: 'invalid_argument' });
        await assert.rejects(plain.validate('GET /items', undefined, { x: 1 }), { code: 'invalid_argument' });
        assert.equal(mock.requests, sent);
    });

    it('names linked files and counts their sizes as the script gives them', async () => {
        const naming = await adapterOf({
            ALLOW: 'GET /files/*',
            SCRIPT: `export function transform(response, { file }) {
                return [{ file: file('/files/report.pdf', 'claims/2026: report.pdf', 1234) }, { file: file('/files/report.pdf') }];
            }`,
        });
        const resultId = await harness.run(naming, 'GET /files/report.pdf');
        const links = (await harness.service.readRows(resultId, 0, 2, ['file'])).rows.map((row) => String(row[0]));
        assert.deepEqual(
            links.map((link) => decodeFileReference(harness.signer, resultId, link)?.name),
            ['claims_2026: report.pdf', 'report.pdf']
        );
        // the size goes into the signed link, so the file can stream without a length from the source
        assert.deepEqual(
            links.map((link) => decodeFileReference(harness.signer, resultId, link)?.size),
            [1234, undefined]
        );
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.blobCount, 2);
        assert.equal(manifest.blobBytes, 1234);
    });

    it('blocks requests the script turns into anything outside the allowlist', async () => {
        const rewriting = await adapterOf({
            ALLOW: 'GET /items/**',
            SCRIPT: `export function prepare(request) { return { ...request, method: 'DELETE' }; }`,
        });
        const rewritten = await manifestOf(rewriting, 'GET /items/1');
        assert.equal(rewritten.error?.code, 'forbidden');
        const paging = await adapterOf({
            ALLOW: 'GET /items/**',
            SCRIPT: `export function transform(response, { request }) {
                return { documents: [], next: { ...request, url: request.url.replace('/items/1', '/admin/wipe') } };
            }`,
        });
        assert.equal((await manifestOf(paging, 'GET /items/1')).error?.code, 'forbidden');
        await assert.rejects(adapterOf({ SCRIPT: 'export function prepar() {}' }), /only check, prepare, transform/);
    });

    it('stops at the request and response size limits', async () => {
        const looping = await adapterOf({
            ALLOW: 'GET /items/**',
            MAX_REQUESTS: '3',
            SCRIPT: 'export function transform(response, { request }) { return { documents: [{}], next: request }; }',
        });
        const loop = await manifestOf(looping, 'GET /items/1');
        assert.equal(loop.error?.code, 'limit_exceeded');
        const small = await adapterOf({ ALLOW: 'GET /files/*', MAX_RESPONSE_BYTES: '1000' });
        assert.equal((await manifestOf(small, 'GET /files/stream.bin')).status, 'succeeded');
        // linked files stream, so the response limit does not apply to them
        const content = await small.openFile(linkOf(`${mock.origin}/v1/files/stream.bin`, 's'));
        const chunks: Buffer[] = [];
        for await (const chunk of content.stream) chunks.push(chunk as Buffer);
        assert.deepEqual(Buffer.concat(chunks), STREAM);
    });

    it('signs requests in as the server identity, with a token the script never sees', async () => {
        const identity = identityOf();
        const adapter = await adapterOf(
            identityKeys({
                SCRIPT: `export function prepare(request) {
                    request.headers['x-saw-token'] = String('authorization' in request.headers);
                }
                export async function transform(response, { request }) {
                    return [{ ...(await response.json()), inTransform: 'authorization' in request.headers }];
                }`,
            }),
            identity.tokenRequest
        );
        const columns = ['authorization', 'sawToken', 'inTransform'];
        const [first] = await rowsOf(adapter, 'GET /identity/me', columns);
        assert.deepEqual(first, [`Bearer ${[...mock.identityTokens].at(-1)}`, 'false', false]);
        // the token is held: further requests ask for no new one
        assert.deepEqual(await rowsOf(adapter, 'GET /identity/me', columns), [first]);
        assert.deepEqual(identity.requests, [{ scope: 'api://reports/.default', fresh: false }]);
        assert.match(adapter.info().credentialNote ?? '', /api:\/\/reports\/\.default.*only to http:\/\/127\.0\.0\.1/);
    });

    it('answers a 401 with exactly one more attempt, with a new token', async () => {
        const identity = identityOf();
        const adapter = await adapterOf(identityKeys(), identity.tokenRequest);
        await rowsOf(adapter, 'GET /identity/me', ['authorization']);
        // the API no longer accepts the token Periscope holds
        mock.identityTokens.clear();
        let sent = mock.requests;
        const [row] = await rowsOf(adapter, 'GET /identity/me', ['authorization']);
        assert.equal(mock.requests - sent, 2);
        assert.deepEqual(row, [`Bearer ${[...mock.identityTokens].at(-1)}`]);
        assert.deepEqual(
            identity.requests.map((request) => request.fresh),
            [false, true]
        );
        // an API that refuses the new token as well gets no third request
        const refused = await adapterOf(identityKeys(), async () => ({
            token: 'not-accepted',
            expiresOnTimestamp: Date.now() + 3_600_000,
        }));
        sent = mock.requests;
        const manifest = await manifestOf(refused, 'GET /identity/me');
        assert.equal(manifest.status, 'failed');
        assert.match(manifest.error?.message ?? '', /HTTP 401/);
        assert.equal(mock.requests - sent, 2);
    });

    it('asks for a new token before the held one expires', async () => {
        const identity = identityOf(4 * 60_000);
        const adapter = await adapterOf(identityKeys(), identity.tokenRequest);
        const tokens = new Set<unknown>();
        for (let i = 0; i < 2; i++) tokens.add((await rowsOf(adapter, 'GET /identity/me', ['authorization']))[0]?.[0]);
        assert.equal(tokens.size, 2);
        assert.deepEqual(
            identity.requests.map((request) => request.fresh),
            [false, false]
        );
    });

    it('sends the token to no other origin, unless AUTH_ORIGINS names it', async () => {
        const identity = identityOf();
        const adapter = await adapterOf(identityKeys(), identity.tokenRequest);
        const columns = ['authorization', 'host'];
        const otherHost = new URL(mock.otherOrigin).host;
        // a redirect to another origin, and a request written for it
        assert.deepEqual(await rowsOf(adapter, 'GET /identity/elsewhere', columns), [[null, otherHost]]);
        assert.deepEqual(await rowsOf(adapter, `GET ${mock.otherOrigin}/v1/identity/open`, columns), [
            [null, otherHost],
        ]);
        const both = await adapterOf(identityKeys({ AUTH_ORIGINS: mock.otherOrigin }), identity.tokenRequest);
        const [row] = await rowsOf(both, 'GET /identity/elsewhere', columns);
        assert.match(String(row?.[0]), /^Bearer id-/);
        assert.equal(row?.[1], otherHost);
    });

    it('reads linked files with the token, and refuses an authorization header of the script', async () => {
        const identity = identityOf();
        const adapter = await adapterOf(identityKeys(), identity.tokenRequest);
        const [row] = await rowsOf(adapter, 'GET /identity/report.pdf', ['contentType', 'size']);
        assert.deepEqual(row, ['application/pdf', PDF.length]);
        const content = await adapter.openFile(linkOf(`${mock.origin}/v1/identity/report.pdf`, 'report.pdf'), {
            offset: 10,
            length: 20,
        });
        const chunks: Buffer[] = [];
        for await (const chunk of content.stream) chunks.push(chunk as Buffer);
        assert.deepEqual(Buffer.concat(chunks), PDF.subarray(10, 30));
        const own = await adapterOf(
            identityKeys({
                SCRIPT: `export function prepare(request) { request.headers.authorization = 'Bearer own'; }`,
            }),
            identity.tokenRequest
        );
        const sent = mock.requests;
        const manifest = await manifestOf(own, 'GET /identity/me');
        assert.match(manifest.error?.message ?? '', /already carries an authorization header/);
        assert.equal(mock.requests, sent);
    });

    it('shows check the body as the agent wrote it, before prepare changes anything', async () => {
        // a SOAP API: every operation is a POST on one path, and check tells reads from writes by the body
        const soap = await adapterOf({
            ALLOW: 'POST /soap',
            ALLOW_HEADERS: 'soapaction',
            SCRIPT: `
                const READS = new Set(['GetPolicy', 'FindClaims']);
                const ENVELOPE = /^\\s*(?:<\\?xml[^>]*\\?>\\s*)?<([\\w.-]+):Envelope\\b[^>]*>\\s*<\\1:Body>\\s*<(?:[\\w.-]+:)?([\\w.-]+)[\\s/>]/;
                let seen;
                export function check(request) {
                    seen = request.body;
                    const operation = ENVELOPE.exec(request.body ?? '')?.[2];
                    if (!READS.has(operation)) throw new Error('SOAP operation ' + (operation ?? '(not recognised)') + ' is not allowed');
                    const action = request.headers.soapaction;
                    if (action !== undefined && !action.endsWith('/' + operation + '"')) throw new Error('SOAPAction names another operation');
                }
                export function prepare(request) {
                    request.headers['x-check-saw'] = btoa(seen);
                    request.body = request.body.replace('<soap:Body>', '<soap:Body><!-- prepared -->');
                }
                export async function transform(response) { return [JSON.parse(await response.text())]; }`,
        });
        const envelope = (operation: string) =>
            `<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">\n  <soap:Body>\n    <p:${operation} xmlns:p="urn:policies"><p:id>4711</p:id></p:${operation}>\n  </soap:Body>\n</soap:Envelope>\n`;
        const request = (operation: string, action = operation) =>
            `POST /soap\ncontent-type: text/xml\nsoapaction: "urn:policies/${action}"\n\n${envelope(operation)}`;
        const [row] = await rowsOf(soap, request('GetPolicy'), ['body', 'checked']);
        assert.equal(Buffer.from(String(row?.[1]), 'base64').toString(), envelope('GetPolicy'));
        assert.equal(row?.[0], envelope('GetPolicy').replace('<soap:Body>', '<soap:Body><!-- prepared -->'));
        const sent = mock.requests;
        for (const query of [
            request('DeletePolicy'),
            request('GetPolicy', 'DeletePolicy'),
            // a writing operation behind a comment, a header block or a second envelope is not recognised as a read
            request('GetPolicy').replace('<soap:Body>', '<soap:Body><!-- --><p:DeletePolicy xmlns:p="urn:policies"/>'),
            request('GetPolicy')
                .replace('<soap:Body>', '<soap:Header><p:GetPolicy xmlns:p="urn:policies"/></soap:Header><soap:Body>')
                .replace(
                    '<p:GetPolicy xmlns:p="urn:policies"><p:id>4711</p:id></p:GetPolicy>',
                    '<p:DeletePolicy xmlns:p="urn:policies"/>'
                ),
        ]) {
            await assert.rejects(soap.validate(query, undefined, {}), QueryRejectedError, query);
        }
        assert.equal(mock.requests, sent);
    });
});
