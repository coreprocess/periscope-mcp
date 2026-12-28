import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { parseSources } from '../../src/config/env.ts';
import type { LogAnalyticsSourceConfig } from '../../src/config/sources.ts';
import { PeriscopeError, QueryRejectedError, WireGuardError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { LogAnalyticsAdapter } from '../../src/sources/loganalytics/adapter.ts';
import { MAX_MEMBERS, WorkspaceDiscovery, workspacesOf } from '../../src/sources/loganalytics/discovery.ts';
import {
    ARM_TOKEN,
    type FakeAzure,
    type FakeWorkspace,
    memberIdOf,
    QUERY_TOKEN,
    resourceIdOf,
    startFakeAzure,
} from '../helpers/azure.ts';
import { kustoReads } from '../helpers/kusto-oracle.ts';
import { createResultHarness, noLimit, type ResultHarness, testCaller } from '../helpers/results.ts';
import { ALPHA, anotherWorkspace, BETA, GAMMA, manyWorkspaces } from '../helpers/workspaces.ts';

/** What a group covers, as a source asks for it: the first of the names a query uses that is outside. */
const covering =
    (...covered: string[]) =>
    async (names: string[]): Promise<string | undefined> =>
        names.find((name) => !covered.includes(name));

const row = (workspace: FakeWorkspace) => ({
    id: resourceIdOf(workspace),
    name: workspace.name,
    location: 'westeurope',
    resourceGroup: workspace.resourceGroup,
    subscriptionId: workspace.subscriptionId,
    customerId: workspace.workspaceId,
});

describe('the workspaces Resource Graph lists, as members', () => {
    it('have their resource ID as id, a readable name and their workspace ID as alias', () => {
        const [member] = workspacesOf([row({ ...ALPHA, workspaceId: ALPHA.workspaceId.toUpperCase() })]);
        assert.deepEqual(member, {
            id: memberIdOf(ALPHA),
            name: 'alpha',
            description: `Log Analytics workspace alpha, workspace ID ${ALPHA.workspaceId}, resource group rg-logs, westeurope`,
            aliases: [ALPHA.workspaceId],
            workspaceId: ALPHA.workspaceId,
        });
        // the id is the resource ID in lower case, as a configuration stores it
        assert.equal(member?.id, member?.id.toLowerCase());
    });

    it('get names that are unique: with the resource group, then the subscription, where needed', () => {
        const elsewhere = anotherWorkspace('alpha', 4, 'rg-other');
        const otherSubscription = {
            ...anotherWorkspace('Alpha', 5, 'rg-other'),
            subscriptionId: '00000000-0000-0000-0000-00000000000a',
        };
        const names = workspacesOf([ALPHA, BETA, elsewhere, otherSubscription].map(row)).map((member) => member.name);
        assert.deepEqual(names, [
            'rg-logs/alpha',
            'beta',
            '00000000-0000-0000-0000-000000000000/rg-other/alpha',
            '00000000-0000-0000-0000-00000000000a/rg-other/Alpha',
        ]);
        assert.equal(new Set(names.map((name) => name.toLowerCase())).size, names.length);
    });

    it('leave out what cannot be read in full: nothing is queried by a guess', () => {
        const members = workspacesOf([
            row(ALPHA),
            null,
            'text',
            {},
            { ...row(BETA), customerId: 'not-a-guid' },
            { ...row(BETA), customerId: undefined },
            { ...row(BETA), id: '/subscriptions/x/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/beta' },
            { ...row(BETA), id: `${resourceIdOf(BETA)}/tables/x` },
            { ...row(BETA), name: '' },
            // the same workspace twice counts once
            row(ALPHA),
        ]);
        assert.deepEqual(
            members.map((member) => member.id),
            [memberIdOf(ALPHA)]
        );
    });
});

describe('a log analytics source that discovers its workspaces', () => {
    let azure: FakeAzure;
    let harness: ResultHarness;
    let adapter: LogAnalyticsAdapter;

    const configOf = (keys: Record<string, string> = {}): LogAnalyticsSourceConfig => {
        const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
        const all = {
            NAME: 'logs',
            TYPE: 'loganalytics',
            DISCOVER: 'true',
            DISCOVER_ENDPOINT: azure.url,
            ENDPOINT: azure.url,
            ...keys,
        };
        for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
        const [config] = parseSources(env, { maxQueryDurationMs: 60_000, maxResultBytes: 1024 * 1024 });
        assert.ok(config?.type === 'loganalytics');
        return config;
    };
    const adapterOf = async (keys: Record<string, string> = {}): Promise<LogAnalyticsAdapter> => {
        const created = new LogAnalyticsAdapter(configOf(keys), {
            tokenProvider: async () => QUERY_TOKEN,
            discoveryTokenProvider: async () => ARM_TOKEN,
        });
        await created.init(nullLoggers().log);
        return created;
    };
    const membersOf = async (source: LogAnalyticsAdapter) => {
        const discovery = source.members;
        assert.ok(discovery);
        return discovery.list(noLimit);
    };
    const memberOf = async (workspace: FakeWorkspace) => {
        const { members } = await membersOf(adapter);
        const member = members.find(({ id }) => id === memberIdOf(workspace));
        assert.ok(member);
        return member;
    };

    before(async () => {
        harness = await createResultHarness();
    });

    beforeEach(async () => {
        azure = await startFakeAzure([ALPHA, BETA]);
        adapter = await adapterOf();
    });

    afterEach(async () => {
        mock.timers.reset();
        await adapter.close();
        await azure.close();
    });

    after(() => harness.dispose());

    it('lists them with one fixed query to Resource Graph, with a token of its own', async () => {
        const { members, truncated } = await membersOf(adapter);
        assert.deepEqual(
            members.map((member) => member.name),
            ['alpha', 'beta']
        );
        assert.equal(truncated, false);
        assert.equal(azure.graphRequests.length, 1);
        const [request] = azure.graphRequests;
        assert.equal(request?.path, 'POST /providers/Microsoft.ResourceGraph/resources?api-version=2024-04-01');
        // the token for Resource Manager goes to Resource Graph, the one for the query API to the query API
        assert.equal(request?.authorization, `Bearer ${ARM_TOKEN}`);
        const body = request?.body as { query: string; options: Record<string, unknown>; subscriptions?: unknown };
        assert.match(
            body.query,
            /^resources \| where type =~ 'microsoft\.operationalinsights\/workspaces' \| project /
        );
        assert.deepEqual(body.options, { resultFormat: 'objectArray', $top: MAX_MEMBERS });
        // no scope is sent: what the identity may read decides what is found
        assert.deepEqual(Object.keys(body).sort(), ['options', 'query']);
    });

    it('holds the list for a short while and then reads it again', async () => {
        mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
        await membersOf(adapter);
        await Promise.all([membersOf(adapter), membersOf(adapter)]);
        assert.equal(azure.graphRequests.length, 1);
        azure.workspaces.push(GAMMA);
        mock.timers.setTime(1_000_000 + 59_000);
        assert.equal((await membersOf(adapter)).members.length, 2);
        // a workspace that was added is a member without anyone changing anything
        mock.timers.setTime(1_000_000 + 61_000);
        assert.deepEqual(
            (await membersOf(adapter)).members.map((member) => member.name),
            ['alpha', 'beta', 'gamma']
        );
        assert.equal(azure.graphRequests.length, 2);
    });

    it('asks once for everyone who waits at the same time', async () => {
        await Promise.all([membersOf(adapter), membersOf(adapter), membersOf(adapter)]);
        assert.equal(azure.graphRequests.length, 1);
    });

    it('says when there are more workspaces than it lists', async () => {
        azure.graphSkipToken = 'more';
        assert.equal((await membersOf(adapter)).truncated, true);
    });

    it('does not hold a failure: the next call asks again', async () => {
        azure.graphStatus = 403;
        await assert.rejects(
            membersOf(adapter),
            (error: unknown) =>
                error instanceof PeriscopeError &&
                error.code === 'source_error' &&
                /The workspaces of source 'logs' could not be listed: Resource Graph is not available/.test(
                    error.message
                )
        );
        azure.graphStatus = undefined;
        assert.equal((await membersOf(adapter)).members.length, 2);
        assert.equal(azure.graphRequests.length, 2);
    });

    it('sends its token to the one address of Resource Graph only', async () => {
        const requests: string[] = [];
        const http = {
            fetch: async (url: string | URL) => {
                requests.push(String(url));
                throw new Error('not reached');
            },
            close: async () => undefined,
        };
        for (const endpoint of [
            'https://management.example.com/other',
            'https://management.example.com?x=1',
            'https://management.example.com#',
            'https://user@management.example.com',
            'https://management.example.com/',
        ]) {
            const discovery = new WorkspaceDiscovery({ source: 'logs', endpoint, http, token: async () => ARM_TOKEN });
            await assert.rejects(discovery.list(noLimit), WireGuardError, endpoint);
        }
        assert.deepEqual(requests, []);
    });

    it('finds a member beyond its list by its id, with a second fixed query that names the ids', async () => {
        const many = manyWorkspaces(MAX_MEMBERS + 300);
        azure.workspaces = many;
        const [listed, beyond] = [many[1], many[MAX_MEMBERS + 50]];
        assert.ok(listed && beyond);
        const discovery = adapter.members;
        assert.ok(discovery);
        const list = await discovery.list(noLimit);
        assert.equal(list.members.length, MAX_MEMBERS);
        assert.equal(list.truncated, true);
        assert.equal(
            list.members.some((member) => member.id === memberIdOf(beyond)),
            false
        );

        const wanted = [memberIdOf(beyond), memberIdOf(listed), memberIdOf(GAMMA)];
        const found = await discovery.find(wanted, noLimit);
        // beyond the list nothing says which names are taken, so the name there is the full one
        assert.deepEqual(
            found.map((member) => [member.id, member.name, member.aliases]),
            [
                [memberIdOf(beyond), `${beyond.subscriptionId}/rg-logs/${beyond.name}`, [beyond.workspaceId]],
                [memberIdOf(listed), listed.name, [listed.workspaceId]],
            ]
        );
        assert.equal(azure.graphRequests.length, 2);
        const lookup = azure.graphRequests[1];
        assert.ok(lookup);
        assert.equal(lookup.authorization, `Bearer ${ARM_TOKEN}`);
        assert.equal(
            (lookup.body as { query: string }).query,
            "resources | where type =~ 'microsoft.operationalinsights/workspaces' " +
                `| where id in~ ('${memberIdOf(beyond)}', '${memberIdOf(GAMMA)}') ` +
                '| project id, name, location, resourceGroup, subscriptionId, customerId = tostring(properties.customerId) ' +
                '| order by id asc'
        );
        // what was asked a moment ago is not asked again, also not what was not found
        await discovery.find(wanted, noLimit);
        assert.equal(azure.graphRequests.length, 2);

        // a query for the member runs in its workspace
        const [member] = found;
        const prepared = await adapter.validate('AppTraces | take 1', undefined, {}, { member });
        assert.equal(prepared.member, memberIdOf(beyond));
        await adapter.describe(undefined, undefined, noLimit, member);
        assert.equal(azure.queries.at(-1)?.workspaceId, beyond.workspaceId);

        // many ids are asked for in parts
        const rest = many.slice(MAX_MEMBERS + 100, MAX_MEMBERS + 250).map(memberIdOf);
        assert.equal((await discovery.find(rest, noLimit)).length, 150);
        assert.equal(azure.graphRequests.length, 4);
    });

    it('asks for nothing by id while its list is complete', async () => {
        const discovery = adapter.members;
        assert.ok(discovery);
        const found = await discovery.find([memberIdOf(GAMMA), memberIdOf(BETA)], noLimit);
        assert.deepEqual(
            found.map((member) => member.id),
            [memberIdOf(BETA)]
        );
        assert.equal(azure.graphRequests.length, 1);
    });

    it('puts no id into a query that could change what the query says', async () => {
        azure.workspaces = manyWorkspaces(MAX_MEMBERS + 1);
        const discovery = adapter.members;
        assert.ok(discovery);
        const subscription = '/subscriptions/00000000-0000-0000-0000-000000000000';
        const workspaces = '/providers/microsoft.operationalinsights/workspaces/';
        const prefix = `${subscription}/resourcegroups/rg-logs${workspaces}`;
        const odd = [
            `${prefix}x') or id contains ('`,
            `${prefix}x'`,
            `${prefix}x"`,
            `${prefix}x\\`,
            `${prefix}x\ny`,
            `${prefix}x y`,
            `${prefix}x\u2028`,
            `${prefix}x\u200b`,
            `${prefix}\u00e4`,
            `${prefix}x/tables/y`,
            `${prefix}`,
            `${prefix.toUpperCase()}x`,
            `${subscription}/resourcegroups/rg'x${workspaces}x`,
            `${subscription}/resourcegroups/rg x${workspaces}x`,
            `/subscriptions/x') //${workspaces}x`,
            "') | union resources //",
            'alpha',
            '',
            // in the name of a resource group: letters of any script pass, and nothing that is no letter, digit or
            // one of Azure's signs: quotes of every kind, blanks, and characters that cannot be seen or turn the text
            ...[
                "rg'x",
                'rg"x',
                'rg\\x',
                'rg\u2019x',
                'rg\uff07x',
                'rg\u00a0x',
                'rg\u3000x',
                'rg\u202ex',
                'rg\u202dx',
                'rg\u2066x',
                'rg\u200ex',
                'rg\u200bx',
                'rg\u200dx',
                'rg\u00adx',
                'rg\ufeffx',
                'rg\u2028x',
                'rg\u0085x',
                'rg\u0000x',
                'rg\u007fx',
                'rg\ud83dx',
                'rg\u{1f600}x',
                'rg,x',
                'rg;x',
                'rg|x',
                'rg/x',
                // an id is in lower case, in every script
                'RG-\u00c4',
                'rg-\u00c4',
                'rg-\u0416',
                `rg-${'x'.repeat(90)}`,
            ].map((resourceGroup) => `${subscription}/resourcegroups/${resourceGroup}${workspaces}x`),
        ];
        assert.deepEqual(await discovery.find(odd, noLimit), []);
        for (const id of odd) await assert.rejects(discovery.get(id, noLimit), /has no member/);
        // only the list was asked for
        assert.equal(azure.graphRequests.length, 1);
    });

    it('finds a member beyond its list in a resource group named in any script', async () => {
        // Azure takes letters and digits of every script in the name of a resource group, and - _ . ( )
        const named = [
            '\u00dcbergr\u00f6\u00dfe-Logs',
            '\u65e5\u5fd7-\u8d44\u6e90\u7ec4',
            '\u043b\u043e\u0433\u0438_1',
            '\u0633\u062c\u0644\u0627\u062a',
            'rg-z(prod).logs_1',
            'z\u0301e\u0308',
        ];
        const elsewhere = named.map((resourceGroup, index) =>
            anotherWorkspace(`far${index}`, 900_000 + index, resourceGroup)
        );
        azure.workspaces = [...manyWorkspaces(MAX_MEMBERS), ...elsewhere];
        const discovery = adapter.members;
        assert.ok(discovery);
        const list = await discovery.list(noLimit);
        assert.equal(list.truncated, true);
        const ids = elsewhere.map(memberIdOf);
        for (const id of ids)
            assert.equal(
                list.members.some((member) => member.id === id),
                false,
                id
            );

        const found = await discovery.find(ids, noLimit);
        assert.deepEqual(
            found.map((member) => member.id),
            ids
        );
        assert.deepEqual(
            found.map((member) => member.workspaceId),
            elsewhere.map((workspace) => workspace.workspaceId)
        );
        // each id stands in the query as one string, and the query is the fixed one
        const lookup = azure.graphRequests.at(-1);
        assert.ok(lookup);
        const { query } = lookup.body as { query: string };
        assert.equal(
            query,
            "resources | where type =~ 'microsoft.operationalinsights/workspaces' " +
                `| where id in~ (${ids.map((id) => `'${id}'`).join(', ')}) ` +
                '| project id, name, location, resourceGroup, subscriptionId, customerId = tostring(properties.customerId) ' +
                '| order by id asc'
        );
        const read = kustoReads(query);
        assert.equal(read.valid, true);
        assert.deepEqual(read.literals, ['microsoft.operationalinsights/workspaces', ...ids]);

        // a query for such a member runs in its workspace
        const [member] = found;
        await adapter.describe(undefined, undefined, noLimit, member);
        assert.equal(azure.queries.at(-1)?.workspaceId, elsewhere[0]?.workspaceId);
    });

    it('lets no character into the name of a resource group that Kusto reads as more than text', () => {
        // every character an id may hold there, between quotes as the lookup holds it: one string, saying the same
        const allowed: string[] = [];
        for (let code = 0; code <= 0x10ffff; code++) {
            if (code >= 0xd800 && code <= 0xdfff) continue;
            const character = String.fromCodePoint(code);
            if (/^[\p{L}\p{M}\p{N}._()-]$/u.test(character) && character === character.toLowerCase())
                allowed.push(character);
        }
        assert.ok(allowed.length > 100_000);
        for (let from = 0; from < allowed.length; from += 5000) {
            const text = allowed.slice(from, from + 5000).join('');
            const read = kustoReads(`resources | where id in~ ('${text}', 'x') | project id`);
            assert.equal(read.valid, true, `from U+${allowed[from]?.codePointAt(0)?.toString(16)}`);
            assert.deepEqual(read.literals, [text, 'x']);
        }
    });

    it('follows no redirect: neither of its tokens goes where an answer points to', async () => {
        const elsewhere = await startFakeAzure([ALPHA, BETA, GAMMA]);
        try {
            const beta = await memberOf(BETA);
            azure.redirectTo = elsewhere.url;
            // the list is still held, so the query is what gets redirected
            await assert.rejects(adapter.describe(undefined, undefined, noLimit, beta));
            const prepared = await adapter.validate('AppTraces | take 1', undefined, {}, { member: beta });
            const resultId = await harness.service.start(adapter, prepared, testCaller);
            let { manifest } = await harness.service.snapshot(resultId, 10_000);
            while (manifest.status === 'queued' || manifest.status === 'running') {
                ({ manifest } = await harness.service.snapshot(resultId, 10_000));
            }
            assert.equal(manifest.status, 'failed');
            assert.ok(azure.redirected >= 2);
            assert.deepEqual(elsewhere.queries, []);

            // and the listing, with the token for Resource Manager
            const fresh = await adapterOf();
            const before = azure.redirected;
            await assert.rejects(membersOf(fresh));
            assert.equal(azure.redirected, before + 1);
            await fresh.close();
            assert.deepEqual(elsewhere.graphRequests, []);
        } finally {
            await elsewhere.close();
        }
    });

    it('queries the member a call names, in the workspace Resource Graph gives for it', async () => {
        const beta = await memberOf(BETA);
        const prepared = await adapter.validate('AppTraces | take 1', undefined, {}, { member: beta });
        assert.equal(prepared.member, memberIdOf(BETA));
        assert.deepEqual(prepared.named, []);
        const resultId = await harness.service.start(adapter, prepared, testCaller);
        let { manifest } = await harness.service.snapshot(resultId, 10_000);
        while (manifest.status === 'queued' || manifest.status === 'running') {
            ({ manifest } = await harness.service.snapshot(resultId, 10_000));
        }
        assert.equal(manifest.status, 'succeeded');
        const { rows } = await harness.service.readRows(resultId, 0, 10, undefined);
        assert.deepEqual(rows, [[BETA.workspaceId]]);
        const [query] = azure.queries;
        assert.equal(query?.workspaceId, BETA.workspaceId);
        assert.equal(query?.authorization, `Bearer ${QUERY_TOKEN}`);
        // the result knows where its query ran
        assert.deepEqual(manifest.scope, { member: memberIdOf(BETA), named: [] });
    });

    it('describes a member in its own workspace', async () => {
        const described = await adapter.describe(undefined, undefined, noLimit, await memberOf(ALPHA));
        assert.deepEqual(described.tables, [{ table: `Table_of_${ALPHA.workspaceId}`, rows: 1 }]);
        assert.equal(azure.queries[0]?.workspaceId, ALPHA.workspaceId);
    });

    it('takes no query without a member and none for a member it does not list', async () => {
        await assert.rejects(adapter.validate('AppTraces', undefined, {}), PeriscopeError);
        await assert.rejects(adapter.describe(undefined, undefined, noLimit), PeriscopeError);
        // what a caller says about a member is not believed: only its id counts, and only as the list has it now
        const invented = { ...(await memberOf(ALPHA)), id: memberIdOf(GAMMA) };
        await assert.rejects(adapter.describe(undefined, undefined, noLimit, invented), /has no member/);
        const disguised = { ...(await memberOf(ALPHA)), workspaceId: GAMMA.workspaceId, aliases: [GAMMA.workspaceId] };
        await adapter.describe(undefined, undefined, noLimit, disguised);
        assert.equal(azure.queries.at(-1)?.workspaceId, ALPHA.workspaceId);
        assert.equal(azure.queries.length, 1);
    });

    it('records what a query names besides its own workspace', async () => {
        const target = { member: await memberOf(ALPHA) };
        const named = async (kql: string) => (await adapter.validate(kql, undefined, {}, target)).named;
        assert.deepEqual(await named('AppTraces | take 1'), []);
        assert.deepEqual(await named(`union AppTraces, workspace("${BETA.workspaceId.toUpperCase()}").AppTraces`), [
            BETA.workspaceId,
        ]);
        assert.equal(await named('app("billing").requests'), 'unrestricted');
        assert.equal(await named('let w = "x"; workspace(w).AppTraces'), 'unrestricted');
        assert.equal(await named('print "never closed'), 'unrestricted');
    });

    it('keeps a query to the workspaces of the group it came through', async () => {
        const alpha = await memberOf(ALPHA);
        const uncovered = covering(alpha.id, ...alpha.aliases);
        const beta = await memberOf(BETA);
        const through = (kql: string) => adapter.validate(kql, undefined, {}, { member: beta, uncovered });
        assert.deepEqual((await through(`workspace("${ALPHA.workspaceId}").AppTraces`)).named, [ALPHA.workspaceId]);
        await assert.rejects(through(`workspace("${GAMMA.workspaceId}").AppTraces`), QueryRejectedError);
        await assert.rejects(through('workspace("alpha").AppTraces'), QueryRejectedError);
        await assert.rejects(through('app("billing").requests'), QueryRejectedError);
    });

    it('is never widened by a group: with ALLOW_CROSS_RESOURCE=false it stays in the member', async () => {
        await adapter.close();
        adapter = await adapterOf({ ALLOW_CROSS_RESOURCE: 'false' });
        const alpha = await memberOf(ALPHA);
        const everything = covering(alpha.id, ...alpha.aliases, BETA.workspaceId);
        for (const target of [{ member: alpha }, { member: alpha, uncovered: everything }]) {
            await assert.rejects(
                adapter.validate(`workspace("${BETA.workspaceId}").AppTraces`, undefined, {}, target),
                QueryRejectedError
            );
            assert.deepEqual((await adapter.validate('AppTraces', undefined, {}, target)).named, []);
        }
    });
});

describe('a log analytics source that is one workspace', () => {
    const fixed = (keys: Record<string, string>): LogAnalyticsAdapter => {
        const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
        for (const [key, value] of Object.entries({ NAME: 'logs', TYPE: 'loganalytics', ...keys })) {
            env[`PERISCOPE_SOURCE_0_${key}`] = value;
        }
        const [config] = parseSources(env, { maxQueryDurationMs: 60_000, maxResultBytes: 1024 });
        assert.ok(config?.type === 'loganalytics');
        return new LogAnalyticsAdapter(config, { tokenProvider: async () => QUERY_TOKEN });
    };

    it('has no members and is named by its workspace', async () => {
        const byId = fixed({ WORKSPACE_ID: ALPHA.workspaceId.toUpperCase() });
        assert.equal(byId.members, undefined);
        assert.deepEqual(byId.aliases(), [ALPHA.workspaceId]);
        assert.deepEqual(fixed({ RESOURCE_ID: `${resourceIdOf(BETA)}/` }).aliases(), [memberIdOf(BETA)]);
        // a resource that is no workspace cannot be named by workspace()
        const insights =
            '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg/providers/microsoft.insights/components/app';
        assert.deepEqual(fixed({ RESOURCE_ID: insights }).aliases(), []);
        const [member] = workspacesOf([row(ALPHA)]);
        await assert.rejects(byId.validate('AppTraces', undefined, {}, { member }), /has no members/);
        await byId.close();
    });

    it('records and checks what a query names as a discovering one does', async () => {
        const logs = fixed({ WORKSPACE_ID: ALPHA.workspaceId });
        assert.deepEqual((await logs.validate('AppTraces', undefined, {})).named, []);
        assert.equal((await logs.validate('adx("https://example.com/db").T', undefined, {})).named, 'unrestricted');
        const uncovered = covering(BETA.workspaceId);
        const through = (kql: string) => logs.validate(kql, undefined, {}, { uncovered });
        assert.deepEqual((await through(`workspace('${BETA.workspaceId}').AppTraces`)).named, [BETA.workspaceId]);
        await assert.rejects(through(`workspace('${GAMMA.workspaceId}').AppTraces`), QueryRejectedError);
        await logs.close();
    });
});
