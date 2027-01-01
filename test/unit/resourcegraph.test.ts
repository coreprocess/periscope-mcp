import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { buildSourceConfig, type ResourceGraphSourceConfig } from '../../src/config/sources.ts';
import { PeriscopeError, WireGuardError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { ResourceGraphAdapter, throttleWaitMs } from '../../src/sources/resourcegraph/adapter.ts';
import { createResultHarness, noLimit, type ResultHarness, testCaller } from '../helpers/results.ts';

interface GraphRequest {
    url: string;
    query: string;
    subscriptions?: string[];
    options: { resultFormat: string; $top: number; $skipToken?: string };
}

const RESOURCES = 2500;

/** Answers with status 200 that are no page of rows, by a word in the query that gets one as its second page. */
const BROKEN_PAGES: Record<string, string> = {
    cutoff: '{"data": [{"id": "/r/1000"}], "$skipTok',
    empty: '',
    nodata: '{"totalRecords": 2500}',
    tabular: '{"data": {"columns": [], "rows": []}}',
};

/** One answer a test sets for a query: a status and a body, which is sent as it is when it is a text. */
interface Answer {
    status?: number;
    body: unknown;
}

/** The answers to a query whose result has these pages of rows. */
const pagesOf = (...pages: Record<string, unknown>[][]): Answer[] =>
    pages.map((data, index) => ({
        body: {
            data,
            resultTruncated: 'false',
            ...(index + 1 < pages.length ? { $skipToken: String(index + 1) } : {}),
        },
    }));

interface Mock {
    server: Server;
    url: string;
    requests: GraphRequest[];
    closed: () => number;
    /** What a test lets a query of exactly this text be answered with, page by page. */
    answers: Map<string, Answer[]>;
}

/**
 * Mock of the Resource Graph query API: `resources` has 2500 rows, served in pages of `$top` with a skip token.
 * `throttle` answers the first request with 429, `take 1500` is truncated without a skip token, `wherex` is a
 * parser failure, a word of `BROKEN_PAGES` breaks the second page, and `unanswered` gets no answer; `closed` counts the requests of that kind that were given up.
 * A query in `answers` gets the answers set for it, the skip token being the number of the page.
 */
const startMock = (): Promise<Mock> =>
    new Promise((resolve) => {
        const requests: GraphRequest[] = [];
        const answers = new Map<string, Answer[]>();
        let throttled = false;
        let closed = 0;
        const server = createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', () => {
                const request = { url: req.url ?? '', ...(JSON.parse(body) as Omit<GraphRequest, 'url'>) };
                requests.push(request);
                assert.equal(req.headers.authorization, 'Bearer test-token');
                assert.equal(req.method, 'POST');
                res.setHeader('content-type', 'application/json');
                const reply = (status: number, value: unknown) => {
                    res.statusCode = status;
                    res.end(JSON.stringify(value));
                };
                if (request.query.startsWith('unanswered')) {
                    res.on('close', () => void closed++);
                    return;
                }
                const answer = answers.get(request.query)?.[Number(request.options.$skipToken ?? 0)];
                if (answer) {
                    res.statusCode = answer.status ?? 200;
                    res.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
                    return;
                }
                if (request.query.includes('throttle') && !throttled) {
                    throttled = true;
                    res.setHeader('x-ms-user-quota-resets-after', '00:00:00');
                    reply(429, { error: { code: 'RateLimiting', message: 'Please provide below info' } });
                    return;
                }
                if (request.query.includes('wherex')) {
                    reply(400, {
                        error: {
                            code: 'BadRequest',
                            message: 'Please provide below info when asking for support',
                            details: [
                                { code: 'InvalidQuery', message: 'Query is invalid.' },
                                {
                                    code: 'ParserFailure',
                                    message: 'ParserFailure',
                                    line: 1,
                                    characterPositionInLine: 12,
                                    token: 'wherex',
                                },
                            ],
                        },
                    });
                    return;
                }
                const broken = Object.entries(BROKEN_PAGES).find(([name]) => request.query.includes(name))?.[1];
                if (broken !== undefined && (request.options.$skipToken || request.query.includes('summarize'))) {
                    res.end(broken);
                    return;
                }
                if (request.query.includes('summarize rows = count() by type')) {
                    reply(200, {
                        data: [
                            { type: 'microsoft.security/assessments', rows: 12 },
                            { type: 'microsoft.security/locations/alerts', rows: 3 },
                        ],
                        resultTruncated: 'false',
                    });
                    return;
                }
                if (request.query.includes('take 1500')) {
                    reply(200, {
                        data: Array.from({ length: 1000 }, (_, i) => ({ id: `/r/${i}` })),
                        resultTruncated: 'true',
                    });
                    return;
                }
                const start = Number(request.options.$skipToken ?? 0);
                const end = Math.min(start + request.options.$top, RESOURCES);
                reply(200, {
                    data: Array.from({ length: end - start }, (_, i) => ({
                        id: `/r/${start + i}`,
                        properties: { n: start + i },
                    })),
                    resultTruncated: 'false',
                    ...(end < RESOURCES ? { $skipToken: String(end) } : {}),
                });
            });
        });
        server.listen(0, '127.0.0.1', () =>
            resolve({
                server,
                url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                requests,
                closed: () => closed,
                answers,
            })
        );
    });

const configFor = (endpoint: string, subscriptions: string[] = []): ResourceGraphSourceConfig => ({
    index: 0,
    type: 'resourcegraph',
    name: 'azure',
    description: undefined,
    roles: [],
    labels: [],
    maxQueryDurationMs: 60_000,
    maxResultBytes: 1024 ** 3,
    subscriptions,
    managementGroups: [],
    endpoint,
    secretsQuery: undefined,
});

describe('resource graph source', () => {
    let mock: Mock;
    let adapter: ResourceGraphAdapter;
    let harness: ResultHarness;

    before(async () => {
        mock = await startMock();
        adapter = new ResourceGraphAdapter(configFor(mock.url, ['00000000-0000-0000-0000-000000000001']), {
            tokenProvider: async () => 'test-token',
        });
        await adapter.init(nullLoggers().log);
        harness = await createResultHarness();
    });

    after(async () => {
        mock.server.close();
        await harness.dispose();
    });

    it('reads every page and sends only queries to the query endpoint, in the configured scope', async () => {
        const resultId = await harness.run(adapter, 'resources | project id, properties');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.equal(manifest.rowCount, RESOURCES);
        const window = await harness.service.readRows(resultId, 2499, 1, undefined);
        assert.deepEqual(window.rows[0], ['/r/2499', { n: 2499 }]);
        const pages = mock.requests.filter((r) => r.query === 'resources | project id, properties');
        assert.deepEqual(
            pages.map((r) => r.options.$skipToken),
            [undefined, '1000', '2000']
        );
        for (const request of pages) {
            assert.equal(request.url, '/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01');
            assert.deepEqual(request.subscriptions, ['00000000-0000-0000-0000-000000000001']);
            assert.equal(request.options.resultFormat, 'objectArray');
        }
    });

    it('waits and retries when throttled', async () => {
        const resultId = await harness.run(adapter, 'resources | where name == "throttle"');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.equal(mock.requests.filter((r) => r.query.includes('throttle')).length, 4);
    });

    it('fails a result that Resource Graph cut off', async () => {
        const resultId = await harness.run(adapter, 'resources | take 1500');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'failed');
        assert.equal(manifest.error?.code, 'too_large');
    });

    it('fails when a page cannot be read, instead of taking it for the last one', async () => {
        for (const word of Object.keys(BROKEN_PAGES)) {
            const resultId = await harness.run(adapter, `resources | where name == "${word}"`);
            const { manifest } = await harness.service.snapshot(resultId);
            assert.equal(manifest.status, 'failed', word);
            assert.equal(manifest.error?.code, 'source_error', word);
        }
        await assert.rejects(adapter.describe('cutoff', undefined, noLimit), { code: 'source_error' });
    });

    it('reports where a query is invalid', async () => {
        const resultId = await harness.run(adapter, 'resources | wherex x');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'failed');
        assert.match(manifest.error?.message ?? '', /Query is invalid\.; ParserFailure at 1:12 near 'wherex'/);
    });

    it('rejects options', async () => {
        await assert.rejects(adapter.validate('resources', null, { timespan: 'P1D' }), PeriscopeError);
    });

    it('lists tables, and the types in a table', async () => {
        const tables = (await adapter.describe(undefined, 'security*', noLimit)) as { tables: { table: string }[] };
        assert.deepEqual(
            tables.tables.map((t) => t.table),
            ['securityresources']
        );
        const types = (await adapter.describe('securityresources', '*alerts', noLimit)) as { types: unknown[] };
        assert.deepEqual(types.types, [{ type: 'microsoft.security/locations/alerts', rows: 3 }]);
        await assert.rejects(adapter.describe('resources | take 1', undefined, noLimit), PeriscopeError);
    });

    it('gives up its request when nobody waits for the description any more', async () => {
        const controller = new AbortController();
        const describing = adapter.describe('unanswered', undefined, controller.signal);
        while (!mock.requests.some((r) => r.query.startsWith('unanswered'))) await sleep(5);
        controller.abort(new Error('time is up'));
        await assert.rejects(describing, /time is up/);
        for (let i = 0; i < 200 && mock.closed() === 0; i++) await sleep(5);
        assert.equal(mock.closed(), 1);
    });

    it('follows no redirect: its token does not go where an answer points to', async () => {
        let redirected = 0;
        const redirecting = createServer((req, res) => {
            redirected++;
            // 307 keeps the method and the body, and a client that follows it would carry its token along
            res.writeHead(307, { location: `${mock.url}${req.url}` }).end('{}');
        });
        await new Promise<void>((resolve) => redirecting.listen(0, '127.0.0.1', resolve));
        const { port } = redirecting.address() as AddressInfo;
        const count = mock.requests.length;
        const pointed = new ResourceGraphAdapter(configFor(`http://127.0.0.1:${port}`), {
            tokenProvider: async () => 'test-token',
        });
        await pointed.init(nullLoggers().log);
        try {
            await assert.rejects(pointed.describe('resources', undefined, noLimit));
            const resultId = await harness.run(pointed, 'resources | project id');
            assert.equal((await harness.service.snapshot(resultId)).manifest.status, 'failed');
            assert.ok(redirected >= 2);
            assert.equal(mock.requests.length, count);
        } finally {
            await pointed.close();
            redirecting.close();
            redirecting.closeAllConnections();
        }
    });

    it('blocks an endpoint with a path before anything is sent', async () => {
        const count = mock.requests.length;
        const guarded = new ResourceGraphAdapter(configFor(`${mock.url}/other`), {
            tokenProvider: async () => 'test-token',
        });
        await guarded.init(nullLoggers().log);
        await assert.rejects(guarded.describe('resources', undefined, noLimit), WireGuardError);
        assert.equal(mock.requests.length, count);
    });

    it('reads the wait of a throttled request from the quota reset or Retry-After', () => {
        assert.equal(throttleWaitMs(new Headers({ 'x-ms-user-quota-resets-after': '00:00:03' })), 3000);
        assert.equal(throttleWaitMs(new Headers({ 'retry-after': '2' })), 2000);
        assert.equal(throttleWaitMs(new Headers()), 5000);
    });

    it('takes at most one scope and only the origin of the endpoint', () => {
        const defaults = { maxQueryDurationMs: 60_000, maxResultBytes: 1024 };
        const config = buildSourceConfig(
            0,
            { NAME: 'azure', TYPE: 'resourcegraph', ENDPOINT: 'https://management.example.com/x/' },
            defaults
        );
        assert.equal(config.type === 'resourcegraph' && config.endpoint, 'https://management.example.com');
        assert.throws(
            () =>
                buildSourceConfig(
                    0,
                    { NAME: 'azure', TYPE: 'resourcegraph', SUBSCRIPTIONS: ['a'], MANAGEMENT_GROUPS: ['b'] },
                    defaults
                ),
            /at most one of SUBSCRIPTIONS or MANAGEMENT_GROUPS/
        );
    });
});

describe('resource graph source: secrets', () => {
    const SECRETS_QUERY = 'resources | mv-expand rule = properties.rules | project secret = rule.headerValue';
    const SECRET = 'origin-check-value-1';
    const ROWS_QUERY = 'resources | project id, properties';

    let mock: Mock;
    let harness: ResultHarness;
    /** Every line of the operational log and of the audit log. */
    const logged: string[] = [];
    const logTo = { write: (line: string) => void logged.push(line) };
    const loggers = {
        log: pino({ level: 'debug' }, logTo),
        audit: pino({ level: 'info', messageKey: 'event' }, logTo),
    };
    const adapters: ResourceGraphAdapter[] = [];

    const adapterWith = async (
        secretsQuery: string | undefined,
        maxQueryDurationMs = 60_000
    ): Promise<ResourceGraphAdapter> => {
        const adapter = new ResourceGraphAdapter(
            { ...configFor(mock.url), secretsQuery, maxQueryDurationMs },
            { tokenProvider: async () => 'test-token' }
        );
        await adapter.init(loggers.log);
        adapters.push(adapter);
        return adapter;
    };

    const secretsAre = (...values: string[]): void => {
        mock.answers.set(SECRETS_QUERY, pagesOf(values.map((secret) => ({ secret }))));
    };

    /** The rows of a query as they leave the adapter. */
    const rowsOf = async (adapter: ResourceGraphAdapter, query: string, withinMs = 15_000): Promise<unknown[]> => {
        const stream = await adapter.execute(await adapter.validate(query, null, {}), {
            signal: noLimit,
            deadline: Date.now() + withinMs,
            log: loggers.log,
            addCost: () => undefined,
            fileReference: () => '',
        });
        const rows: unknown[] = [];
        for await (const batch of stream.batches) rows.push(...batch);
        return rows;
    };

    const queriesSince = (count: number): string[] => mock.requests.slice(count).map((request) => request.query);

    before(async () => {
        mock = await startMock();
        harness = await createResultHarness({ loggers });
    });

    after(async () => {
        await Promise.all(adapters.map((adapter) => adapter.close()));
        mock.server.close();
        mock.server.closeAllConnections();
        await harness.dispose();
    });

    it('takes a secret out of a result wherever a query puts it, and leaves the rest alone', async () => {
        secretsAre(SECRET);
        mock.answers.set(
            'rearranged',
            pagesOf([
                {
                    id: '/r/1',
                    renamed: SECRET,
                    inText: `X-Origin-Secret: ${SECRET}; path=/`,
                    twice: `${SECRET}${SECRET}`,
                    otherCase: `${SECRET.toUpperCase()} Origin-Check-Value-1`,
                    nested: { rules: [{ values: ['accept', SECRET, [SECRET]] }], deep: { deeper: { value: SECRET } } },
                    keys: { [SECRET]: 1, [`header-${SECRET.toUpperCase()}`]: { [SECRET]: 'kept' } },
                    untouched: { count: 12345678, flag: true, none: null, text: 'origin-check', list: [1, 'two'] },
                },
            ])
        );
        const count = mock.requests.length;
        assert.deepEqual(await rowsOf(await adapterWith(SECRETS_QUERY), 'rearranged'), [
            {
                id: '/r/1',
                renamed: '[redacted]',
                inText: 'X-Origin-Secret: [redacted]; path=/',
                twice: '[redacted][redacted]',
                otherCase: '[redacted] [redacted]',
                nested: {
                    rules: [{ values: ['accept', '[redacted]', ['[redacted]']] }],
                    deep: { deeper: { value: '[redacted]' } },
                },
                keys: { '[redacted]': 1, 'header-[redacted]': { '[redacted]': 'kept' } },
                untouched: { count: 12345678, flag: true, none: null, text: 'origin-check', list: [1, 'two'] },
            },
        ]);
        // the secrets first, in the scope and at the endpoint of every query
        assert.deepEqual(queriesSince(count), [SECRETS_QUERY, 'rearranged']);
        assert.equal(mock.requests[count]?.url, '/providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01');
    });

    it('takes the longer of two secrets where one is part of the other', async () => {
        const longer = `${SECRET}-and-more`;
        mock.answers.set('contained', pagesOf([{ longer, shorter: SECRET, both: `${SECRET} ${longer}` }]));
        for (const secrets of [
            [SECRET, longer],
            [longer, SECRET],
        ]) {
            secretsAre(...secrets);
            assert.deepEqual(await rowsOf(await adapterWith(SECRETS_QUERY), 'contained'), [
                { longer: '[redacted]', shorter: '[redacted]', both: '[redacted] [redacted]' },
            ]);
        }
    });

    it('takes every text of the secrets query for a secret: in any column, nested and on every page', async () => {
        mock.answers.set(
            'paged secrets',
            pagesOf(
                [
                    {
                        first: 'first-secret-value',
                        more: { list: ['second-secret-value', { deep: 'third-secret-value' }] },
                    },
                ],
                [{ headerValue: 'fourth-secret-value', count: 12345678901, flag: true, none: null }],
                [{ withSigns: 'a+b(c)[d]{e}|f\\g.h*i?j^k$l/m' }]
            )
        );
        mock.answers.set(
            'everything',
            pagesOf([
                {
                    found: ['first-secret-value', 'second-secret-value', 'third-secret-value', 'fourth-secret-value'],
                    signs: 'x a+b(c)[d]{e}|f\\g.h*i?j^k$l/m x',
                    // what is no text in the result of the secrets query is no secret, and neither are its columns
                    kept: ['12345678901', 12345678901, 'headerValue', 'aab(c)[d]{e}|f\\g.h*i?j^k$l/m'],
                },
            ])
        );
        const count = mock.requests.length;
        assert.deepEqual(await rowsOf(await adapterWith('paged secrets'), 'everything'), [
            {
                found: ['[redacted]', '[redacted]', '[redacted]', '[redacted]'],
                signs: 'x [redacted] x',
                kept: ['12345678901', 12345678901, 'headerValue', 'aab(c)[d]{e}|f\\g.h*i?j^k$l/m'],
            },
        ]);
        assert.deepEqual(
            mock.requests.slice(count).map((request) => [request.query, request.options.$skipToken]),
            [
                ['paged secrets', undefined],
                ['paged secrets', '1'],
                ['paged secrets', '2'],
                ['everything', undefined],
            ]
        );
    });

    it('takes out secrets of 32,000 characters, in text of every kind', async () => {
        const wide = '€';
        for (const secret of ['Origin-Check.', 'Überprüfung-€.', '😀-Origin.'].map((part) =>
            part.repeat(32_000).slice(0, 32_000)
        )) {
            mock.answers.set('longest secret', pagesOf([{ secret }]));
            mock.answers.set(
                'longest',
                pagesOf([{ plain: `a ${secret} b`, wide: `${wide} ${secret.toUpperCase()} ${wide}`, [secret]: true }])
            );
            assert.deepEqual(await rowsOf(await adapterWith('longest secret'), 'longest'), [
                { plain: 'a [redacted] b', wide: `${wide} [redacted] ${wide}`, '[redacted]': true },
            ]);
        }
    });

    it('ignores values that are too short to be secrets, and logs how many', async () => {
        secretsAre('abc-123', '', '1234567', '12345678');
        mock.answers.set('short', pagesOf([{ a: 'abc-123', b: '1234567', c: 'x12345678x' }]));
        const lines = logged.length;
        assert.deepEqual(await rowsOf(await adapterWith(SECRETS_QUERY), 'short'), [
            { a: 'abc-123', b: '1234567', c: 'x[redacted]x' },
        ]);
        const written = logged.slice(lines);
        assert.equal(written.length, 1);
        // an empty text is no value and is not counted
        assert.equal(JSON.parse(written[0] ?? '').ignored, 2);
        assert.doesNotMatch(written.join(), /abc-123|1234567/);
    });

    it('reads the secrets anew for every query: the next one knows a changed secret', async () => {
        const adapter = await adapterWith(SECRETS_QUERY);
        const changed = 'origin-check-value-2';
        mock.answers.set('both', pagesOf([{ before: SECRET, after: changed }]));
        const count = mock.requests.length;
        secretsAre(SECRET);
        assert.deepEqual(await rowsOf(adapter, 'both'), [{ before: '[redacted]', after: changed }]);
        secretsAre(changed);
        assert.deepEqual(await rowsOf(adapter, 'both'), [{ before: SECRET, after: '[redacted]' }]);
        assert.deepEqual(queriesSince(count), [SECRETS_QUERY, 'both', SECRETS_QUERY, 'both']);
    });

    it('asks for nothing more without the setting, and tells of secrets only with it', async () => {
        const plain = await adapterWith(undefined);
        const count = mock.requests.length;
        assert.equal((await rowsOf(plain, ROWS_QUERY)).length, RESOURCES);
        assert.deepEqual(queriesSince(count), [ROWS_QUERY, ROWS_QUERY, ROWS_QUERY]);
        assert.deepEqual(
            plain.info().dialectHints.filter((hint) => /secret|redacted/.test(hint)),
            []
        );
        const info = (await adapterWith(SECRETS_QUERY)).info();
        assert.equal(info.dialectHints.filter((hint) => hint.includes('[redacted]')).length, 1);
        assert.equal(info.dialectHints.length, plain.info().dialectHints.length + 1);
        // where the secrets are is nothing an agent has to know
        assert.doesNotMatch(JSON.stringify(info), /mv-expand/);
    });

    it('describes without reading the secrets', async () => {
        const count = mock.requests.length;
        await (await adapterWith(SECRETS_QUERY)).describe('securityresources', undefined, noLimit);
        assert.deepEqual(queriesSince(count), [
            'securityresources | summarize rows = count() by type | order by rows desc',
        ]);
    });

    it('fails a query whose secrets it could not read, and does not send it', async () => {
        const [firstOfTwo] = pagesOf([{ secret: SECRET }], []);
        assert.ok(firstOfTwo);
        const failures: Record<string, Answer[]> = {
            'secrets: refused': [
                { status: 403, body: { error: { code: 'AuthorizationFailed', message: `No access near ${SECRET}` } } },
            ],
            'secrets: invalid': [
                {
                    status: 400,
                    body: {
                        error: { code: 'BadRequest', details: [{ code: 'InvalidQuery', message: `Bad: ${SECRET}` }] },
                    },
                },
            ],
            'secrets: error in the answer': [{ body: { error: { code: 'Failed', message: SECRET }, data: [] } }],
            'secrets: no json': [{ body: `{"data": [{"secret": "${SECRET}"}], "$skipTok` }],
            'secrets: no rows': [{ body: { totalRecords: 1 } }],
            'secrets: second page unreadable': [firstOfTwo, { body: '' }],
            'secrets: second page fails': [firstOfTwo, { status: 500, body: '' }],
            'secrets: cut off': [{ body: { data: [{ secret: SECRET }], resultTruncated: 'true' } }],
            // more than the pattern of a query takes: 1,000 secrets of 40 characters on two pages, and one of 32,001
            'secrets: too many': pagesOf(
                ...[0, 500].map((first) =>
                    Array.from({ length: 500 }, (_, i) => ({ secret: `${SECRET}-${first + i}`.padEnd(40, '.') }))
                )
            ),
            'secrets: too long': pagesOf([{ secret: SECRET.padEnd(32_001, '.') }]),
        };
        mock.answers.set('with a secret', pagesOf([{ value: SECRET }]));
        for (const [secretsQuery, answers] of Object.entries(failures)) {
            mock.answers.set(secretsQuery, answers);
            const count = mock.requests.length;
            const lines = logged.length;
            const resultId = await harness.run(await adapterWith(secretsQuery), 'with a secret');
            const { manifest } = await harness.service.snapshot(resultId);
            assert.equal(manifest.status, 'failed', secretsQuery);
            assert.equal(manifest.error?.code, 'source_error', secretsQuery);
            assert.equal(
                manifest.error?.message,
                "The secrets of source 'azure' could not be read, so the query was not run; try again later",
                secretsQuery
            );
            assert.equal(manifest.rowCount, 0, secretsQuery);
            assert.deepEqual(manifest.files, [], secretsQuery);
            assert.ok(!queriesSince(count).includes('with a secret'), secretsQuery);
            const written = logged.slice(lines).join();
            assert.match(written, /secrets query failed/, secretsQuery);
            assert.ok(!written.includes(SECRET), secretsQuery);
        }
    });

    it('fails a query whose secrets it could not reach', async () => {
        const unreachable = new ResourceGraphAdapter(
            { ...configFor('http://127.0.0.1:1'), secretsQuery: SECRETS_QUERY },
            { tokenProvider: async () => 'test-token' }
        );
        await unreachable.init(loggers.log);
        adapters.push(unreachable);
        const { manifest } = await harness.service.snapshot(await harness.run(unreachable, ROWS_QUERY));
        assert.equal(manifest.status, 'failed');
        assert.equal(manifest.error?.code, 'source_error');
        assert.match(manifest.error?.message ?? '', /^The secrets of source 'azure' could not be read/);
    });

    it('takes a secret out of what Resource Graph says about a query that failed', async () => {
        secretsAre(SECRET);
        mock.answers.set('quoting', [
            {
                status: 400,
                body: {
                    error: {
                        code: 'BadRequest',
                        details: [{ code: 'InvalidQuery', message: `Value '${SECRET.toUpperCase()}' is invalid.` }],
                    },
                },
            },
        ]);
        const lines = logged.length;
        const { manifest } = await harness.service.snapshot(
            await harness.run(await adapterWith(SECRETS_QUERY), 'quoting')
        );
        assert.equal(manifest.status, 'failed');
        assert.equal(manifest.error?.code, 'source_error');
        assert.equal(manifest.error?.message, "Value '[redacted]' is invalid.");
        assert.doesNotMatch(logged.slice(lines).join(), new RegExp(SECRET, 'i'));
    });

    it('writes no secret into a log line or a result', async () => {
        secretsAre(SECRET);
        mock.answers.set('stored', pagesOf([{ id: '/r/1', value: `Bearer ${SECRET}` }]));
        const lines = logged.length;
        const resultId = await harness.run(await adapterWith(SECRETS_QUERY), 'stored');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.deepEqual((await harness.service.readRows(resultId, 0, 1, undefined)).rows, [
            ['/r/1', 'Bearer [redacted]'],
        ]);
        const written = logged.slice(lines).join();
        assert.match(written, /query\.end/);
        assert.ok(!written.includes(SECRET));
        assert.ok(!JSON.stringify(manifest).includes(SECRET));
    });

    it('gives up reading the secrets when the query is cancelled, and ends as cancelled', async () => {
        const adapter = await adapterWith('unanswered secrets');
        const count = mock.requests.length;
        const closed = mock.closed();
        const lines = logged.length;
        const resultId = await harness.service.start(adapter, await adapter.validate(ROWS_QUERY, null, {}), testCaller);
        while (mock.requests.length === count) await sleep(5);
        await harness.service.cancel(resultId);
        const { manifest } = await harness.service.snapshot(resultId, 10_000);
        assert.equal(manifest.status, 'cancelled');
        for (let i = 0; i < 200 && mock.closed() === closed; i++) await sleep(5);
        assert.equal(mock.closed(), closed + 1);
        assert.deepEqual(queriesSince(count), ['unanswered secrets']);
        await sleep(20);
        assert.doesNotMatch(logged.slice(lines).join(), /secrets query failed/);
    });

    it('ends like any query that runs out of time while it reads the secrets', async () => {
        const count = mock.requests.length;
        const lines = logged.length;
        const adapter = await adapterWith('unanswered secrets');
        // the limit of the request itself, as a query has it whose job has not ended it yet
        await assert.rejects(rowsOf(adapter, ROWS_QUERY, 200), { name: 'TimeoutError' });
        const resultId = await harness.run(await adapterWith('unanswered secrets', 300), ROWS_QUERY);
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'failed');
        assert.doesNotMatch(manifest.error?.message ?? '', /secrets/);
        assert.deepEqual(queriesSince(count), ['unanswered secrets', 'unanswered secrets']);
        await sleep(20);
        assert.doesNotMatch(logged.slice(lines).join(), /secrets query failed/);
    });
});
