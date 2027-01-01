import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { after, afterEach, before, describe, it } from 'node:test';
import { Client, InMemoryTransport, ProtocolError, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RESULT_TOOLS } from '../../src/config/sources.ts';
import type { RequestedConfiguration } from '../../src/configuration/extension.ts';
import { PeriscopeError } from '../../src/core/errors.ts';
import { configurationOfRequest } from '../../src/server/http.ts';
import { DESCRIBE_TIMEOUT_MS } from '../../src/sources/common.ts';
import { MAX_MEMBERS } from '../../src/sources/loganalytics/discovery.ts';
import { readInWorker } from '../../src/sources/loganalytics/parser.ts';
import { createMcpServer } from '../../src/tools/tools.ts';
import { type FakeAzure, memberIdOf, startFakeAzure } from '../helpers/azure.ts';
import { type Carried, startPeriscope, type TestPeriscope } from '../helpers/periscope.ts';
import { ALPHA, BETA, FIXED_WORKSPACE_ID, GAMMA, manyWorkspaces } from '../helpers/workspaces.ts';

const FIELD = 'io.github.coreprocess/configuration';
const RESULTS = Object.values(RESULT_TOOLS).filter((name) => name !== RESULT_TOOLS.export);
const CONFIGURING: Carried = { configuring: true };

interface Entry {
    source: string;
    members?: 'all' | string[];
}
const configuration = (groups: Record<string, Entry[]>) => ({
    version: 1,
    groups: Object.entries(groups).map(([name, entries]) => ({ name, description: `The ${name} group`, entries })),
});
const carrying = (groups: Record<string, Entry[]>): Carried => ({ value: configuration(groups) });

const sourcesOf = (azure: FakeAzure): Record<string, string> => {
    const env: Record<string, string> = { PERISCOPE_SOURCE_N: '4' };
    const add = (index: number, keys: Record<string, string>): void => {
        for (const [key, value] of Object.entries(keys)) env[`PERISCOPE_SOURCE_${index}_${key}`] = value;
    };
    add(0, { NAME: 'orders', TYPE: 'redis', HOST: 'localhost', DESCRIPTION: 'Orders of the shop' });
    add(1, { NAME: 'finance', TYPE: 'redis', HOST: 'localhost', ROLES: 'Periscope.Finance' });
    add(2, { NAME: 'fixed-logs', TYPE: 'loganalytics', WORKSPACE_ID: FIXED_WORKSPACE_ID, ENDPOINT: azure.url });
    add(3, {
        NAME: 'all-logs',
        TYPE: 'loganalytics',
        DISCOVER: 'true',
        DISCOVER_ENDPOINT: azure.url,
        ENDPOINT: azure.url,
        DESCRIPTION: 'Every workspace',
    });
    return env;
};

/** What a refusal says about the configuration, or the reason why an answer is none. */
const markerOf = (answer: { error?: { code: number; data?: Record<string, unknown> } }): unknown =>
    answer.error?.code === -32602 ? answer.error.data?.[FIELD] : `no refusal: ${JSON.stringify(answer)}`;

describe('a server that takes a configuration but does not require one', () => {
    let azure: FakeAzure;
    let periscope: TestPeriscope;

    before(async () => {
        azure = await startFakeAzure([ALPHA, BETA]);
        periscope = await startPeriscope(sourcesOf(azure));
    });

    afterEach(() => {
        azure.graphStatus = undefined;
    });

    after(async () => {
        await periscope.close();
        await periscope.context.registry.closeAll();
        await azure.close();
    });

    const initialize = (carried?: Carried) =>
        periscope.request(
            'initialize',
            { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } },
            carried
        );

    it('declares the extension with its two tools', async () => {
        const { result } = await initialize();
        const capabilities = result?.capabilities as {
            extensions: Record<string, unknown>;
            tools: unknown;
            resources: unknown;
        };
        assert.deepEqual(capabilities.extensions[FIELD], {
            options: 'get_configuration_options',
            validate: 'validate_configuration',
            required: false,
        });
        assert.ok(capabilities.tools);
        assert.ok(capabilities.resources);
    });

    it('reads no configuration from initialize', async () => {
        const answer = await initialize({ value: 'nonsense' });
        assert.equal(answer.error, undefined);
        assert.ok(answer.result?.capabilities);
    });

    describe('without a configuration', () => {
        it('offers a tool for each source, as it always did', async () => {
            assert.deepEqual(
                (await periscope.toolNames()).sort(),
                ['orders', 'finance', 'fixed-logs', 'all-logs', ...RESULTS].sort()
            );
            const { result } = await periscope.request('tools/list', {});
            const tools = result?.tools as { name: string; _meta?: unknown }[];
            assert.ok(tools.every((tool) => tool._meta === undefined));
            assert.deepEqual(await periscope.rows('orders', { query: 'GET x' }), [['orders']]);
            assert.deepEqual(await periscope.rows('fixed-logs', { query: 'AppTraces' }), [[FIXED_WORKSPACE_ID]]);
        });

        it('neither lists nor serves the tools and the page of a host that is configuring', async () => {
            for (const name of ['get_configuration_options', 'validate_configuration']) {
                const refused = await periscope.request('tools/call', { name, arguments: { configuration: null } });
                assert.equal(refused.error?.code, -32602, name);
            }
            assert.deepEqual((await periscope.request('resources/list', {})).result?.resources, []);
            const page = await periscope.request('resources/read', { uri: 'ui://periscope/configuration' });
            assert.ok(page.error);
        });

        it('makes one tool of a source that discovers its members: the member is an argument', async () => {
            const listed = await periscope.call('all-logs', {});
            assert.equal(listed.isError, false);
            assert.equal(listed.body.level, 'members');
            assert.deepEqual(listed.body.members, [
                {
                    member: 'alpha',
                    id: memberIdOf(ALPHA),
                    description: `Log Analytics workspace alpha, workspace ID ${ALPHA.workspaceId}, resource group rg-logs, westeurope`,
                },
                {
                    member: 'beta',
                    id: memberIdOf(BETA),
                    description: `Log Analytics workspace beta, workspace ID ${BETA.workspaceId}, resource group rg-logs, westeurope`,
                },
            ]);
            const filtered = await periscope.call('all-logs', { filter: 'b*' });
            assert.deepEqual(
                (filtered.body.members as { member: string }[]).map(({ member }) => member),
                ['beta']
            );

            const described = await periscope.call('all-logs', { member: 'Beta' });
            assert.equal(described.body.member, 'beta');
            assert.deepEqual(described.body.tables, [{ table: `Table_of_${BETA.workspaceId}`, rows: 1 }]);
            // by its name or by its id; the query runs in that workspace
            assert.deepEqual(await periscope.rows('all-logs', { member: 'alpha', query: 'AppTraces' }), [
                [ALPHA.workspaceId],
            ]);
            assert.deepEqual(await periscope.rows('all-logs', { member: memberIdOf(BETA), query: 'AppTraces' }), [
                [BETA.workspaceId],
            ]);

            const unknown = await periscope.call('all-logs', { member: 'gamma', query: 'AppTraces' });
            assert.equal(unknown.isError, true);
            assert.equal((unknown.body.error as { code: string }).code, 'not_found');
            const unnamed = await periscope.call('all-logs', { query: 'AppTraces' });
            assert.equal(unnamed.isError, true);
            assert.equal((unnamed.body.error as { code: string }).code, 'invalid_argument');
        });

        it('still says how to query a discovering source when its members cannot be listed', async () => {
            // a fresh list is needed: the one from before is still held
            const lonelyAzure = await startFakeAzure([]);
            lonelyAzure.graphStatus = 500;
            const lonely = await startPeriscope(sourcesOf(lonelyAzure));
            try {
                assert.ok((await lonely.toolNames()).includes('all-logs'));
                const listed = await lonely.call('all-logs', {});
                assert.equal(listed.isError, false);
                assert.equal((listed.body.source as { name: string }).name, 'all-logs');
                assert.equal((listed.body.error as { code: string }).code, 'source_error');
            } finally {
                await lonely.close();
                await lonely.context.registry.closeAll();
                await lonelyAzure.close();
            }
        });
    });

    describe('with a configuration', () => {
        const ops = carrying({
            ops: [{ source: 'orders' }, { source: 'fixed-logs' }, { source: 'all-logs', members: [memberIdOf(ALPHA)] }],
            everything: [{ source: 'all-logs', members: 'all' }],
        });

        it('offers one tool for each group and none for a source', async () => {
            assert.deepEqual((await periscope.toolNames(ops)).sort(), ['ops', 'everything', ...RESULTS].sort());
            assert.deepEqual(
                (await periscope.toolNames({ value: { version: 1, groups: [] } })).sort(),
                [...RESULTS].sort()
            );
            // a source of the server is no tool then, whatever its name
            const direct = await periscope.request('tools/call', { name: 'orders', arguments: {} }, ops);
            assert.equal(direct.error?.code, -32602);
            assert.equal(direct.error?.data?.[FIELD], undefined);
        });

        it('describes a group from the configuration alone, so that the same one gives the same list', async () => {
            const list = async () => (await periscope.request('tools/list', {}, ops)).result;
            const first = await list();
            const tools = first?.tools as { name: string; description: string }[];
            const description = tools.find((tool) => tool.name === 'ops')?.description ?? '';
            assert.match(
                description,
                /^The ops group A group of sources: orders \(redis\), fixed-logs \(loganalytics\), all-logs \(loganalytics, chosen members\)\./
            );
            assert.match(
                tools.find((tool) => tool.name === 'everything')?.description ?? '',
                /all-logs \(loganalytics, all its members\)/
            );
            // no names or numbers of members: they change by themselves
            assert.doesNotMatch(JSON.stringify(first), /alpha|beta/);
            const asked = azure.graphRequests.length;
            azure.workspaces.push(GAMMA);
            azure.graphStatus = 500;
            assert.deepEqual(await list(), first);
            assert.equal(azure.graphRequests.length, asked);
            azure.workspaces.pop();
        });

        it('leaves out what does not exist and what takes a source for the wrong kind', async () => {
            const sparse = carrying({
                ops: [
                    { source: 'gone' },
                    { source: 'orders', members: 'all' },
                    { source: 'all-logs' },
                    { source: 'orders-2' },
                ],
            });
            assert.deepEqual((await periscope.toolNames(sparse)).sort(), ['ops', ...RESULTS].sort());
            const listed = await periscope.call('ops', {}, sparse);
            assert.deepEqual(listed.body.sources, []);
            const gone = await periscope.call('ops', { source: 'gone' }, sparse);
            assert.equal((gone.body.error as { code: string }).code, 'not_found');
        });

        it('lists the sources of a group and passes a call on to the one it names', async () => {
            const listed = await periscope.call('ops', {}, ops);
            assert.equal(listed.body.group, 'ops');
            const sources = listed.body.sources as {
                source: string;
                type: string;
                members?: string;
                description?: string;
            }[];
            assert.deepEqual(
                sources.map(({ source, type, members }) => [source, type, members]),
                [
                    ['orders', 'redis', undefined],
                    ['fixed-logs', 'loganalytics', undefined],
                    ['all-logs', 'loganalytics', 'chosen'],
                ]
            );
            assert.equal(sources[0]?.description, 'Orders of the shop');
            assert.deepEqual(
                ((await periscope.call('ops', { filter: 'fixed*' }, ops)).body.sources as { source: string }[]).map(
                    ({ source }) => source
                ),
                ['fixed-logs']
            );

            const described = await periscope.call('ops', { source: 'orders' }, ops);
            assert.equal((described.body.source as { name: string }).name, 'orders');
            assert.deepEqual(await periscope.rows('ops', { source: 'orders', query: 'GET x' }, ops), [['orders']]);
            assert.deepEqual(await periscope.rows('ops', { source: 'fixed-logs', query: 'AppTraces' }, ops), [
                [FIXED_WORKSPACE_ID],
            ]);

            for (const args of [
                { query: 'GET x' },
                { path: 'a' },
                { source: 'finance' },
                { source: 'orders/alpha' },
                { source: 'all-logs', query: 'AppTraces' },
            ]) {
                assert.equal((await periscope.call('ops', args, ops)).isError, true, JSON.stringify(args));
            }
        });

        it('offers of a discovering source the members the group names, or all of them', async () => {
            const chosen = await periscope.call('ops', { source: 'all-logs' }, ops);
            assert.deepEqual(
                (chosen.body.members as { member: string }[]).map(({ member }) => member),
                ['alpha']
            );
            assert.deepEqual(await periscope.rows('ops', { source: 'all-logs/alpha', query: 'AppTraces' }, ops), [
                [ALPHA.workspaceId],
            ]);
            assert.deepEqual(
                await periscope.rows('ops', { source: `all-logs/${memberIdOf(ALPHA)}`, query: 'AppTraces' }, ops),
                [[ALPHA.workspaceId]]
            );
            const described = await periscope.call('ops', { source: 'all-logs/alpha' }, ops);
            assert.deepEqual(described.body.tables, [{ table: `Table_of_${ALPHA.workspaceId}`, rows: 1 }]);
            // beta exists, but not in this group
            for (const source of ['all-logs/beta', `all-logs/${memberIdOf(BETA)}`]) {
                const outside = await periscope.call('ops', { source, query: 'AppTraces' }, ops);
                assert.equal((outside.body.error as { code: string }).code, 'not_found', source);
            }
            const whole = await periscope.call('everything', { source: 'all-logs' }, ops);
            assert.deepEqual(
                (whole.body.members as { member: string }[]).map(({ member }) => member),
                ['alpha', 'beta']
            );
            assert.deepEqual(await periscope.rows('everything', { source: 'all-logs/beta', query: 'AppTraces' }, ops), [
                [BETA.workspaceId],
            ]);
        });

        it('keeps a query to the workspaces of its group, unless the group holds the source as a whole', async () => {
            const through = async (tool: string, source: string, query: string) => {
                const answer = await periscope.call(tool, { source, query }, ops);
                if (answer.isError) return (answer.body.error as { code: string }).code;
                await periscope.ended(answer.body.resultId as string, ops);
                return 'started';
            };
            const other = (workspaceId: string) => `union AppTraces, workspace("${workspaceId}").AppTraces`;
            // the group covers the fixed workspace and alpha
            assert.equal(await through('ops', 'fixed-logs', other(ALPHA.workspaceId)), 'started');
            assert.equal(await through('ops', 'fixed-logs', other(memberIdOf(ALPHA))), 'started');
            assert.equal(await through('ops', 'all-logs/alpha', other(FIXED_WORKSPACE_ID)), 'started');
            assert.equal(await through('ops', 'fixed-logs', other(BETA.workspaceId)), 'query_rejected');
            assert.equal(await through('ops', 'all-logs/alpha', other(BETA.workspaceId)), 'query_rejected');
            assert.equal(await through('ops', 'fixed-logs', other('alpha')), 'query_rejected');
            assert.equal(await through('ops', 'fixed-logs', 'app("billing").requests'), 'query_rejected');
            assert.equal(await through('ops', 'fixed-logs', 'let w = "x"; workspace(w).T'), 'query_rejected');
            // through the source as a whole, the source's own setting decides, as without a configuration
            assert.equal(await through('everything', 'all-logs/alpha', other(BETA.workspaceId)), 'started');
            assert.equal(await through('everything', 'all-logs/alpha', 'app("billing").requests'), 'started');
            // and without a configuration nothing changed for the fixed source
            assert.deepEqual(await periscope.rows('fixed-logs', { query: other(BETA.workspaceId) }), [
                [FIXED_WORKSPACE_ID],
            ]);
        });

        it('gives the question of what a group covers its time from when the query was read, not while it waited', async (t) => {
            const made: number[] = [];
            const timeout = AbortSignal.timeout.bind(AbortSignal);
            t.mock.method(AbortSignal, 'timeout', (milliseconds: number) => {
                if (milliseconds === DESCRIBE_TIMEOUT_MS) made.push(performance.now());
                return timeout(milliseconds);
            });
            // the worker that reads queries is busy with the query of someone else, which is given up after a while
            const slow = `AppTraces | where ${'a == 1 and '.repeat(8000)}a == 1`;
            const busy = readInWorker(slow, 'someone else', 400).catch(() => undefined);
            const asked = performance.now();
            const query = `union AppTraces, workspace("${ALPHA.workspaceId}").AppTraces`;
            const answer = await periscope.call('ops', { source: 'fixed-logs', query }, ops);
            const duringTheCall = made.map((at) => Math.round(at - asked));
            await busy;
            assert.equal(answer.isError, false, answer.text);
            await periscope.ended(answer.body.resultId as string, ops);
            assert.ok(
                duringTheCall.some((after) => after >= 350),
                `limits were set ${duringTheCall.join(', ')} ms after the call`
            );
        });

        it('answers for a result only when the configuration of the request covers it', async () => {
            const start = async (tool: string, args: Record<string, unknown>, carried?: Carried): Promise<string> => {
                const started = await periscope.call(tool, args, carried);
                assert.equal(started.isError, false, started.text);
                const resultId = started.body.resultId as string;
                await periscope.ended(resultId, carried);
                return resultId;
            };
            const answers = async (resultId: string, carried?: Carried): Promise<boolean[]> => {
                const called = [
                    await periscope.call('get_result', { resultId, wait: 5 }, carried),
                    await periscope.call('read_result', { resultId }, carried),
                    await periscope.call('cancel_query', { resultId }, carried),
                ];
                for (const answer of called.filter(({ isError }) => isError)) {
                    // a result the configuration does not cover is not there, as one that never was
                    assert.equal((answer.body.error as { code: string }).code, 'not_found');
                }
                return called.map(({ isError }) => !isError);
            };
            const yes = [true, true, true];
            const no = [false, false, false];
            const onlyOrders = carrying({ small: [{ source: 'orders' }] });
            const onlyBeta = carrying({ small: [{ source: 'all-logs', members: [memberIdOf(BETA)] }] });
            const everything = carrying({ everything: [{ source: 'all-logs', members: 'all' }] });

            const orders = await start('ops', { source: 'orders', query: 'GET x' }, ops);
            assert.deepEqual(await answers(orders, ops), yes);
            // within one configuration through any group, and with another one that covers the source
            assert.deepEqual(await answers(orders, onlyOrders), yes);
            assert.deepEqual(await answers(orders, onlyBeta), no);
            assert.deepEqual(await answers(orders, { value: { version: 1, groups: [] } }), no);
            // without a configuration the server is as it was: whoever has the ID reads the result
            assert.deepEqual(await answers(orders), yes);

            const alpha = await start('ops', { source: 'all-logs/alpha', query: 'AppTraces' }, ops);
            assert.deepEqual(await answers(alpha, ops), yes);
            assert.deepEqual(await answers(alpha, everything), yes);
            assert.deepEqual(await answers(alpha, onlyBeta), no);
            assert.deepEqual(await answers(alpha, onlyOrders), no);

            // a result that named another workspace needs a group that covers both
            const across = await start(
                'ops',
                { source: 'fixed-logs', query: `workspace("${ALPHA.workspaceId}").T` },
                ops
            );
            assert.deepEqual(await answers(across, ops), yes);
            assert.deepEqual(await answers(across, carrying({ small: [{ source: 'fixed-logs' }] })), no);

            // a result of a query that nothing limited is read only through the source as a whole
            const unlimited = await start('all-logs', { member: 'alpha', query: 'app("billing").requests' });
            assert.deepEqual(await answers(unlimited, everything), yes);
            assert.deepEqual(await answers(unlimited, ops), yes);
            assert.deepEqual(
                await answers(unlimited, carrying({ ops: [{ source: 'all-logs', members: [memberIdOf(ALPHA)] }] })),
                no
            );
            const unlimitedFixed = await start('fixed-logs', { query: 'app("billing").requests' });
            assert.deepEqual(await answers(unlimitedFixed, ops), no);
            assert.deepEqual(await answers(unlimitedFixed), yes);

            // a result that was started without a configuration and stayed in its workspace is covered like any other
            const plain = await start('fixed-logs', { query: 'AppTraces' });
            assert.deepEqual(await answers(plain, ops), yes);
            assert.deepEqual(await answers(plain, onlyOrders), no);
        });

        it('refuses a configuration it cannot read, wherever it arrives', async () => {
            for (const carried of [
                { value: null },
                { value: 'text' },
                { value: { version: 2, groups: [] } },
                { value: { version: 1, groups: [{ name: 'get_result', entries: [] }] } },
                { value: { version: 1, groups: [], more: true } },
            ] satisfies Carried[]) {
                const listed = await periscope.request('tools/list', {}, carried);
                assert.equal(markerOf(listed), 'invalid', JSON.stringify(carried));
                assert.match(listed.error?.message ?? '', /configuration cannot be read/);
                assert.equal(
                    markerOf(await periscope.request('tools/call', { name: 'orders', arguments: {} }, carried)),
                    'invalid'
                );
                assert.equal(
                    markerOf(
                        await periscope.request(
                            'tools/call',
                            { name: 'get_result', arguments: { resultId: 'x' } },
                            carried
                        )
                    ),
                    'invalid'
                );
                assert.equal(markerOf(await periscope.request('resources/list', {}, carried)), 'invalid');
            }
        });

        it('refuses a field it cannot read', async () => {
            for (const field of [
                {},
                { value: configuration({}), configuring: true },
                { configuring: false },
                'configuring',
                null,
                [],
            ]) {
                const body = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { [FIELD]: field } } };
                assert.equal(markerOf(await periscope.post(body)), 'invalid', JSON.stringify(field));
                const call = {
                    ...body,
                    method: 'tools/call',
                    params: { ...body.params, name: 'orders', arguments: {} },
                };
                assert.equal(markerOf(await periscope.post(call)), 'invalid', JSON.stringify(field));
            }
        });

        it('refuses a batch that carries the field', async () => {
            const plain = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
            const carried = { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: { [FIELD]: ops } } };
            const answer = await periscope.post([plain, carried]);
            assert.equal(answer.status, 400);
            assert.equal(markerOf(answer), 'invalid');
            // one answer for the whole batch, so it names no request
            assert.equal(answer.id, null);
        });
    });

    describe('for a host that is configuring', () => {
        it('lists the two tools of the page and nothing else', async () => {
            const { result } = await periscope.request('tools/list', {}, CONFIGURING);
            const tools = result?.tools as { name: string; _meta: Record<string, unknown> }[];
            assert.deepEqual(
                tools.map((tool) => tool.name),
                ['get_configuration_options', 'validate_configuration']
            );
            // no model sees them; the first has the page as its view
            assert.deepEqual(tools[0]?._meta, {
                ui: { resourceUri: 'ui://periscope/configuration', visibility: ['app'] },
                'ui/resourceUri': 'ui://periscope/configuration',
            });
            assert.deepEqual(tools[1]?._meta, { ui: { visibility: ['app'] } });
            const { resources } = await periscope.answer('resources/list', {}, CONFIGURING);
            assert.deepEqual(
                (resources as { uri: string; mimeType: string }[]).map(({ uri, mimeType }) => [uri, mimeType]),
                [['ui://periscope/configuration', 'text/html;profile=mcp-app']]
            );
        });

        it('refuses everything else', async () => {
            for (const name of ['orders', 'all-logs', 'get_result', 'ops']) {
                const refused = await periscope.request('tools/call', { name, arguments: {} }, CONFIGURING);
                assert.equal(refused.error?.code, -32602, name);
            }
            const other = await periscope.request('resources/read', { uri: 'ui://periscope/other' }, CONFIGURING);
            assert.ok(other.error);
        });

        it('says what can be chosen and how the stored configuration stands to it', async () => {
            const none = await periscope.call('get_configuration_options', { configuration: null }, CONFIGURING);
            assert.equal(none.isError, false);
            const options = none.structuredContent as {
                sources: { name: string; discovers: boolean; members?: { name: string }[] }[];
                stored: unknown;
            };
            assert.deepEqual(
                options.sources.map(({ name, discovers }) => [name, discovers]),
                [
                    ['orders', false],
                    ['finance', false],
                    ['fixed-logs', false],
                    ['all-logs', true],
                ]
            );
            assert.deepEqual(
                options.sources[3]?.members?.map(({ name }) => name),
                ['alpha', 'beta']
            );
            assert.deepEqual(options.stored, { state: 'none' });
            // the data stands once, in the structured content; the text is one line about it
            assert.equal(
                none.text,
                '4 sources can be chosen, 1 of them with members (2 members listed); no configuration is stored. ' +
                    'The data is in the structured content.'
            );

            const stored = configuration({
                ops: [{ source: 'gone' }, { source: 'all-logs', members: [memberIdOf(GAMMA)] }],
            });
            const readable = await periscope.call('get_configuration_options', { configuration: stored }, CONFIGURING);
            assert.deepEqual(readable.structuredContent?.stored, {
                state: 'readable',
                configuration: stored,
                missing: [
                    { group: 'ops', source: 'gone' },
                    { group: 'ops', source: 'all-logs', member: memberIdOf(GAMMA) },
                ],
            });
            assert.match(readable.text, /the stored configuration has 1 group, 2 of its entries cannot be chosen now/);
            const unreadable = await periscope.call(
                'get_configuration_options',
                { configuration: { groups: 'x' } },
                CONFIGURING
            );
            assert.equal(unreadable.isError, false);
            assert.match(unreadable.text, /the stored configuration cannot be read/);
            const { stored: unread } = (unreadable.structuredContent ?? {}) as { stored?: { state: string } };
            assert.equal(unread?.state, 'unreadable');
        });

        it('checks a configuration and returns it in its normal form with a summary', async () => {
            const sent = {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: ' Shop\n logs ',
                        entries: [
                            { source: 'orders' },
                            { source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(ALPHA)] },
                        ],
                    },
                ],
            };
            const accepted = await periscope.call('validate_configuration', { configuration: sent }, CONFIGURING);
            assert.equal(accepted.isError, false);
            assert.deepEqual(accepted.structuredContent, {
                configuration: {
                    version: 1,
                    groups: [
                        {
                            name: 'ops',
                            description: 'Shop logs',
                            entries: [{ source: 'orders' }, { source: 'all-logs', members: [memberIdOf(ALPHA)] }],
                        },
                    ],
                },
                summary: '1 group, 2 sources',
            });
            assert.equal(accepted.text, '1 group, 2 sources');
            // what it returned is what a request then carries
            const kept = { value: accepted.structuredContent?.configuration };
            assert.deepEqual((await periscope.toolNames(kept)).sort(), ['ops', ...RESULTS].sort());

            const refused = await periscope.call(
                'validate_configuration',
                { configuration: configuration({ 'Not A Name': [{ source: 'orders' }] }) },
                CONFIGURING
            );
            assert.equal(refused.isError, true);
            assert.match(refused.text, /^groups\[0]\.name: must match/);
            assert.equal(refused.structuredContent, undefined);
            const wrongKind = await periscope.call(
                'validate_configuration',
                { configuration: configuration({ ops: [{ source: 'all-logs' }] }) },
                CONFIGURING
            );
            assert.equal(wrongKind.isError, true);
            assert.match(wrongKind.text, /^groups\[0]\.entries\[0]: 'all-logs' discovers its members/);
        });

        it('never answers a check with what a host refuses to keep', async () => {
            // a host stores nothing and answers the page with an error when the result of the check holds
            // "configuration": null, a member of an object twice, or an isError that is no boolean or stands twice
            const answerTo = async (argument: unknown): Promise<{ raw: string; result: Record<string, unknown> }> => {
                const response = await fetch(periscope.url, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
                    body: JSON.stringify({
                        jsonrpc: '2.0',
                        id: 1,
                        method: 'tools/call',
                        params: {
                            name: 'validate_configuration',
                            arguments: { configuration: argument },
                            _meta: { 'io.github.coreprocess/configuration': CONFIGURING },
                        },
                    }),
                });
                const text = await response.text();
                const raw = (response.headers.get('content-type') ?? '').includes('text/event-stream')
                    ? text
                          .split('\n')
                          .filter((line) => line.startsWith('data:'))
                          .map((line) => line.slice('data:'.length).trim())
                          .join('')
                    : text;
                return { raw, result: (JSON.parse(raw) as { result: Record<string, unknown> }).result };
            };
            const accepted = [
                { version: 1, groups: [] },
                configuration({ ops: [{ source: 'orders' }, { source: 'all-logs', members: 'all' }] }),
                configuration({ ops: [{ source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(ALPHA)] }] }),
                configuration({ ops: [{ source: 'gone' }, { source: 'all-logs', members: [memberIdOf(GAMMA)] }] }),
                // a key that stands twice in what was sent is read once, and stands once in the answer
                JSON.parse('{ "version": 1, "version": 1, "groups": [], "groups": [] }'),
            ];
            const refused = [
                null,
                undefined,
                'text',
                7,
                [],
                {},
                { version: 2, groups: [] },
                { version: 1, groups: null },
                configuration({ 'Not A Name': [{ source: 'orders' }] }),
                configuration({ ops: [{ source: 'all-logs' }] }),
                configuration({ ops: [{ source: 'all-logs', members: ['with blank'] }] }),
                { version: 1, groups: [], isError: false, configuration: null },
            ];
            for (const argument of [...accepted, ...refused]) {
                const { raw, result } = await answerTo(argument);
                const shown = JSON.stringify(argument);
                // no member stands twice: the text says exactly what was read from it, member for member
                assert.equal(JSON.stringify(JSON.parse(raw)), raw, shown);
                assert.ok(result.isError === undefined || typeof result.isError === 'boolean', shown);
                const kept = result.structuredContent as { configuration?: unknown; summary?: unknown } | undefined;
                if (accepted.includes(argument)) {
                    assert.notEqual(result.isError, true, shown);
                    assert.ok(typeof kept?.configuration === 'object' && kept.configuration !== null, shown);
                    assert.ok(typeof kept.summary === 'string' && kept.summary.length <= 200, shown);
                    assert.deepEqual(Object.keys(kept).sort(), ['configuration', 'summary'], shown);
                } else {
                    assert.equal(result.isError, true, shown);
                    assert.equal(kept, undefined, shown);
                }
            }
        });

        it('takes the notice that a request was cancelled, and does not act on it', async () => {
            // every request is served on its own, so the notice finds no request to stop: the work of a step a host
            // gave up ends at its own limit
            for (const carried of [CONFIGURING, undefined]) {
                const noticed = await periscope.post({
                    jsonrpc: '2.0',
                    method: 'notifications/cancelled',
                    params: {
                        requestId: 1,
                        reason: 'The step took too long',
                        ...(carried ? { _meta: { 'io.github.coreprocess/configuration': carried } } : {}),
                    },
                });
                assert.equal(noticed.status, 202);
                assert.equal(noticed.error, undefined);
            }
            const options = await periscope.call('get_configuration_options', { configuration: null }, CONFIGURING);
            assert.equal(options.isError, false);
        });
    });
});

describe('a server whose discovering source has more members than it lists', () => {
    const many = manyWorkspaces(MAX_MEMBERS + 100);
    const beyond = many[MAX_MEMBERS + 50] ?? GAMMA;
    const fullName = `${beyond.subscriptionId}/rg-logs/${beyond.name}`;
    let azure: FakeAzure;
    let periscope: TestPeriscope;

    before(async () => {
        azure = await startFakeAzure(many);
        periscope = await startPeriscope(sourcesOf(azure));
    });

    after(async () => {
        await periscope.close();
        await periscope.context.registry.closeAll();
        await azure.close();
    });

    const chosen = carrying({
        ops: [{ source: 'fixed-logs' }, { source: 'all-logs', members: [memberIdOf(beyond), memberIdOf(GAMMA)] }],
        everything: [{ source: 'all-logs', members: 'all' }],
    });
    const namesOf = (answer: { body: Record<string, unknown> }): string[] =>
        (answer.body.members as { member: string }[]).map(({ member }) => member);

    it('offers a chosen member that its list does not show', async () => {
        assert.notEqual(beyond, GAMMA);
        const listed = await periscope.call('ops', { source: 'all-logs' }, chosen);
        // the chosen member that exists, not the one that does not; nothing is cut off here
        assert.deepEqual(namesOf(listed), [fullName]);
        assert.equal(listed.body.truncated, undefined);
        for (const source of [`all-logs/${fullName}`, `all-logs/${memberIdOf(beyond)}`]) {
            assert.deepEqual(await periscope.rows('ops', { source, query: 'AppTraces' }, chosen), [
                [beyond.workspaceId],
            ]);
        }
        // the group covers it for the queries of its other sources, too
        const across = `union AppTraces, workspace("${beyond.workspaceId}").AppTraces`;
        assert.deepEqual(await periscope.rows('ops', { source: 'fixed-logs', query: across }, chosen), [
            [FIXED_WORKSPACE_ID],
        ]);
        const outside = await periscope.call(
            'ops',
            { source: 'fixed-logs', query: `workspace("${many[7]?.workspaceId}").AppTraces` },
            chosen
        );
        assert.equal((outside.body.error as { code: string }).code, 'query_rejected');
    });

    it('says that its list is cut off, and takes a member beyond it by its id', async () => {
        for (const listed of [
            await periscope.call('all-logs', {}),
            await periscope.call('everything', { source: 'all-logs' }, chosen),
        ]) {
            assert.equal(namesOf(listed).length, MAX_MEMBERS);
            assert.equal(listed.body.truncated, true);
            assert.match(String(listed.body.more), /more members than this list shows.*named by its id/);
        }
        assert.deepEqual(await periscope.rows('all-logs', { member: memberIdOf(beyond), query: 'AppTraces' }), [
            [beyond.workspaceId],
        ]);
        assert.deepEqual(
            await periscope.rows(
                'everything',
                { source: `all-logs/${memberIdOf(beyond)}`, query: 'AppTraces' },
                chosen
            ),
            [[beyond.workspaceId]]
        );
        // a member the list shows is still named by its name; one that does not exist is unknown
        assert.deepEqual(await periscope.rows('all-logs', { member: 'w0003', query: 'AppTraces' }), [
            [many[3]?.workspaceId],
        ]);
        for (const member of [memberIdOf(GAMMA), beyond.name, "x') or id contains ('"]) {
            const unknown = await periscope.call('all-logs', { member, query: 'AppTraces' });
            assert.equal((unknown.body.error as { code: string }).code, 'not_found', member);
        }
    });

    it('tells the page and the check of a configuration that the list is cut off', async () => {
        const stored = configuration({
            ops: [{ source: 'all-logs', members: [memberIdOf(beyond), memberIdOf(GAMMA)] }],
        });
        const options = await periscope.call('get_configuration_options', { configuration: stored }, CONFIGURING);
        const content = options.structuredContent as {
            sources: { name: string; truncated?: boolean; members?: { id: string; name: string }[] }[];
            stored: { state: string; missing: unknown[] };
        };
        const logs = content.sources.find((source) => source.name === 'all-logs');
        assert.equal(logs?.truncated, true);
        assert.equal(logs?.members?.length, MAX_MEMBERS + 1);
        assert.deepEqual(
            logs?.members?.filter((member) => member.id === memberIdOf(beyond)).map((member) => member.name),
            [fullName]
        );
        assert.deepEqual(content.stored.missing, [{ group: 'ops', source: 'all-logs', member: memberIdOf(GAMMA) }]);
        const checked = await periscope.call('validate_configuration', { configuration: stored }, CONFIGURING);
        assert.equal(
            (checked.structuredContent as { summary: string }).summary,
            "1 group, 2 sources, 1 of them not found; 'all-logs' has more members than its list shows"
        );
    });
});

describe('a server that exports results', () => {
    let azure: FakeAzure;
    let periscope: TestPeriscope;

    before(async () => {
        azure = await startFakeAzure([ALPHA, BETA]);
        periscope = await startPeriscope({
            ...sourcesOf(azure),
            PERISCOPE_ARTIFACT_HOSTS: 'https://lighttable.example.com',
        });
    });

    after(async () => {
        await periscope.close();
        await periscope.context.registry.closeAll();
        await azure.close();
    });

    it('exports no result that the configuration of the request does not cover', async () => {
        const ops = carrying({ ops: [{ source: 'all-logs', members: [memberIdOf(ALPHA)] }] });
        const others = [
            carrying({ ops: [{ source: 'all-logs', members: [memberIdOf(BETA)] }] }),
            carrying({ ops: [{ source: 'orders' }] }),
            { value: { version: 1, groups: [] } },
        ];
        assert.ok((await periscope.toolNames(ops)).includes('export_result'));
        const started = await periscope.call('ops', { source: 'all-logs/alpha', query: 'AppTraces' }, ops);
        const resultId = started.body.resultId as string;
        await periscope.ended(resultId, ops);
        // a link that cannot be read at all: whoever gets as far as the link is told so
        const link = 'https://elsewhere.example.com/l/token';
        for (const carried of others) {
            const refused = await periscope.call('export_result', { resultId, link }, carried);
            assert.equal(refused.isError, true);
            // as for a result that never was, and before anything else about the call is looked at
            assert.equal((refused.body.error as { code: string }).code, 'not_found');
            assert.match(refused.text, /Unknown or deleted result/);
        }
        assert.deepEqual(await periscope.context.exports.list(resultId), []);
        // the configuration that covers it gets as far as the link
        const covered = await periscope.call('export_result', { resultId, link }, ops);
        assert.equal(covered.isError, true);
        assert.notEqual((covered.body.error as { code: string }).code, 'not_found');
        assert.deepEqual(await periscope.context.exports.list(resultId), []);
    });
});

describe('what a request says about its configuration', () => {
    it('is not taken for "no configuration" when it was lost on the way to the server of the request', async () => {
        const azure = await startFakeAzure([]);
        const periscope = await startPeriscope(sourcesOf(azure));
        try {
            const requested = new AsyncLocalStorage<RequestedConfiguration>();
            assert.throws(
                () => configurationOfRequest(requested, periscope.context),
                (error: unknown) => error instanceof PeriscopeError && error.code === 'internal'
            );
            for (const carried of [{ kind: 'none' }, { kind: 'configuring' }] satisfies RequestedConfiguration[]) {
                assert.equal(
                    requested.run(carried, () => configurationOfRequest(requested, periscope.context)),
                    carried
                );
            }
        } finally {
            await periscope.close();
            await periscope.context.registry.closeAll();
            await azure.close();
        }
    });
});

describe('a server that requires a configuration', () => {
    let azure: FakeAzure;
    let periscope: TestPeriscope;

    before(async () => {
        azure = await startFakeAzure([ALPHA]);
        periscope = await startPeriscope({ ...sourcesOf(azure), PERISCOPE_CONFIGURATION: 'required' });
    });

    after(async () => {
        await periscope.close();
        await periscope.context.registry.closeAll();
        await azure.close();
    });

    it('says so where it declares the extension', async () => {
        const { capabilities } = await periscope.answer('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
        });
        const { extensions } = capabilities as { extensions: Record<string, { required: boolean }> };
        assert.equal(extensions[FIELD]?.required, true);
    });

    it('offers nothing to a request without one: lists are empty, calls are refused', async () => {
        assert.deepEqual(await periscope.toolNames(), []);
        assert.deepEqual((await periscope.request('resources/list', {})).result?.resources, []);
        assert.deepEqual((await periscope.request('resources/templates/list', {})).result?.resourceTemplates, []);
        for (const name of ['orders', 'get_result', 'get_configuration_options', 'nothing']) {
            const refused = await periscope.request('tools/call', { name, arguments: {} });
            assert.equal(markerOf(refused), 'required', name);
        }
        assert.equal(
            markerOf(await periscope.request('resources/read', { uri: 'ui://periscope/configuration' })),
            'required'
        );
        assert.equal(azure.queries.length, 0);
    });

    it('offers the groups of a configuration, also of one without groups', async () => {
        const ops = carrying({ ops: [{ source: 'orders' }] });
        assert.deepEqual((await periscope.toolNames(ops)).sort(), ['ops', ...RESULTS].sort());
        assert.deepEqual(await periscope.rows('ops', { source: 'orders', query: 'GET x' }, ops), [['orders']]);
        assert.deepEqual(
            (await periscope.toolNames({ value: { version: 1, groups: [] } })).sort(),
            [...RESULTS].sort()
        );
    });

    it('offers through a group with a rule every source that fits, without naming one', async () => {
        const data: Carried = {
            value: {
                version: 1,
                groups: [{ name: 'data', description: 'Data', entries: [], all: { exceptTypes: ['loganalytics'] } }],
            },
        };
        assert.deepEqual((await periscope.toolNames(data)).sort(), ['data', ...RESULTS].sort());
        assert.deepEqual(await periscope.rows('data', { source: 'orders', query: 'GET x' }, data), [['orders']]);
        const logs = await periscope.call('data', { source: 'fixed-logs' }, data);
        assert.equal(logs.isError, true);
        assert.equal(azure.queries.length, 0);
    });

    it('lets a host configure: there the requirement plays no part', async () => {
        assert.deepEqual(await periscope.toolNames(CONFIGURING), [
            'get_configuration_options',
            'validate_configuration',
        ]);
        const options = await periscope.call('get_configuration_options', { configuration: null }, CONFIGURING);
        assert.equal(options.isError, false);
    });

    it('tells a configuration it cannot read from one that is missing', async () => {
        assert.equal(markerOf(await periscope.request('tools/list', {}, { value: { version: 3 } })), 'invalid');
        const body = {
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'orders', arguments: {}, _meta: { [FIELD]: {} } },
        };
        assert.equal(markerOf(await periscope.post(body)), 'invalid');
    });
});

describe('a configuration and the roles of a caller', () => {
    let azure: FakeAzure;
    let periscope: TestPeriscope;
    const clients: Client[] = [];

    before(async () => {
        azure = await startFakeAzure([ALPHA]);
        periscope = await startPeriscope(sourcesOf(azure));
    });

    after(async () => {
        for (const client of clients) await client.close();
        await periscope.close();
        await periscope.context.registry.closeAll();
        await azure.close();
    });

    const connect = async (roles: string[], value: unknown): Promise<Client> => {
        const caller = { oid: 'someone', name: 'Someone', roles: new Set(roles) };
        const server = createMcpServer(periscope.context, caller, { kind: 'value', value });
        const [here, there] = InMemoryTransport.createLinkedPair();
        const client = new Client({ name: 'test', version: '1.0.0' });
        await server.connect(there);
        await client.connect(here);
        clients.push(client);
        return client;
    };
    const textOf = (result: { content?: unknown }): string => (result.content as { text: string }[])[0]?.text ?? '';

    it('selects among the sources the caller may use and never adds one', async () => {
        const value = configuration({ money: [{ source: 'finance' }, { source: 'orders' }] });
        const outsider = await connect(['Periscope.Reader'], value);
        const { tools } = await outsider.listTools();
        // the group is there, and says nothing of a source the caller may not use
        const money = tools.find((tool) => tool.name === 'money');
        assert.match(money?.description ?? '', /A group of sources: orders \(redis\)\./);
        assert.doesNotMatch(JSON.stringify(tools), /finance/);
        const listed = JSON.parse(textOf(await outsider.callTool({ name: 'money', arguments: {} }))) as {
            sources: { source: string }[];
        };
        assert.deepEqual(
            listed.sources.map(({ source }) => source),
            ['orders']
        );
        const refused = await outsider.callTool({ name: 'money', arguments: { source: 'finance', query: 'GET x' } });
        assert.equal(refused.isError, true);
        assert.match(textOf(refused), /not_found/);

        const member = await connect(['Periscope.Finance'], value);
        const allowed = await member.callTool({ name: 'money', arguments: { source: 'finance', query: 'GET x' } });
        assert.equal(allowed.isError, undefined);
        // the result of a source the caller may not use is not theirs to read, whatever the configuration says
        const { resultId } = JSON.parse(textOf(allowed)) as { resultId: string };
        const hidden = await outsider.callTool({ name: 'get_result', arguments: { resultId } });
        assert.equal(hidden.isError, true);
        assert.equal((await member.callTool({ name: 'get_result', arguments: { resultId } })).isError, undefined);
    });

    it('takes by a rule only the sources the caller may use', async () => {
        const value = { version: 1, groups: [{ name: 'everything', entries: [], all: { except: ['fixed-logs'] } }] };
        const described = async (roles: string[]): Promise<string> => {
            const { tools } = await (await connect(roles, value)).listTools();
            return tools.find((tool) => tool.name === 'everything')?.description ?? '';
        };
        assert.match(
            await described(['Periscope.Reader']),
            /A group of sources: orders \(redis\), all-logs \(loganalytics, all its members\)\./
        );
        assert.match(
            await described(['Periscope.Finance']),
            /A group of sources: orders \(redis\), finance \(redis\), all-logs \(loganalytics, all its members\)\./
        );
    });
});

describe('the extension over protocol version 2026-07-28', () => {
    const MODERN = '2026-07-28';
    const clients: Client[] = [];
    const servers: TestPeriscope[] = [];

    after(async () => {
        for (const client of clients) await client.close();
        for (const server of servers) {
            await server.close();
            await server.context.registry.closeAll();
        }
    });

    /** A client of the SDK that takes nothing but this version: it asks with `server/discover` and never initializes. */
    const connect = async (required: boolean): Promise<Client> => {
        const periscope = await startPeriscope({
            PERISCOPE_SOURCE_N: '1',
            PERISCOPE_SOURCE_0_NAME: 'orders',
            PERISCOPE_SOURCE_0_TYPE: 'redis',
            PERISCOPE_SOURCE_0_HOST: 'localhost',
            PERISCOPE_CONFIGURATION: required ? 'required' : 'optional',
        });
        servers.push(periscope);
        const client = new Client(
            { name: 'test', version: '1.0.0' },
            { versionNegotiation: { mode: { pin: MODERN } }, capabilities: { extensions: { [FIELD]: {} } } }
        );
        await client.connect(new StreamableHTTPClientTransport(new URL(periscope.url)));
        clients.push(client);
        return client;
    };
    const meta = (carried: Carried) => ({ _meta: { [FIELD]: carried } });
    const namesOf = async (client: Client, carried?: Carried): Promise<string[]> =>
        (await client.listTools(carried ? meta(carried) : undefined)).tools.map((tool) => tool.name);
    const refusal = (marker: string) => (error: unknown) =>
        error instanceof ProtocolError &&
        error.code === -32602 &&
        (error.data as Record<string, unknown>)[FIELD] === marker;
    const ops = carrying({ ops: [{ source: 'orders' }] });

    it('is declared in the answer to server/discover and read from every request', async () => {
        const client = await connect(false);
        assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
        assert.deepEqual(client.getServerCapabilities()?.extensions?.[FIELD], {
            options: 'get_configuration_options',
            validate: 'validate_configuration',
            required: false,
        });
        assert.deepEqual((await namesOf(client)).sort(), ['orders', ...RESULTS].sort());
        assert.deepEqual((await namesOf(client, ops)).sort(), ['ops', ...RESULTS].sort());
        assert.deepEqual(await namesOf(client, CONFIGURING), ['get_configuration_options', 'validate_configuration']);
        await assert.rejects(client.listTools({ _meta: { [FIELD]: {} } }), refusal('invalid'));
        const listed = await client.callTool({ name: 'ops', arguments: {}, ...meta(ops) });
        assert.equal(listed.isError, undefined);
        // a list is for the one who asked: its answer depends on the configuration the request carried
        const list = await client.listTools(meta(ops));
        assert.equal(list.cacheScope, 'private');
        const resources = await client.listResources(meta(CONFIGURING));
        assert.deepEqual(
            resources.resources.map(({ uri }) => uri),
            ['ui://periscope/configuration']
        );
    });

    it('offers nothing without a configuration where one is required', async () => {
        const client = await connect(true);
        assert.equal(client.getServerCapabilities()?.extensions?.[FIELD]?.required, true);
        assert.deepEqual(await namesOf(client), []);
        await assert.rejects(client.callTool({ name: 'orders', arguments: {} }), refusal('required'));
        assert.deepEqual((await namesOf(client, ops)).sort(), ['ops', ...RESULTS].sort());
        assert.deepEqual(await namesOf(client, CONFIGURING), ['get_configuration_options', 'validate_configuration']);
    });
});
