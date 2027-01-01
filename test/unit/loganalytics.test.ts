import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { LogAnalyticsSourceConfig } from '../../src/config/sources.ts';
import { QueryRejectedError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import {
    errorTextOf,
    isSplittable,
    LogAnalyticsAdapter,
    resolveTimespan,
} from '../../src/sources/loganalytics/adapter.ts';
import { waysOutWithoutSuchACall } from '../helpers/kql-attacks.ts';
import { createResultHarness, noLimit, type ResultHarness } from '../helpers/results.ts';

/** What the query API answers for a result over one of its limits, as it was measured: the reason is three levels down. */
const tooLarge = (limit: string) => ({
    code: 'PartialError',
    message: 'There were some errors when processing your query.',
    details: [
        {
            code: 'EngineError',
            message: 'Something went wrong processing your query on the server.',
            innererror: {
                code: '-2133196797',
                message: `The results of this query exceed the set limit of ${limit}, so not all records were returned (E_QUERY_RESULT_SET_TOO_LARGE, 0x80DA0003). See https://aka.ms/kustoquerylimits for more information and possible solutions.`,
                severity: 2,
                severityName: 'Error',
            },
        },
    ],
});

/** What it answers for a query that names a column the table does not have, as it was measured. */
const WRONG_QUERY = {
    message: 'The request had some invalid properties',
    code: 'BadArgumentError',
    correlationId: '00000000-0000-0000-0000-000000000000',
    innererror: {
        code: 'SemanticError',
        message: 'A semantic error occurred.',
        innererror: {
            code: 'SEM0100',
            message: "'where' operator: Failed to resolve column or scalar expression named 'NoSuchColumn'",
        },
    },
};

/** Mock of the Log Analytics query API: one row per minute; windows over 6h are "too large". */
const startMock = (): Promise<{ server: Server; url: string; requests: { query: string; timespan: string }[] }> =>
    new Promise((resolve) => {
        const requests: { query: string; timespan: string }[] = [];
        const server = createServer((req, res) => {
            let body = '';
            req.on('data', (chunk) => (body += chunk));
            req.on('end', () => {
                const { query, timespan } = JSON.parse(body) as { query: string; timespan: string };
                requests.push({ query, timespan });
                assert.equal(req.headers.authorization, 'Bearer test-token');
                assert.equal(req.method, 'POST');
                assert.match(req.url ?? '', /^\/v1\/workspaces\/ws1\/query$/);
                const [a, b] = timespan.split('/') as [string, string];
                const start = Date.parse(a);
                const end = Date.parse(b);
                res.setHeader('content-type', 'application/json');
                if (query.includes('getschema')) {
                    res.end(
                        JSON.stringify({
                            tables: [
                                {
                                    name: 'PrimaryResult',
                                    columns: [
                                        { name: 'ColumnName', type: 'string' },
                                        { name: 'ColumnType', type: 'string' },
                                    ],
                                    rows: [
                                        ['TimeGenerated', 'datetime'],
                                        ['Message', 'string'],
                                    ],
                                },
                            ],
                        })
                    );
                    return;
                }
                if (query.includes('NoSuchColumn')) {
                    res.statusCode = 400;
                    res.end(JSON.stringify({ error: WRONG_QUERY }));
                    return;
                }
                if (end - start > 6 * 3_600_000) {
                    // the service answers with a part of the rows and says beside them that they are not all
                    res.end(
                        JSON.stringify({
                            tables: [{ name: 'PrimaryResult', columns: [], rows: [] }],
                            error: tooLarge('64000000 bytes'),
                        })
                    );
                    return;
                }
                const rows: unknown[][] = [];
                for (let t = Math.ceil(start / 60_000) * 60_000; t < end; t += 60_000) {
                    rows.push([new Date(t).toISOString().replace('Z', '1234Z'), `m${t}`, 7, '{"a":1}', true, '12.5']);
                }
                res.end(
                    JSON.stringify({
                        tables: [
                            {
                                name: 'PrimaryResult',
                                columns: [
                                    { name: 'TimeGenerated', type: 'datetime' },
                                    { name: 'Message', type: 'string' },
                                    { name: 'Count', type: 'long' },
                                    { name: 'Props', type: 'dynamic' },
                                    { name: 'Ok', type: 'bool' },
                                    { name: 'Amount', type: 'decimal' },
                                ],
                                rows,
                            },
                        ],
                    })
                );
            });
        });
        server.listen(0, '127.0.0.1', () =>
            resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests })
        );
    });

describe('log analytics source', () => {
    let mock: Awaited<ReturnType<typeof startMock>>;
    let adapter: LogAnalyticsAdapter;
    let harness: ResultHarness;

    before(async () => {
        mock = await startMock();
        const config: LogAnalyticsSourceConfig = {
            index: 0,
            type: 'loganalytics',
            name: 'logs',
            description: undefined,
            roles: [],
            labels: [],
            maxQueryDurationMs: 60_000,
            maxResultBytes: 1024 ** 3,
            workspaceId: 'ws1',
            resourceId: undefined,
            discovery: undefined,
            defaultTimespan: 'PT1H',
            allowCrossResource: true,
            endpoint: mock.url,
        };
        adapter = new LogAnalyticsAdapter(config, { tokenProvider: async () => 'test-token' });
        await adapter.init(nullLoggers().log);
        harness = await createResultHarness();
    });

    after(async () => {
        mock.server.close();
        await harness.dispose();
    });

    it('detects queries that can be split into time windows', () => {
        assert.equal(isSplittable('AppRequests | where Success == false | project TimeGenerated, Name'), true);
        assert.equal(isSplittable('AppRequests | summarize count() by Name'), false);
        assert.equal(isSplittable('AppRequests | take 10'), false);
        // a longer word that holds one of the operators is none
        assert.equal(isSplittable('AppRequests | where Account == "a" | project Topic, Counter, as_of'), true);
    });

    it('splits no query whose rows a time window changes', () => {
        for (const kql of [
            // rows made from all rows, or from the rows before and after
            'T | reduce by Msg',
            'T | make-graph a --> b with N on id | graph-match (x)-[e]->(y) project x.id',
            'T | make-graph a --> b | graph-to-table nodes',
            'T | serialize | extend total = row_cumsum(n)',
            'T | extend total = row_cumsum(n)',
            // rows that no time window narrows, so that every window would bring them again
            'T | getschema',
            'range x from 1 to 9 step 1',
            'print now()',
            'datatable(a: int)[1, 2]',
            'union T, (datatable(a: int)[1, 2])',
            // another query in the query: its rows are those of the window, not of the whole span
            'T | where Id in (U | project Id)',
            'T | where Id !in (U | project Id)',
            'T | where Id in~ (U | project Id)',
            'T | extend m = toscalar(U | project x)',
            'T | extend m = toscalar(U)',
            'union (T | where a == 1), (U | where b == 2)',
            'T | mv-apply x on (where x > 1 | project y)',
            'T | where a > 1 and Id in ((U | project Id))',
            // a stored function, where the text says that it is one
            'T | invoke Dedupe()',
        ]) {
            assert.equal(isSplittable(kql), false, kql);
        }
        // parentheses without a query in them cost nothing
        for (const kql of [
            'T | where a in ("x", "y") and (b > 1 or c < 2) | project a',
            'T | where f(a) > strlen(b) | extend n = tostring(c) | project n',
            'T | where TimeGenerated > ago(1d) | project a',
        ]) {
            assert.equal(isSplittable(kql), true, kql);
        }
    });

    it('finds a pipe in parentheses whatever strings and comments stand before it, and counts none in them', () => {
        // a parenthesis in a string or a comment closes nothing: taken for one, it would hide the pipe behind it
        for (const kql of [
            'T | where a == strcat(")", b) and Id in (U | project Id)',
            'T | where Id in (strcat(")", b), U | project Id)',
            "T | where Id in (strcat(')', b), U | project Id)",
            'T | where Id in (U // )\n | project Id)',
            "T | where Id in (U // don't )\n | project Id)",
            'T | where Id in (strcat("\\")", b), U | project Id)',
            'T | where Id in (strcat(@"c:\\", b), U | project Id)',
            'T | where Id in (strcat(@"a"")", b), U | project Id)',
            'T | where Id in (strcat(h@")", b), U | project Id)',
            'T | where Id in (b[")"], U | project Id)',
            "T | where Id in (['a)'], U | project Id)",
            'T | where Id in (strcat("a" ")", b), U | project Id)',
        ]) {
            assert.equal(isSplittable(kql), false, kql);
        }
        // where a string ends cannot be said: the text counts as having such a pipe
        for (const kql of [
            'T | where a == "open | project a',
            'T | where a == "x\ny" | project a',
            'T | where a == ```x``` | project a',
            'T | where a == ~~~x~~~ | project a',
            'T | where a == "x" // c\u2028| project a',
        ]) {
            assert.equal(isSplittable(kql), false, kql);
        }
        // a pipe or a parenthesis in a string or a comment is none
        for (const kql of [
            'T | where Message has "(" | project a',
            'T | where Message has "a | b" | project a',
            'T | extend n = strcat("(", a, " | ", b) | project n',
            "T | extend n = strcat('(', a, ' | ', b) | project n",
            'T // (\n| project a',
            'T | where Path == @"c:\\" | extend n = strcat(a, @"(") | project n',
        ]) {
            assert.equal(isSplittable(kql), true, kql);
        }
    });

    it('still splits what the text does not tell apart from a table', () => {
        // known limits: a stored function called like a table, a table where a list could stand, a query in a let
        for (const kql of [
            'SavedDailyTotals | where a > 1',
            'SavedDailyTotals() | where a > 1',
            'T | where Id in (OtherTable)',
            'let Ids = U | project Id; T | where Id in (Ids)',
        ]) {
            assert.equal(isSplittable(kql), true, kql);
        }
    });

    it('never takes an operator for text, whatever quotes stand around it', () => {
        // what is a string cannot be told for certain here, and an operator that is missed gives a wrong result
        for (const kql of [
            // apostrophes and quotes in comments open no string
            "T // don't\n| summarize count() by Id // can't",
            'T // say "hi\n| top 5 by Id // and "bye',
            // a backslash ends no verbatim string, and escapes no quote in it
            'T | where Path == @"c:\\" | summarize count() by Id | where Other == @"d:\\"',
            "T | where Path == @'c:\\' | distinct Id | where Other == @'d:\\'",
            // a multi-line string holds quotes of the other kinds
            "T | where Text == ```it's``` | take 5 | where Other == ```it's```",
            'T | where Text == ~~~say "~~~ | sort by Id | where Other == ~~~"~~~',
            // a quote of one kind in a string of the other
            `T | where A == "'" | join (U) on Id | where B == "'"`,
            // a quote that is never closed
            'T | where A == "open | summarize count()',
            "T | summarize count() // it's",
        ]) {
            assert.equal(isSplittable(kql), false, kql);
        }
        // the price: an operator that only stands in a string or a comment costs the split as well
        assert.equal(isSplittable('AppTraces | where Message has "summarize"'), false);
        assert.equal(isSplittable('AppTraces // as before'), false);
    });

    it('reads a text once to tell whether it can be split: four times the text takes four times the time', () => {
        /**
         * What one reading takes, in milliseconds: the mean over as many readings as fit into a few milliseconds,
         * and of three such means the smallest, which is the one least disturbed by what else the machine does.
         */
        const timeOf = (kql: string): number => {
            let shortest = Number.POSITIVE_INFINITY;
            for (let sample = 0; sample < 3; sample++) {
                const started = performance.now();
                let readings = 0;
                while (readings < 2000 && performance.now() - started < 20) {
                    assert.equal(isSplittable(kql), true);
                    readings++;
                }
                shortest = Math.min(shortest, (performance.now() - started) / readings);
            }
            return shortest;
        };
        // far beyond the 100,000 characters a query may have, so that the growth shows
        const sizes = [65_536, 262_144, 1_048_576];
        const comment = 'SecurityEvent // ';
        const condition = 'SecurityEvent | where a == ';
        const shapes: [string, string, string][] = [
            ['escaped double quotes in a comment', comment, '\\"'],
            ['escaped single quotes in a comment', comment, "\\'"],
            ['quotes that are never closed', comment, '"\'"'],
            ['words that nearly are an operator', comment, 'summariz make-serie top_ a_s graph-matc rang '],
            ['backslashes', comment, '\\'],
            // what the search for a pipe in parentheses reads: strings, and parentheses that close again
            ['strings with a parenthesis, in parentheses', condition, '(")") '],
            ['strings of escaped quotes', condition, '"\\"\\"" '],
            ['strings that take a backslash as it is', condition, '@"\\" '],
            ['parentheses that are never closed', condition, '('],
            ['parentheses that open nothing', condition, ')'],
        ];
        for (const [what, head, piece] of shapes) {
            const textOf = (chars: number): string =>
                `${head}${piece.repeat(Math.floor((chars - head.length) / piece.length))}`;
            // from the shortest text on, so that a reading which starts anew at every quote fails here and not
            // after minutes: four times the text takes it sixteen times as long
            let before: number | undefined;
            for (const chars of sizes) {
                const took = timeOf(textOf(chars));
                if (before !== undefined) {
                    assert.ok(
                        took / before < 8,
                        `${what}: ${took.toFixed(3)} ms for ${chars} characters, ${before.toFixed(3)} ms for a quarter of them`
                    );
                }
                before = took;
            }
        }
    });

    it('resolves durations and intervals', () => {
        const now = Date.parse('2026-01-02T00:00:00Z');
        assert.deepEqual(resolveTimespan('P1D', now), { start: Date.parse('2026-01-01T00:00:00Z'), end: now });
        assert.deepEqual(resolveTimespan('2026-01-01T00:00:00Z/PT2H'), {
            start: Date.parse('2026-01-01T00:00:00Z'),
            end: Date.parse('2026-01-01T02:00:00Z'),
        });
    });

    it('rejects control commands', async () => {
        await assert.rejects(adapter.validate('.drop table AppTraces', null, {}), QueryRejectedError);
    });

    it('stays in its workspace when told to, and sends nothing that names another', async () => {
        const confined = new LogAnalyticsAdapter(
            { ...adapter.config, allowCrossResource: false },
            { tokenProvider: async () => 'test-token' }
        );
        const sent = mock.requests.length;
        for (const kql of [
            'workspace("other").AppTraces | take 1',
            'union AppTraces, app("billing").traces',
            "AppTraces | join (['resource']('/subscriptions/s').Heartbeat) on Computer",
            'arg("").Resources',
            'AppTraces | where Message == "unterminated',
            // spellings that Kusto reads as a call and a reader of its own does not
            'AppTraces // x\r| union workspace("other").AppTraces',
            'union [@\'workspace\']("other").AppTraces',
            'union workspace\u200b("other").AppTraces',
            // and text that only looks like a call: the check does not know what a string is
            'AppTraces | where Message has "workspace(" | take 1',
            // and what reads from outside the workspace without naming one
            ...waysOutWithoutSuchACall('other').map(([, kql]) => kql),
        ]) {
            await assert.rejects(confined.validate(kql, undefined, {}), { code: 'query_rejected' }, kql);
        }
        const prepared = await confined.validate(
            ' AppTraces | where Message has "workspace" | take 1\n',
            undefined,
            {}
        );
        assert.equal(prepared.query, 'AppTraces | where Message has "workspace" | take 1');
        assert.deepEqual(prepared.named, []);
        assert.equal(mock.requests.length, sent);
        assert.ok(confined.info().dialectHints.some((hint) => /stay in this workspace/.test(hint)));
        // as before for a source that is not told to: what the check rejects is passed on, and may name anything
        for (const [kql, named] of [
            ['workspace("other").AppTraces | take 1', ['other']],
            ['app("billing").requests', 'unrestricted'],
            ['AppTraces | where Message has "workspace(" | take 1', 'unrestricted'],
            ['AppTraces // x\r| union workspace("other").AppTraces', 'unrestricted'],
            ['AppTraces | where Message == "unterminated', 'unrestricted'],
            ['AppTraces | take 1', []],
        ] as const) {
            assert.deepEqual((await adapter.validate(kql, undefined, {})).named, named, kql);
        }
        // nor is a query that goes out in another way ever recorded as one that names nothing
        for (const [what, kql] of waysOutWithoutSuchACall('other')) {
            assert.equal((await adapter.validate(kql, undefined, {})).named, 'unrestricted', what);
        }
        // nor one that was not parsed at all
        const deep = `print ${'('.repeat(300)}1${')'.repeat(300)}`;
        assert.equal((await adapter.validate(deep, undefined, {})).named, 'unrestricted');
        await assert.rejects(confined.validate(deep, undefined, {}), { code: 'query_rejected' });
        await confined.close();
    });

    it('runs a query it cannot check where nothing limits the query, and rejects it where something does', () => {
        // a process of its own, in which the files of the parser cannot be read
        const helper = (name: string): string => fileURLToPath(new URL(`../helpers/${name}`, import.meta.url));
        const run = spawnSync(
            process.execPath,
            ['--import', pathToFileURL(helper('unreadable-parser.ts')).href, helper('unchecked-queries.ts')],
            { encoding: 'utf8', timeout: 60_000 }
        );
        assert.equal(run.status, 0, run.stderr);
        const notLoaded = { code: 'internal', message: 'The KQL parser could not be loaded' };
        assert.deepEqual(JSON.parse(run.stdout), {
            // what such a query reaches is not known: no group with a reach of its own lets its result be read
            unlimited: { query: 'AppTraces | take 1', named: 'unrestricted' },
            throughAGroup: notLoaded,
            confined: notLoaded,
        });
    });

    it('maps KQL types and splits large row-level queries into time windows', async () => {
        const resultId = await harness.run(adapter, 'AppTraces | project TimeGenerated, Message', null, {
            timespan: '2026-01-01T00:00:00Z/2026-01-02T00:00:00Z',
        });
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.equal(manifest.rowCount, 24 * 60);
        assert.equal(mock.requests.filter((r) => r.query.startsWith('AppTraces')).length, 1 + 2 + 4);
        const types = Object.fromEntries(manifest.schema.columns.map((c) => [c.name, c.parquetType]));
        assert.deepEqual(types, {
            TimeGenerated: 'TIMESTAMP(MICROS, UTC)',
            Message: 'STRING',
            Count: 'INT64',
            Props: 'STRING (JSON)',
            Ok: 'BOOLEAN',
            Amount: 'STRING',
        });
        const window = await harness.service.readRows(resultId, 0, 1, undefined);
        assert.deepEqual(window.rows[0], [
            '2026-01-01T00:00:00.000123Z',
            `m${Date.parse('2026-01-01T00:00:00Z')}`,
            7,
            { a: 1 },
            true,
            '12.5',
        ]);
    });

    it('refuses to split aggregating queries', async () => {
        const resultId = await harness.run(adapter, 'AppTraces | summarize count() by Message', null, {
            timespan: 'P2D',
        });
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'failed');
        assert.equal(manifest.error?.code, 'too_large');
        // the limit the service named is passed on, with what to do about it
        assert.match(
            manifest.error?.message ?? '',
            /exceed the set limit of 64000000 bytes.*possible solutions\. The query cannot be split into time windows/
        );
    });

    it('passes on the reason the service gives, from whatever level of its answer', async () => {
        const resultId = await harness.run(adapter, 'AppTraces | where NoSuchColumn == 1', null, { timespan: 'PT1H' });
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'failed');
        assert.equal(manifest.error?.code, 'source_error');
        assert.equal(
            manifest.error?.message,
            "The request had some invalid properties A semantic error occurred. 'where' operator: Failed to resolve " +
                "column or scalar expression named 'NoSuchColumn'"
        );

        assert.equal(errorTextOf(tooLarge('500000 records')).startsWith('There were some errors'), true);
        assert.match(errorTextOf(tooLarge('500000 records')), /exceed the set limit of 500000 records/);
        // nothing is read from what is no error, a message is not repeated, and a deep answer has an end
        for (const none of [undefined, null, 'text', 7, [], {}, { message: 7 }, { details: 'x', innererror: [] }]) {
            assert.equal(errorTextOf(none), '');
        }
        assert.equal(errorTextOf({ message: 'Same.', innererror: { message: ' Same. ' } }), 'Same.');
        const deep = { message: 'level' };
        let innermost: Record<string, unknown> = deep;
        for (let level = 0; level < 50; level++) {
            const next = { message: `level ${level}` };
            innermost.innererror = next;
            innermost = next;
        }
        assert.equal(errorTextOf(deep), 'level level 0 level 1 level 2 level 3 level 4');
        assert.equal(errorTextOf({ message: 'x'.repeat(5000) }).length, 2000);
    });

    it('describes table schemas', async () => {
        const table = (await adapter.describe('AppTraces', undefined, noLimit)) as { columns: { name: string }[] };
        assert.deepEqual(
            table.columns.map((c) => c.name),
            ['TimeGenerated', 'Message']
        );
    });
});
