import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { parseSources } from '../../src/config/env.ts';
import { RESULT_TOOLS, SOURCE_TYPES, type SourceConfig } from '../../src/config/sources.ts';
import {
    CONFIGURATION_TOOL_TIMEOUT_MS,
    MAX_CONFIGURATION_BYTES,
    readRequestedConfiguration,
} from '../../src/configuration/extension.ts';
import { coversResult, membersOf, resolveGroups, uncoveredBy } from '../../src/configuration/groups.ts';
import { MAX_EXCEPTIONS_PER_RULE } from '../../src/configuration/limits.ts';
import { CONFIGURATION_TOOLS } from '../../src/configuration/names.ts';
import {
    describeOptions,
    fitted,
    MAX_OPTIONS_BYTES,
    optionsSummary,
    validateConfiguration,
} from '../../src/configuration/options.ts';
import type { Configuration, ConfigurationOptions, GroupRule } from '../../src/configuration/types.ts';
import { parseConfiguration } from '../../src/configuration/value.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { Manifest, ResultScope } from '../../src/results/types.ts';
import { LogAnalyticsAdapter } from '../../src/sources/loganalytics/adapter.ts';
import { MAX_MEMBERS } from '../../src/sources/loganalytics/discovery.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import { type FakeAzure, memberIdOf, startFakeAzure } from '../helpers/azure.ts';
import { memoryAdapter } from '../helpers/periscope.ts';
import { noLimit } from '../helpers/results.ts';
import { ALPHA, BETA, FIXED_WORKSPACE_ID, GAMMA, manyWorkspaces } from '../helpers/workspaces.ts';

const FIELD = 'io.github.coreprocess/configuration';

describe('the field of a request', () => {
    const request = (method: string, field: unknown) => ({
        jsonrpc: '2.0',
        id: 1,
        method,
        params: { _meta: { [FIELD]: field } },
    });

    it('is a value, the mark of a host that is configuring, or absent', () => {
        assert.deepEqual(readRequestedConfiguration(request('tools/list', { value: { version: 1 } })), {
            kind: 'value',
            value: { version: 1 },
        });
        // what the value is, is decided later: a value of null is one, and no configuration
        assert.deepEqual(readRequestedConfiguration(request('tools/list', { value: null })), {
            kind: 'value',
            value: null,
        });
        assert.deepEqual(readRequestedConfiguration(request('tools/call', { configuring: true })), {
            kind: 'configuring',
        });
        for (const body of [
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
            { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { other: 1 } } },
            undefined,
            null,
            'text',
        ]) {
            assert.deepEqual(readRequestedConfiguration(body), { kind: 'none' });
        }
    });

    it('is refused with both members, with neither and in every other form', () => {
        for (const field of [
            {},
            { value: {}, configuring: true },
            { configuring: false },
            { configuring: 'true' },
            { value: {}, more: 1 },
            { Value: {} },
            null,
            true,
            'configuring',
            [],
            [{ configuring: true }],
        ]) {
            const read = readRequestedConfiguration(request('tools/list', field));
            assert.equal(read.kind, 'invalid', JSON.stringify(field));
        }
    });

    it('is not read from the requests that come before a client knows of the extension', () => {
        for (const method of ['initialize', 'server/discover']) {
            assert.deepEqual(readRequestedConfiguration(request(method, { nonsense: true })), { kind: 'none' });
        }
    });

    it('is not allowed in a batch', () => {
        const plain = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
        assert.deepEqual(readRequestedConfiguration([plain, plain]), { kind: 'none' });
        assert.deepEqual(readRequestedConfiguration([plain, request('tools/list', { configuring: true })]), {
            kind: 'batch',
        });
        assert.deepEqual(readRequestedConfiguration([request('initialize', { value: 1 })]), { kind: 'batch' });
    });
});

describe('the value of a configuration', () => {
    const problemsOf = (value: unknown): string[] => {
        const parsed = parseConfiguration(value);
        assert.equal(parsed.ok, false, JSON.stringify(value)?.slice(0, 200));
        return parsed.ok ? [] : parsed.problems;
    };
    const group = (overrides: Record<string, unknown>) => ({
        version: 1,
        groups: [{ name: 'ops', description: '', entries: [], ...overrides }],
    });
    const manyNames = (count: number): string[] => Array.from({ length: count }, (_, index) => `source-${index}`);

    it('is a version and groups of entries, and comes back in a normal form', () => {
        const parsed = parseConfiguration({
            version: 1,
            groups: [
                {
                    name: 'ops',
                    description: '  Logs of\n\tthe shop  ',
                    entries: [
                        { source: 'orders' },
                        { source: 'all-logs', members: 'all' },
                        { source: 'some-logs', members: ['/b', '/a', '/b'] },
                    ],
                },
                { name: 'empty', entries: [] },
            ],
        });
        assert.deepEqual(parsed, {
            ok: true,
            configuration: {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: 'Logs of the shop',
                        entries: [
                            { source: 'orders' },
                            { source: 'all-logs', members: 'all' },
                            { source: 'some-logs', members: ['/b', '/a'] },
                        ],
                    },
                    { name: 'empty', description: '', entries: [] },
                ],
            },
        });
        assert.deepEqual(parseConfiguration({ version: 1, groups: [] }), {
            ok: true,
            configuration: { version: 1, groups: [] },
        });
    });

    it('takes a rule for a group: every source, or the ones of some types, but the ones it leaves out', () => {
        const ruleOf = (all: unknown) => {
            const parsed = parseConfiguration(group({ all }));
            assert.equal(parsed.ok, true, JSON.stringify(all));
            return parsed.ok ? parsed.configuration.groups[0]?.all : undefined;
        };
        assert.deepEqual(ruleOf({}), { except: [] });
        assert.deepEqual(ruleOf({ types: ['redis', 'blob', 'redis'], except: ['b', 'a', 'b'] }), {
            types: ['redis', 'blob'],
            except: ['b', 'a'],
        });
        assert.deepEqual(ruleOf({ exceptTypes: ['loganalytics'] }), { exceptTypes: ['loganalytics'], except: [] });
        // a type the server does not know is said when the configuration is checked; here it only reads like one
        assert.deepEqual(ruleOf({ types: ['later'] }), { types: ['later'], except: [] });
        // a group without a rule has none in its normal form
        const plain = parseConfiguration(group({}));
        assert.equal(plain.ok && 'all' in (plain.configuration.groups[0] ?? {}), false);

        assert.deepEqual(ruleOf({ labels: ['logs', 'logs'], types: ['redis'] }), {
            types: ['redis'],
            labels: ['logs'],
            except: [],
        });
        assert.deepEqual(ruleOf({ exceptLabels: ['logs'] }), { exceptLabels: ['logs'], except: [] });
        // a rule says which sources to take or which not to, never both
        for (const all of [
            { types: ['redis'], exceptTypes: ['blob'] },
            { labels: ['logs'], exceptTypes: ['blob'] },
            { types: ['redis'], exceptLabels: ['logs'] },
            { labels: ['logs'], exceptLabels: ['shop'] },
        ]) {
            assert.match(problemsOf(group({ all }))[0] ?? '', /^groups\[0]\.all: says both which sources to take/);
        }
        assert.match(problemsOf(group({ all: { labels: [] } }))[0] ?? '', /^groups\[0]\.all\.labels: names no label/);
        assert.match(
            problemsOf(group({ all: { labels: ['Not A Label'] } }))[0] ?? '',
            /^groups\[0]\.all\.labels\[0]: /
        );
        assert.match(problemsOf(group({ all: { types: [] } }))[0] ?? '', /^groups\[0]\.all\.types: names no type/);
        assert.match(problemsOf(group({ all: { types: ['Redis!'] } }))[0] ?? '', /^groups\[0]\.all\.types\[0]: /);
        assert.match(problemsOf(group({ all: { except: ['Not A Name'] } }))[0] ?? '', /^groups\[0]\.all\.except\[0]: /);
        for (const all of [true, 'all', [], { members: 'all' }, { types: 'redis' }, { except: 'orders' }]) {
            problemsOf(group({ all }));
        }
        assert.equal(parseConfiguration(group({ all: { except: manyNames(MAX_EXCEPTIONS_PER_RULE) } })).ok, true);
        problemsOf(group({ all: { except: manyNames(MAX_EXCEPTIONS_PER_RULE + 1) } }));
    });

    it('is refused in any other form, with what is wrong and where', () => {
        for (const value of [null, undefined, 'text', 7, [], {}, { version: 1 }, { groups: [] }]) problemsOf(value);
        assert.match(problemsOf({ version: 2, groups: [] })[0] ?? '', /^version: /);
        assert.match(problemsOf({ version: '1', groups: [] })[0] ?? '', /^version: /);
        // nothing is carried along that this server does not know
        problemsOf({ version: 1, groups: [], roles: ['admin'] });
        problemsOf(group({ tool: 'x' }));
        problemsOf(group({ entries: [{ source: 'orders', member: '/a' }] }));
        assert.match(
            problemsOf(group({ entries: [{ source: 'orders' }, { source: 'Orders!' }] }))[0] ?? '',
            /^groups\[0]\.entries\[1]\.source: /
        );
        assert.match(problemsOf(group({ entries: [{ source: 'a' }, { source: 'a' }] }))[0] ?? '', /twice/);
    });

    it('says what a member id has to look like, and which one does not', () => {
        const members = (value: unknown): string[] =>
            problemsOf(group({ entries: [{ source: 'logs', members: value }] }));
        const at = (index: number): string => `^groups\\[0]\\.entries\\[0]\\.members\\[${index}]: `;
        const rule = 'a member id is the id its source lists for the member .* 1 to 1024 characters without blanks';
        // what is neither "all" nor a list
        for (const value of ['some', 'ALL', null, 7, { ids: ['/a'] }]) {
            assert.deepEqual(members(value), [
                'groups[0].entries[0].members: must be "all" for the whole source, or a list of 1 to 1000 member ids',
            ]);
        }
        // a list of the wrong length
        assert.match(members([])[0] ?? '', /^groups\[0]\.entries\[0]\.members: names no member; must be "all"/);
        const tooMany = Array.from({ length: 1001 }, (_, index) => `/m${index}`);
        assert.match(members(tooMany)[0] ?? '', /members: names more than 1000 members; must be "all"/);
        // an id that is none: the answer names it and the rule it broke
        for (const [ids, index, broken] of [
            [['with blank'], 0, 'holds a blank or a control character'],
            [['/ok', 'line\nbreak'], 1, 'holds a blank or a control character'],
            [['/ok', '/ok2', 'null\u0000'], 2, 'holds a blank or a control character'],
            [[7], 0, 'must be a string'],
            [['/ok', { id: '/a' }], 1, 'must be a string'],
            [[''], 0, 'must not be empty'],
            [['x'.repeat(1025)], 0, 'is longer than 1024 characters'],
        ] as const) {
            const [problem, ...more] = members(ids);
            assert.match(problem ?? '', new RegExp(`${at(index)}${broken}: ${rule}`));
            assert.deepEqual(more, []);
            assert.doesNotMatch(problem ?? '', /Invalid input/);
        }
        // several wrong ids are named one by one
        assert.equal(members(['a b', '/ok', 7]).length, 2);
    });

    it('takes a group only by a name a tool can have and no tool of Periscope has', () => {
        for (const name of ['Ops', 'with blank', '', 'a'.repeat(65), 'a/b', 'ops\n', 'ops"', 7, null]) {
            problemsOf(group({ name }));
        }
        for (const name of [...Object.values(RESULT_TOOLS), ...Object.values(CONFIGURATION_TOOLS)]) {
            assert.match(problemsOf(group({ name }))[0] ?? '', /tool of Periscope/, name);
        }
        const twice = { version: 1, groups: [group({}).groups[0], group({}).groups[0]] };
        assert.match(problemsOf(twice)[0] ?? '', /^groups\[1]\.name: there are two groups named 'ops'$/);
        assert.equal(parseConfiguration(group({ name: 'a-b_c9' })).ok, true);
    });

    it('keeps a description to one line of limited length without control characters', () => {
        problemsOf(group({ description: 'x'.repeat(501) }));
        problemsOf(group({ description: 'bell\u0007' }));
        problemsOf(group({ description: 'escape\u001b[31m' }));
        problemsOf(group({ description: 'separator\u2028' }));
        problemsOf(group({ description: 7 }));
        assert.equal(parseConfiguration(group({ description: 'x'.repeat(500) })).ok, true);
    });

    it('keeps to its limits', () => {
        const groups = (count: number) => ({
            version: 1,
            groups: Array.from({ length: count }, (_, index) => ({ name: `g${index}`, entries: [] })),
        });
        assert.equal(parseConfiguration(groups(100)).ok, true);
        problemsOf(groups(101));
        const entries = (count: number) =>
            group({ entries: Array.from({ length: count }, (_, index) => ({ source: `s${index}` })) });
        assert.equal(parseConfiguration(entries(200)).ok, true);
        problemsOf(entries(201));
        const members = (count: number) =>
            group({
                entries: [{ source: 'logs', members: Array.from({ length: count }, (_, index) => `/m${index}`) }],
            });
        assert.equal(parseConfiguration(members(1000)).ok, true);
        problemsOf(members(1001));
        // the size counts before anything else is read
        const large = { version: 1, groups: [], padding: 'x'.repeat(MAX_CONFIGURATION_BYTES) };
        assert.deepEqual(problemsOf(large), [`The configuration is larger than ${MAX_CONFIGURATION_BYTES} bytes`]);
        // 256,000 bytes, the most a host stores: a value of exactly that size is read, one byte more is not
        assert.equal(MAX_CONFIGURATION_BYTES, 256_000);
        const sized = (bytes: number) => {
            const empty = Buffer.byteLength(JSON.stringify({ version: 1, groups: [], padding: '' }));
            return { version: 1, groups: [], padding: 'x'.repeat(bytes - empty) };
        };
        assert.match(problemsOf(sized(MAX_CONFIGURATION_BYTES + 1)).join(), /larger than 256000 bytes/);
        assert.doesNotMatch(problemsOf(sized(MAX_CONFIGURATION_BYTES)).join(), /larger than/);
        // however much is wrong, the answer stays short
        const wrong = { version: 1, groups: Array.from({ length: 100 }, () => ({ name: 'Bad Name', entries: [] })) };
        assert.equal(problemsOf(wrong).length, 20);
    });
});

describe('a configuration applied to the sources of a caller', () => {
    let azure: FakeAzure;
    let registry: SourceRegistry;
    let all: SourceConfig[];

    const sources = (endpoint: string): SourceConfig[] => {
        const env: Record<string, string> = {};
        const add = (index: number, keys: Record<string, string>): void => {
            for (const [key, value] of Object.entries(keys)) env[`PERISCOPE_SOURCE_${index}_${key}`] = value;
        };
        add(0, {
            NAME: 'orders',
            TYPE: 'redis',
            HOST: 'localhost',
            DESCRIPTION: 'Orders of the shop',
            LABELS: 'shop, cache',
        });
        add(1, { NAME: 'finance', TYPE: 'redis', HOST: 'localhost', ROLES: 'Periscope.Finance' });
        add(2, { NAME: 'fixed-logs', TYPE: 'loganalytics', WORKSPACE_ID: FIXED_WORKSPACE_ID, ENDPOINT: endpoint });
        add(3, {
            NAME: 'all-logs',
            TYPE: 'loganalytics',
            DISCOVER: 'true',
            DISCOVER_ENDPOINT: endpoint,
            ENDPOINT: endpoint,
        });
        return parseSources({ PERISCOPE_SOURCE_N: '4', ...env }, { maxQueryDurationMs: 60_000, maxResultBytes: 1024 });
    };

    before(async () => {
        azure = await startFakeAzure([ALPHA, BETA]);
        all = sources(azure.url);
        registry = new SourceRegistry(all, nullLoggers().log, (config) =>
            config.type === 'loganalytics'
                ? new LogAnalyticsAdapter(config, {
                      tokenProvider: async () => 'query',
                      discoveryTokenProvider: async () => 'arm',
                  })
                : memoryAdapter(config)
        );
    });

    after(async () => {
        await registry.closeAll();
        await azure.close();
    });

    const configured = (entries: Configuration['groups'][number]['entries'], name = 'ops'): Configuration => ({
        version: 1,
        groups: [{ name, description: '', entries }],
    });
    const ruled = (rule: GroupRule, entries: Configuration['groups'][number]['entries'] = []): Configuration => ({
        version: 1,
        groups: [{ name: 'ops', description: '', entries, all: rule }],
    });
    const withoutFinance = (): SourceConfig[] => all.filter((source) => source.name !== 'finance');
    const entriesOf = (configuration: Configuration, usable = all) =>
        resolveGroups(configuration, registry, usable).map((group) =>
            group.entries.map((entry) => [entry.source.name, entry.members])
        );

    it('keeps the entries that exist, that the caller may use and that take the source for what it is', () => {
        const configuration = configured([
            { source: 'orders' },
            { source: 'finance' },
            { source: 'gone' },
            { source: 'fixed-logs' },
            { source: 'all-logs', members: 'all' },
        ]);
        assert.deepEqual(entriesOf(configuration), [
            [
                ['orders', undefined],
                ['finance', undefined],
                ['fixed-logs', undefined],
                ['all-logs', 'all'],
            ],
        ]);
        // roles come first: a source the caller may not use is in no group, whatever the configuration says
        assert.deepEqual(entriesOf(configuration, withoutFinance()), [
            [
                ['orders', undefined],
                ['fixed-logs', undefined],
                ['all-logs', 'all'],
            ],
        ]);
        assert.deepEqual(entriesOf(configuration, []), [[]]);
        // a discovering source without members and a fixed one with members are left out: neither is widened
        assert.deepEqual(
            entriesOf(
                configured([
                    { source: 'all-logs' },
                    { source: 'orders', members: 'all' },
                    { source: 'fixed-logs', members: ['x'] },
                ])
            ),
            [[]]
        );
    });

    it('asks no source anything to form the groups', () => {
        const before = azure.graphRequests.length;
        resolveGroups(configured([{ source: 'all-logs', members: [memberIdOf(ALPHA)] }]), registry, all);
        resolveGroups(ruled({ except: [] }), registry, all);
        assert.equal(azure.graphRequests.length, before);
    });

    it('takes by the rule of a group every source that fits, also one that is added later', () => {
        assert.deepEqual(entriesOf(ruled({ except: [] })), [
            [
                ['orders', undefined],
                ['finance', undefined],
                ['fixed-logs', undefined],
                // a discovering source is taken as a whole
                ['all-logs', 'all'],
            ],
        ]);
        assert.deepEqual(entriesOf(ruled({ types: ['loganalytics'], except: [] })), [
            [
                ['fixed-logs', undefined],
                ['all-logs', 'all'],
            ],
        ]);
        assert.deepEqual(entriesOf(ruled({ exceptTypes: ['loganalytics'], except: ['orders', 'gone'] })), [
            [['finance', undefined]],
        ]);
        assert.deepEqual(entriesOf(ruled({ types: ['blob'], except: [] })), [[]]);
        // a label says what a source is whatever its type: it takes a source beside the types, and leaves one out
        assert.deepEqual(entriesOf(ruled({ types: ['loganalytics'], labels: ['shop'], except: [] })), [
            [
                ['orders', undefined],
                ['fixed-logs', undefined],
                ['all-logs', 'all'],
            ],
        ]);
        assert.deepEqual(entriesOf(ruled({ labels: ['cache', 'nobody'], except: [] })), [[['orders', undefined]]]);
        assert.deepEqual(entriesOf(ruled({ labels: ['nobody'], except: [] })), [[]]);
        assert.deepEqual(entriesOf(ruled({ exceptTypes: ['loganalytics'], exceptLabels: ['shop'], except: [] })), [
            [['finance', undefined]],
        ]);
        assert.deepEqual(entriesOf(ruled({ exceptLabels: ['shop'], except: ['all-logs'] })), [
            [
                ['finance', undefined],
                ['fixed-logs', undefined],
            ],
        ]);
        // roles come first here, too: a rule takes only what the caller may use
        assert.deepEqual(entriesOf(ruled({ types: ['redis'], except: [] }), withoutFinance()), [
            [['orders', undefined]],
        ]);

        // an entry decides for its source: named first and as it is named, also where it is left out
        const alpha = memberIdOf(ALPHA);
        assert.deepEqual(
            entriesOf(ruled({ types: ['loganalytics'], except: [] }, [{ source: 'all-logs', members: [alpha] }])),
            [
                [
                    ['all-logs', [alpha]],
                    ['fixed-logs', undefined],
                ],
            ]
        );
        assert.deepEqual(entriesOf(ruled({ types: ['loganalytics'], except: [] }, [{ source: 'all-logs' }])), [
            [['fixed-logs', undefined]],
        ]);

        // a source the server gets later joins without a change to the configuration, one that goes leaves
        const [later] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'cache',
                PERISCOPE_SOURCE_0_TYPE: 'redis',
                PERISCOPE_SOURCE_0_HOST: 'localhost',
            },
            { maxQueryDurationMs: 60_000, maxResultBytes: 1024 }
        );
        assert.ok(later);
        const redis = ruled({ types: ['redis'], except: [] });
        assert.deepEqual(entriesOf(redis, [...all, later]), [
            [
                ['orders', undefined],
                ['finance', undefined],
                ['cache', undefined],
            ],
        ]);
        assert.deepEqual(entriesOf(redis, [later]), [[['cache', undefined]]]);
    });

    it('reaches the workspaces a group covers by their IDs and by nothing else', async () => {
        const everyName = [
            FIXED_WORKSPACE_ID,
            ALPHA.workspaceId,
            memberIdOf(ALPHA),
            BETA.workspaceId,
            memberIdOf(BETA),
            memberIdOf(GAMMA),
            'alpha',
        ];
        /** Which of the names a group covers. */
        const reach = async (configuration: Configuration): Promise<string[]> => {
            const [group] = resolveGroups(configuration, registry, all);
            assert.ok(group);
            const uncovered = uncoveredBy(registry, group, 'loganalytics', noLimit);
            const covered: string[] = [];
            for (const name of everyName) if ((await uncovered([name])) === undefined) covered.push(name);
            return covered;
        };
        assert.deepEqual(await reach(configured([{ source: 'orders' }])), []);
        assert.deepEqual(await reach(configured([{ source: 'fixed-logs' }])), [FIXED_WORKSPACE_ID]);
        assert.deepEqual(await reach(configured([{ source: 'all-logs', members: [memberIdOf(ALPHA)] }])), [
            ALPHA.workspaceId,
            memberIdOf(ALPHA),
        ]);
        // a member that is not found (any more) is not reached, and neither is a name: only IDs say which one is meant
        const gone = memberIdOf(GAMMA);
        assert.deepEqual(
            await reach(
                configured([{ source: 'fixed-logs' }, { source: 'all-logs', members: [memberIdOf(BETA), gone] }])
            ),
            [FIXED_WORKSPACE_ID, BETA.workspaceId, memberIdOf(BETA)]
        );
        assert.deepEqual(await reach(configured([{ source: 'all-logs', members: 'all' }])), [
            ALPHA.workspaceId,
            memberIdOf(ALPHA),
            BETA.workspaceId,
            memberIdOf(BETA),
        ]);
        // it answers with the first name outside, and with nothing for no names at all
        const [group] = resolveGroups(configured([{ source: 'fixed-logs' }]), registry, all);
        assert.ok(group);
        const uncovered = uncoveredBy(registry, group, 'loganalytics', noLimit);
        assert.equal(await uncovered([FIXED_WORKSPACE_ID, BETA.workspaceId, ALPHA.workspaceId]), BETA.workspaceId);
        assert.equal(await uncovered([]), undefined);
    });

    it('covers a result whose query could have run through one of its groups', async () => {
        const result = (source: string, scope: ResultScope | undefined): Manifest =>
            ({ source, ...(scope ? { scope } : {}) }) as Manifest;
        const covers = (configuration: Configuration, manifest: Manifest, usable = all): Promise<boolean> =>
            coversResult(registry, resolveGroups(configuration, registry, usable), manifest, noLimit);
        const alpha = memberIdOf(ALPHA);
        const beta = memberIdOf(BETA);

        const fixed = configured([{ source: 'orders' }, { source: 'fixed-logs' }]);
        assert.equal(await covers(fixed, result('orders', { named: [] })), true);
        assert.equal(await covers(fixed, result('finance', { named: [] })), false);
        assert.equal(await covers(configured([]), result('orders', { named: [] })), false);
        assert.equal(await covers({ version: 1, groups: [] }, result('orders', { named: [] })), false);
        // a result from before results had a scope is covered by no configuration
        assert.equal(await covers(fixed, result('orders', undefined)), false);
        // a source the caller may not use covers nothing
        assert.equal(await covers(configured([{ source: 'finance' }]), result('finance', { named: [] })), true);
        assert.equal(
            await covers(configured([{ source: 'finance' }]), result('finance', { named: [] }), withoutFinance()),
            false
        );

        // what the query named has to be covered by the same group
        assert.equal(await covers(fixed, result('fixed-logs', { named: [ALPHA.workspaceId] })), false);
        assert.equal(await covers(fixed, result('fixed-logs', { named: 'unrestricted' })), false);
        const both = configured([{ source: 'fixed-logs' }, { source: 'all-logs', members: [alpha] }]);
        assert.equal(await covers(both, result('fixed-logs', { named: [ALPHA.workspaceId] })), true);
        assert.equal(await covers(both, result('fixed-logs', { named: [alpha, BETA.workspaceId] })), false);
        const apart: Configuration = {
            version: 1,
            groups: [
                { name: 'one', description: '', entries: [{ source: 'fixed-logs' }] },
                { name: 'two', description: '', entries: [{ source: 'all-logs', members: [alpha] }] },
            ],
        };
        assert.equal(await covers(apart, result('fixed-logs', { named: [ALPHA.workspaceId] })), false);
        assert.equal(await covers(apart, result('all-logs', { member: alpha, named: [] })), true);

        // a member: only the ones the entry names
        const single = configured([{ source: 'all-logs', members: [alpha] }]);
        assert.equal(await covers(single, result('all-logs', { member: alpha, named: [] })), true);
        assert.equal(await covers(single, result('all-logs', { member: beta, named: [] })), false);
        assert.equal(await covers(single, result('all-logs', { named: [] })), false);
        assert.equal(await covers(single, result('all-logs', { member: alpha, named: [BETA.workspaceId] })), false);
        assert.equal(await covers(single, result('all-logs', { member: alpha, named: 'unrestricted' })), false);
        assert.equal(await covers(fixed, result('fixed-logs', { member: alpha, named: [] })), false);

        // an unrestricted result only through an entry that holds the source as a whole
        const whole = configured([{ source: 'all-logs', members: 'all' }]);
        assert.equal(await covers(whole, result('all-logs', { member: beta, named: 'unrestricted' })), true);
        assert.equal(await covers(whole, result('all-logs', { member: beta, named: ['anything'] })), true);
        assert.equal(await covers(whole, result('fixed-logs', { named: 'unrestricted' })), false);

        // a rule covers what the entries it stands for would cover: a discovering source as a whole
        const byRule = ruled({ types: ['loganalytics'], except: [] });
        assert.equal(await covers(byRule, result('all-logs', { member: beta, named: 'unrestricted' })), true);
        assert.equal(await covers(byRule, result('fixed-logs', { named: [ALPHA.workspaceId] })), true);
        assert.equal(await covers(byRule, result('fixed-logs', { named: 'unrestricted' })), false);
        assert.equal(await covers(byRule, result('orders', { named: [] })), false);
        const leftOut = ruled({ except: ['all-logs'] });
        assert.equal(await covers(leftOut, result('all-logs', { member: beta, named: [] })), false);
        assert.equal(await covers(leftOut, result('orders', { named: [] })), true);
    });

    it('tells the page what can be chosen and what the stored configuration names that is gone', async () => {
        const none = await describeOptions(registry, withoutFinance(), null, noLimit);
        assert.deepEqual(none.stored, { state: 'none' });
        assert.deepEqual(
            none.sources.map((source) => [source.name, source.type, source.discovers, source.description]),
            [
                ['orders', 'redis', false, 'Orders of the shop'],
                ['fixed-logs', 'loganalytics', false, ''],
                ['all-logs', 'loganalytics', true, ''],
            ]
        );
        const logs = none.sources.find((source) => source.name === 'all-logs');
        assert.deepEqual(
            logs?.members?.map((member) => [member.id, member.name]),
            [
                [memberIdOf(ALPHA), 'alpha'],
                [memberIdOf(BETA), 'beta'],
            ]
        );
        assert.equal(logs?.truncated, false);
        assert.equal(none.sources[0]?.members, undefined);
        // the types a rule can name are the ones the server knows, whatever sources it has now
        assert.deepEqual(none.types, [...SOURCE_TYPES]);
        assert.deepEqual(
            none.sources.map((source) => source.labels),
            [['shop', 'cache'], [], []]
        );

        const stored = configured([
            { source: 'orders' },
            { source: 'finance' },
            { source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(GAMMA)] },
        ]);
        const readable = await describeOptions(registry, withoutFinance(), stored, noLimit);
        assert.deepEqual(readable.stored, {
            state: 'readable',
            configuration: stored,
            missing: [
                { group: 'ops', source: 'finance' },
                { group: 'ops', source: 'all-logs', member: memberIdOf(GAMMA) },
            ],
        });

        // it answers also for a value it cannot read, so that a person can repair it
        const unreadable = await describeOptions(registry, all, { version: 0, sources: ['orders'] }, noLimit);
        assert.equal(unreadable.stored.state, 'unreadable');
        assert.equal(unreadable.sources.length, 4);
    });

    it('checks a configuration and says in one line what it holds', async () => {
        const accepted = await validateConfiguration(
            registry,
            all,
            {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: ' Shop\nlogs ',
                        entries: [{ source: 'orders' }, { source: 'all-logs', members: 'all' }],
                    },
                    {
                        name: 'audit',
                        entries: [{ source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(BETA)] }],
                    },
                ],
            },
            noLimit
        );
        assert.deepEqual(accepted, {
            ok: true,
            configuration: {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: 'Shop logs',
                        entries: [{ source: 'orders' }, { source: 'all-logs', members: 'all' }],
                    },
                    {
                        name: 'audit',
                        description: '',
                        entries: [{ source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(BETA)] }],
                    },
                ],
            },
            summary: '2 groups, 4 sources',
        });
        const one = await validateConfiguration(registry, all, configured([{ source: 'orders' }]), noLimit);
        assert.equal(one.ok && one.summary, '1 group, 1 source');

        // what cannot be found is left out later and counted here; it does not make the configuration invalid
        const missing = await validateConfiguration(
            registry,
            withoutFinance(),
            configured([
                { source: 'finance' },
                { source: 'gone' },
                { source: 'all-logs', members: [memberIdOf(GAMMA)] },
            ]),
            noLimit
        );
        assert.equal(missing.ok && missing.summary, '1 group, 3 sources, 3 of them not found');

        // what is wrong in itself is said with its place
        const wrongKind = await validateConfiguration(
            registry,
            all,
            configured([{ source: 'orders' }, { source: 'all-logs' }, { source: 'fixed-logs', members: 'all' }]),
            noLimit
        );
        assert.equal(wrongKind.ok, false);
        assert.match(
            (!wrongKind.ok && wrongKind.problems[0]) || '',
            /^groups\[0]\.entries\[1]: 'all-logs' discovers its members/
        );
        assert.match(
            (!wrongKind.ok && wrongKind.problems[1]) || '',
            /^groups\[0]\.entries\[2]\.members: 'fixed-logs' is one source/
        );
        const malformed = await validateConfiguration(
            registry,
            all,
            { version: 1, groups: [{ name: 'Ops' }] },
            noLimit
        );
        assert.equal(malformed.ok, false);
    });

    it('says of a rule how many sources it takes now, and refuses a type it does not know', async () => {
        const every = await validateConfiguration(registry, all, ruled({ except: [] }), noLimit);
        assert.equal(
            every.ok && every.summary,
            '1 group, 4 sources; 1 group takes sources by a rule, 4 now and the ones added later'
        );
        const mixed = await validateConfiguration(
            registry,
            withoutFinance(),
            {
                version: 1,
                groups: [
                    { name: 'logs', entries: [{ source: 'gone' }], all: { types: ['loganalytics'] } },
                    { name: 'data', entries: [], all: { exceptTypes: ['loganalytics'], except: ['orders'] } },
                    { name: 'named', entries: [{ source: 'orders' }] },
                ],
            },
            noLimit
        );
        assert.equal(
            mixed.ok && mixed.summary,
            '3 groups, 4 sources, 1 of them not found; 2 groups take sources by a rule, 2 now and the ones added later'
        );
        assert.deepEqual(mixed.ok && mixed.configuration.groups[1], {
            name: 'data',
            description: '',
            entries: [],
            all: { exceptTypes: ['loganalytics'], except: ['orders'] },
        });

        const unknown = await validateConfiguration(
            registry,
            all,
            ruled({ exceptTypes: ['loganalytics', 'logs'], except: [] }),
            noLimit
        );
        assert.equal(unknown.ok, false);
        assert.match(
            (!unknown.ok && unknown.problems[0]) || '',
            /^groups\[0]\.all\.exceptTypes\[1]: 'logs' is no type of source; the types are postgres, /
        );
    });

    it('still lets a discovering source be chosen as a whole when its members cannot be listed', async () => {
        const failing = await startFakeAzure([]);
        failing.graphStatus = 403;
        const [source] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'all-logs',
                PERISCOPE_SOURCE_0_TYPE: 'loganalytics',
                PERISCOPE_SOURCE_0_DISCOVER: 'true',
                PERISCOPE_SOURCE_0_DISCOVER_ENDPOINT: failing.url,
            },
            { maxQueryDurationMs: 60_000, maxResultBytes: 1024 }
        );
        assert.ok(source?.type === 'loganalytics');
        const lonely = new SourceRegistry(
            [source],
            nullLoggers().log,
            () => new LogAnalyticsAdapter(source, { discoveryTokenProvider: async () => 'arm' })
        );
        try {
            const stored = configured([{ source: 'all-logs', members: [memberIdOf(ALPHA)] }]);
            const options = await describeOptions(lonely, [source], stored, noLimit);
            assert.deepEqual(options.sources[0]?.members, []);
            assert.match(options.sources[0]?.error ?? '', /could not be listed/);
            // where the members are not known, none counts as gone
            assert.deepEqual(options.stored.state === 'readable' && options.stored.missing, []);
            const whole = await validateConfiguration(
                lonely,
                [source],
                configured([{ source: 'all-logs', members: 'all' }]),
                noLimit
            );
            assert.equal(whole.ok && whole.summary, '1 group, 1 source');
        } finally {
            await lonely.closeAll();
            await failing.close();
        }
    });

    it('keeps what can be chosen within the size a host takes, by cutting every list of members alike', () => {
        const member = (source: number, index: number) => ({
            id: `/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg-${source}/providers/microsoft.operationalinsights/workspaces/w${String(index).padStart(4, '0')}`,
            name: `w${String(index).padStart(4, '0')}`,
            description: `Log Analytics workspace w${index}, workspace ID 00000000-0000-0000-0000-000000000000, resource group rg-${source}, westeurope`,
        });
        const sources = Array.from({ length: 30 }, (_, source) => ({
            name: `logs-${source}`,
            type: 'loganalytics',
            description: '',
            labels: [],
            discovers: true,
            members: Array.from({ length: source === 0 ? 10 : 1000 }, (_, index) => member(source, index)),
            truncated: false,
        }));
        const named = member(3, 999).id;
        const stored = configured([{ source: 'logs-3', members: [named] }]);
        const options: ConfigurationOptions = {
            sources,
            types: ['loganalytics'],
            stored: { state: 'readable', configuration: stored, missing: [] },
        };
        const sizeOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
        assert.ok(sizeOf(options) > 2 * MAX_OPTIONS_BYTES);

        const cut = fitted(options);
        assert.ok(sizeOf(cut) <= MAX_OPTIONS_BYTES);
        // nearly all of the room is used
        assert.ok(sizeOf(cut) > MAX_OPTIONS_BYTES * 0.95);
        const lengths = cut.sources.map((source) => source.members?.length ?? 0);
        const longest = Math.max(...lengths);
        assert.ok(longest > 300 && longest < 1000, `${longest} members`);
        // a short list stays whole, every long one has the same length and says that it was cut
        assert.deepEqual([lengths[0], cut.sources[0]?.truncated], [10, false]);
        for (const source of cut.sources.slice(1)) {
            assert.equal(source.truncated, true, source.name);
            assert.ok(source.members?.length === longest || source.members?.length === longest - 1, source.name);
        }
        // the member the stored configuration names is still there, though it was the last of its list
        assert.ok(cut.sources[3]?.members?.some((one) => one.id === named));
        assert.deepEqual(cut.stored, options.stored);

        // what fits is not touched
        const small: ConfigurationOptions = { sources: sources.slice(0, 5), types: [], stored: { state: 'none' } };
        assert.equal(fitted(small), small);
        assert.match(
            optionsSummary(cut),
            /^30 sources can be chosen, 30 of them with members \(\d+ members listed, 29 lists cut off\); /
        );
    });

    it('answers in time for a host when Resource Graph is slow: the source without its members', async () => {
        // a host gives a step of the page 45 seconds; the tools stop well before, and answer with what they have
        assert.ok(CONFIGURATION_TOOL_TIMEOUT_MS <= 35_000);
        const slow = await startFakeAzure(manyWorkspaces(3));
        slow.graphDelayMs = 3000;
        const [source] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'all-logs',
                PERISCOPE_SOURCE_0_TYPE: 'loganalytics',
                PERISCOPE_SOURCE_0_DISCOVER: 'true',
                PERISCOPE_SOURCE_0_DISCOVER_ENDPOINT: slow.url,
            },
            { maxQueryDurationMs: 60_000, maxResultBytes: 1024 }
        );
        assert.ok(source?.type === 'loganalytics');
        const lonely = new SourceRegistry(
            [source],
            nullLoggers().log,
            () => new LogAnalyticsAdapter(source, { discoveryTokenProvider: async () => 'arm' })
        );
        try {
            const stored = configured([{ source: 'all-logs', members: [memberIdOf(ALPHA)] }]);
            const started = Date.now();
            const options = await describeOptions(lonely, [source], stored, AbortSignal.timeout(300));
            const validated = await validateConfiguration(lonely, [source], stored, AbortSignal.timeout(300));
            // both answered at their limit, not when Resource Graph did
            assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
            assert.equal(options.sources[0]?.discovers, true);
            assert.deepEqual(options.sources[0]?.members, []);
            assert.ok(options.sources[0]?.error);
            assert.deepEqual(options.stored.state === 'readable' && options.stored.missing, []);
            assert.equal(validated.ok && validated.summary, '1 group, 1 source');
        } finally {
            await lonely.closeAll();
            await slow.close();
        }
    });
});

/** A registry of Log Analytics sources: `fixed-logs` is one workspace, every other name discovers at its address. */
const logSources = (discovering: Record<string, string>): { all: SourceConfig[]; registry: SourceRegistry } => {
    const env: Record<string, string> = {
        PERISCOPE_SOURCE_0_NAME: 'fixed-logs',
        PERISCOPE_SOURCE_0_TYPE: 'loganalytics',
        PERISCOPE_SOURCE_0_WORKSPACE_ID: FIXED_WORKSPACE_ID,
    };
    for (const [index, [name, endpoint]] of Object.entries(discovering).entries()) {
        const prefix = `PERISCOPE_SOURCE_${index + 1}_`;
        Object.assign(env, {
            [`${prefix}NAME`]: name,
            [`${prefix}TYPE`]: 'loganalytics',
            [`${prefix}DISCOVER`]: 'true',
            [`${prefix}DISCOVER_ENDPOINT`]: endpoint,
        });
    }
    const all = parseSources(
        { PERISCOPE_SOURCE_N: String(Object.keys(discovering).length + 1), ...env },
        { maxQueryDurationMs: 60_000, maxResultBytes: 1024 }
    );
    const registry = new SourceRegistry(all, nullLoggers().log, (config) => {
        assert.ok(config.type === 'loganalytics');
        return new LogAnalyticsAdapter(config, {
            tokenProvider: async () => 'query',
            discoveryTokenProvider: async () => 'arm',
        });
    });
    return { all, registry };
};

describe('a configuration that names members beyond the list of their source', () => {
    const many = manyWorkspaces(MAX_MEMBERS + 100);
    const beyond = many[MAX_MEMBERS + 50] ?? GAMMA;
    const gone = memberIdOf(GAMMA);
    let azure: FakeAzure;
    let registry: SourceRegistry;
    let all: SourceConfig[];

    before(async () => {
        azure = await startFakeAzure(many);
        ({ all, registry } = logSources({ 'all-logs': azure.url }));
    });

    after(async () => {
        await registry.closeAll();
        await azure.close();
    });

    const chosen: Configuration = {
        version: 1,
        groups: [
            { name: 'ops', description: '', entries: [{ source: 'all-logs', members: [memberIdOf(beyond), gone] }] },
        ],
    };
    const whole: Configuration = {
        version: 1,
        groups: [{ name: 'ops', description: '', entries: [{ source: 'all-logs', members: 'all' }] }],
    };

    it('finds each of them, whatever the size of the list', async () => {
        assert.notEqual(beyond, GAMMA);
        const [group] = resolveGroups(chosen, registry, all);
        const [entry] = group?.entries ?? [];
        assert.ok(group && entry);
        const { members, truncated } = await membersOf(registry, entry, noLimit);
        assert.deepEqual(
            members.map((member) => member.id),
            [memberIdOf(beyond)]
        );
        assert.equal(truncated, false);
        // the group covers the member by its IDs, and a result of it
        const uncovered = uncoveredBy(registry, group, 'loganalytics', noLimit);
        assert.equal(await uncovered([beyond.workspaceId, memberIdOf(beyond)]), undefined);
        assert.equal(await uncovered([beyond.workspaceId, GAMMA.workspaceId]), GAMMA.workspaceId);
        const result = { source: 'all-logs', scope: { member: memberIdOf(beyond), named: [] } } as unknown as Manifest;
        assert.equal(await coversResult(registry, [group], result, noLimit), true);
    });

    it('covers of a source held as a whole only what its list shows, where a query names another member', async () => {
        const [group] = resolveGroups(
            {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: '',
                        entries: [{ source: 'fixed-logs' }, { source: 'all-logs', members: 'all' }],
                    },
                ],
            },
            registry,
            all
        );
        assert.ok(group);
        const uncovered = uncoveredBy(registry, group, 'loganalytics', noLimit);
        assert.equal(await uncovered([many[5]?.workspaceId ?? '']), undefined);
        // nothing is covered by a guess: a query of the fixed source that names it is rejected
        assert.equal(await uncovered([beyond.workspaceId]), beyond.workspaceId);
    });

    it('tells the page that the list is cut off, and still which chosen members are gone', async () => {
        const options = await describeOptions(registry, all, chosen, noLimit);
        const logs = options.sources.find((source) => source.name === 'all-logs');
        assert.equal(logs?.truncated, true);
        // the list, and after it the chosen member beyond it, so that the page can show its name
        assert.equal(logs?.members?.length, MAX_MEMBERS + 1);
        assert.deepEqual(logs?.members?.at(-1), {
            id: memberIdOf(beyond),
            name: `${beyond.subscriptionId}/rg-logs/${beyond.name}`,
            description: `Log Analytics workspace ${beyond.name}, workspace ID ${beyond.workspaceId}, resource group rg-logs, westeurope`,
        });
        assert.deepEqual(options.stored, {
            state: 'readable',
            configuration: chosen,
            missing: [{ group: 'ops', source: 'all-logs', member: gone }],
        });
    });

    it('says so when it checks a configuration that uses the source', async () => {
        const checked = await validateConfiguration(registry, all, chosen, noLimit);
        assert.equal(
            checked.ok && checked.summary,
            "1 group, 2 sources, 1 of them not found; 'all-logs' has more members than its list shows"
        );
        const asWhole = await validateConfiguration(registry, all, whole, noLimit);
        assert.equal(
            asWhole.ok && asWhole.summary,
            "1 group, 1 source; 'all-logs' has more members than its list shows"
        );
        const without = await validateConfiguration(
            registry,
            all,
            { version: 1, groups: [{ name: 'ops', entries: [{ source: 'fixed-logs' }] }] },
            noLimit
        );
        assert.equal(without.ok && without.summary, '1 group, 1 source');
    });
});

describe('groups of which one cannot ask its source', () => {
    let good: FakeAzure;
    let bad: FakeAzure;
    let registry: SourceRegistry;
    let all: SourceConfig[];

    before(async () => {
        good = await startFakeAzure([ALPHA, BETA]);
        bad = await startFakeAzure([GAMMA]);
        bad.graphStatus = 503;
        ({ all, registry } = logSources({ 'good-logs': good.url, 'bad-logs': bad.url }));
    });

    after(async () => {
        await registry.closeAll();
        await good.close();
        await bad.close();
    });

    const alpha = memberIdOf(ALPHA);
    const gamma = memberIdOf(GAMMA);
    const groupOf = (name: string, entries: Configuration['groups'][number]['entries']) => ({
        name,
        description: '',
        entries,
    });
    const badGroup = groupOf('bad', [{ source: 'fixed-logs' }, { source: 'bad-logs', members: [gamma] }]);
    const goodGroup = groupOf('good', [{ source: 'fixed-logs' }, { source: 'good-logs', members: [alpha] }]);
    const resolved = (...groups: Configuration['groups']) => resolveGroups({ version: 1, groups }, registry, all);
    const result = (source: string, scope: ResultScope): Manifest => ({ source, scope }) as Manifest;
    const notListed = /could not be listed/;

    it('do not hide a result that another group covers, in either order', async () => {
        const across = result('fixed-logs', { named: [ALPHA.workspaceId] });
        for (const groups of [resolved(badGroup, goodGroup), resolved(goodGroup, badGroup)]) {
            assert.equal(await coversResult(registry, groups, across, noLimit), true);
            assert.equal(
                await coversResult(registry, groups, result('good-logs', { member: alpha, named: [] }), noLimit),
                true
            );
            // a result nobody can vouch for is not covered: the error says why, and nothing is widened
            const unknown = result('fixed-logs', { named: [GAMMA.workspaceId] });
            await assert.rejects(coversResult(registry, groups, unknown, noLimit), notListed);
            await assert.rejects(
                coversResult(registry, groups, result('fixed-logs', { named: [BETA.workspaceId] }), noLimit),
                notListed
            );
            // what a group can never cover stays a plain no
            assert.equal(
                await coversResult(registry, groups, result('fixed-logs', { named: 'unrestricted' }), noLimit),
                false
            );
            assert.equal(
                await coversResult(registry, groups, result('good-logs', { member: gamma, named: [] }), noLimit),
                false
            );
        }
        assert.equal(await coversResult(registry, resolved(goodGroup), across, noLimit), true);
        await assert.rejects(coversResult(registry, resolved(badGroup), across, noLimit), notListed);
    });

    it('still let a fixed source name its own workspace, and what the sources that answer cover', async () => {
        const [group] = resolved(
            groupOf('mixed', [
                { source: 'fixed-logs' },
                { source: 'bad-logs', members: 'all' },
                { source: 'good-logs', members: [alpha] },
            ])
        );
        assert.ok(group);
        const uncovered = uncoveredBy(registry, group, 'loganalytics', noLimit);
        const asked = bad.graphRequests.length;
        assert.equal(await uncovered([FIXED_WORKSPACE_ID]), undefined);
        assert.equal(await uncovered([]), undefined);
        // the names of fixed sources need no asking, so the source that is down was not asked
        assert.equal(bad.graphRequests.length, asked);
        assert.equal(await uncovered([FIXED_WORKSPACE_ID, ALPHA.workspaceId, alpha]), undefined);
        assert.equal(bad.graphRequests.length, asked);
        // a name that stays open might be one of the source that is down: not covered, and not by a guess
        await assert.rejects(uncovered([BETA.workspaceId]), notListed);
        await assert.rejects(uncovered([FIXED_WORKSPACE_ID, GAMMA.workspaceId]), notListed);
        // without the source that is down, the same name is a plain no
        const [withoutBad] = resolved(goodGroup);
        assert.ok(withoutBad);
        assert.equal(
            await uncoveredBy(registry, withoutBad, 'loganalytics', noLimit)([BETA.workspaceId]),
            BETA.workspaceId
        );
    });
});
