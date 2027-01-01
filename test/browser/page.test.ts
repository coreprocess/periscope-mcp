import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { type Browser, type BrowserType, chromium, type FrameLocator, firefox, type Page, webkit } from 'playwright';
import { RESULT_TOOLS } from '../../src/config/sources.ts';
import { type FakeAzure, memberIdOf, startFakeAzure } from '../helpers/azure.ts';
import { type Carried, startPeriscope, type TestPeriscope } from '../helpers/periscope.ts';
import { ALPHA, BETA, FIXED_WORKSPACE_ID, GAMMA } from '../helpers/workspaces.ts';

/**
 * The configuration page in a browser, as a host shows it: the page as it was built (`pnpm build:page`), fetched
 * from a running Periscope, written into a sandboxed frame by a loader and driven like a person would.
 *
 * The host is made up, in two parts. Its server side is in this file: it does what the extension asks of a host
 * (`docs/configuration-extension.md`) against the Periscope of the test, whose Azure is made up, too. Its browser
 * side is `host/host.js`. The loader and the two policies are the ones a real host uses.
 */

const BROWSERS: Record<string, BrowserType> = { chromium, firefox, webkit };
const wanted = (process.env.PERISCOPE_TEST_BROWSERS ?? 'chromium,firefox').split(',').map((name) => name.trim());

const LOADER_POLICY =
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:";
const hostPolicy = (origin: string): string =>
    `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-src ${origin}/loader.html`;

const CONFIGURING: Carried = { configuring: true };
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_CONFIGURATION_BYTES = 256_000;
const RESULTS = Object.values(RESULT_TOOLS).filter((name) => name !== RESULT_TOOLS.export);

interface Host {
    origin: string;
    /** What the host keeps: the configuration the server accepted last, and its summary. */
    stored: unknown;
    summary: string | undefined;
    /** Set to make the host fail to store the next configuration, with this reason. */
    refusal: string | undefined;
    /** Set to let the host take this long to answer a call of the view, in milliseconds. */
    delayMs: number;
    /** Every tool call the view asked for, by name. */
    calls: string[];
    close(): Promise<void>;
}

const bodyOf = async (request: IncomingMessage): Promise<unknown> => {
    let text = '';
    for await (const chunk of request) text += chunk;
    return JSON.parse(text);
};

const hostFile = (name: string): Promise<string> => readFile(new URL(`./host/${name}`, import.meta.url), 'utf8');

const startHost = async (periscope: TestPeriscope): Promise<Host> => {
    /** The tools the server listed for configuring; the host forwards calls only for these. */
    let listed: string[] = [];
    let validate = '';

    /** Opening the page: list the tools, read the view of the one that says what can be chosen, and call it. */
    const open = async () => {
        const initialized = await periscope.answer('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test-host', version: '0.0.0' },
        });
        const { extensions } = initialized.capabilities as { extensions: Record<string, Record<string, string>> };
        const declared = extensions['io.github.coreprocess/configuration'];
        assert.ok(declared);
        validate = declared.validate ?? '';
        const { result } = await periscope.request('tools/list', {}, CONFIGURING);
        const tools = result?.tools as { name: string; _meta?: { ui?: { resourceUri?: string } } }[];
        listed = tools.map((tool) => tool.name);
        const uri = tools.find((tool) => tool.name === declared.options)?._meta?.ui?.resourceUri;
        assert.ok(uri);
        const read = await periscope.answer('resources/read', { uri }, CONFIGURING);
        const [content] = read.contents as { mimeType: string; text: string }[];
        assert.equal(content?.mimeType, 'text/html;profile=mcp-app');
        assert.ok(content.text.length < MAX_PAGE_BYTES);
        const toolInput = { configuration: host.stored ?? null };
        const called = await periscope.request(
            'tools/call',
            { name: declared.options, arguments: toolInput },
            CONFIGURING
        );
        return { html: content.text, toolInput, toolResult: called.result };
    };

    /** A call of the view: passed on with the mark of a configuring host; what the server accepted is kept. */
    const call = async (name: unknown, args: unknown) => {
        if (typeof name !== 'string' || !listed.includes(name)) {
            return { error: { code: -32602, message: 'This tool is not one of the configuration page' } };
        }
        host.calls.push(name);
        if (host.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, host.delayMs));
        const { result, error } = await periscope.request('tools/call', { name, arguments: args }, CONFIGURING);
        if (!result) return { error: { code: error?.code ?? -32603, message: error?.message ?? 'no answer' } };
        if (name !== validate || result.isError === true) return { result };
        const kept = result.structuredContent as { configuration?: unknown; summary?: unknown } | undefined;
        if (host.refusal !== undefined) return { error: { code: -32000, message: host.refusal } };
        if (kept?.configuration === undefined || typeof kept.summary !== 'string' || kept.summary.length > 200) {
            return { error: { code: -32000, message: 'The server did not return a configuration to keep' } };
        }
        if (Buffer.byteLength(JSON.stringify(kept.configuration)) > MAX_CONFIGURATION_BYTES) {
            return { error: { code: -32000, message: 'The configuration is too large to keep' } };
        }
        host.stored = kept.configuration;
        host.summary = kept.summary;
        return { result };
    };

    const send = (response: ServerResponse, type: string, body: string, policy?: string): void => {
        response.writeHead(200, {
            'content-type': type,
            'cache-control': 'no-store',
            ...(policy ? { 'content-security-policy': policy } : {}),
        });
        response.end(body);
    };

    const server: Server = createServer((request, response) => {
        const serve = async (): Promise<void> => {
            const { pathname } = new URL(request.url ?? '/', host.origin);
            if (pathname === '/')
                return send(response, 'text/html', await hostFile('index.html'), hostPolicy(host.origin));
            if (pathname === '/host.js') return send(response, 'text/javascript', await hostFile('host.js'));
            if (pathname === '/loader.html')
                return send(response, 'text/html', await hostFile('loader.html'), LOADER_POLICY);
            if (pathname === '/open') return send(response, 'application/json', JSON.stringify(await open()));
            if (pathname === '/call' && request.method === 'POST') {
                const { name, arguments: args } = (await bodyOf(request)) as { name?: unknown; arguments?: unknown };
                return send(response, 'application/json', JSON.stringify(await call(name, args)));
            }
            response.writeHead(404).end();
        };
        serve().catch((error: unknown) => {
            response.writeHead(500, { 'content-type': 'text/plain' }).end(String(error));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    const host: Host = {
        origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        stored: undefined,
        summary: undefined,
        refusal: undefined,
        delayMs: 0,
        calls: [],
        close: () =>
            new Promise((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
            }),
    };
    return host;
};

for (const name of wanted) {
    const browserType = BROWSERS[name];
    if (!browserType) throw new Error(`PERISCOPE_TEST_BROWSERS names an unknown browser: ${name}`);

    describe(`the configuration page in ${name}`, () => {
        let azure: FakeAzure;
        let periscope: TestPeriscope;
        let host: Host;
        let browser: Browser;
        let page: Page;
        let view: FrameLocator;
        /** What went wrong in the page or its frame, and every address the browser asked for. */
        const errors: string[] = [];
        const requests: string[] = [];

        before(async () => {
            azure = await startFakeAzure([ALPHA, BETA]);
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '3' };
            const add = (index: number, keys: Record<string, string>): void => {
                for (const [key, value] of Object.entries(keys)) env[`PERISCOPE_SOURCE_${index}_${key}`] = value;
            };
            add(0, {
                NAME: 'orders',
                TYPE: 'redis',
                HOST: 'localhost',
                DESCRIPTION: 'Orders of the shop',
                LABELS: 'shop',
            });
            add(1, { NAME: 'fixed-logs', TYPE: 'loganalytics', WORKSPACE_ID: FIXED_WORKSPACE_ID, ENDPOINT: azure.url });
            add(2, {
                NAME: 'all-logs',
                TYPE: 'loganalytics',
                DISCOVER: 'true',
                DISCOVER_ENDPOINT: azure.url,
                ENDPOINT: azure.url,
            });
            periscope = await startPeriscope(env);
            host = await startHost(periscope);
            browser = await browserType.launch();
            page = await browser.newPage({ viewport: { width: 1100, height: 900 } });
            page.setDefaultTimeout(10_000);
            page.on('pageerror', (error) => errors.push(error.message));
            page.on('console', (message) => {
                if (message.type() === 'error') errors.push(message.text());
            });
            page.on('request', (request) => requests.push(request.url()));
        });

        after(async () => {
            await browser?.close();
            await host?.close();
            await periscope?.close();
            await periscope?.context.registry.closeAll();
            await azure?.close();
        });

        /** Opens the page as a host does when a person asks to configure the server. */
        const open = async (): Promise<void> => {
            await page.goto(`${host.origin}/`);
            await page.locator('#host-status', { hasText: 'initialized' }).waitFor();
            view = page.frameLocator('#view');
            await view.locator('#add-group').waitFor();
        };

        const addGroup = async (group: string, description: string): Promise<void> => {
            await view.locator('#add-group').click();
            await view.locator('#new-group-name').fill(group);
            await view.locator('#new-group-description').fill(description);
            await view.locator('#confirm-group').click();
            await view.locator(`#group-${group}`).waitFor();
        };

        /** Opens the dialog of a group and chooses a source in it. */
        const chooseSource = async (group: string, source: string): Promise<void> => {
            await view.locator(`#group-${group} [data-action="add-source"]`).click();
            await view.locator('#source').click();
            await view.getByRole('option', { name: new RegExp(`^${source} \\(`) }).click();
        };

        /** Closes the open list of a dialog the way a person does: with a click beside it. A list for several stays open. */
        const closeList = async (group: string): Promise<void> => {
            await view.getByText(`Add a source to ${group}`).click();
            await view.getByRole('listbox').waitFor({ state: 'hidden' });
        };

        /** In a list that takes several, an option is a checkbox. */
        const MEMBER = 'menuitemcheckbox';

        /** Waits until the open list offers exactly these options. */
        const offered = async (expected: string[], role: 'option' | typeof MEMBER = 'option'): Promise<void> => {
            let shown: string[] = [];
            for (let attempt = 0; attempt < 100; attempt++) {
                shown = await view.getByRole(role).allTextContents();
                if (JSON.stringify(shown) === JSON.stringify(expected)) return;
                await page.waitForTimeout(50);
            }
            assert.deepEqual(shown, expected);
        };

        const entriesOf = (group: string): Promise<(string | null)[]> =>
            view
                .locator(`#group-${group} [data-entry]`)
                .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-entry')));

        it('is one document that the server hands out as the view of its options tool', async () => {
            const read = await periscope.answer('resources/read', { uri: 'ui://periscope/configuration' }, CONFIGURING);
            const [content] = read.contents as { uri: string; mimeType: string; text: string }[];
            assert.equal(content?.uri, 'ui://periscope/configuration');
            assert.match(content.text, /^<!doctype html>/i);
            // everything is inside: nothing is loaded from anywhere
            assert.doesNotMatch(content.text, /<script[^>]+\bsrc=/i);
            assert.doesNotMatch(content.text, /<link[^>]+\bhref=/i);
        });

        it('shows that there are no groups yet and what can be chosen', async () => {
            await open();
            await view.locator('#no-groups').waitFor();
            assert.equal(await view.locator('#status').count(), 0);
            assert.deepEqual(host.calls, []);
        });

        it('takes a group only by a name a tool can have', async () => {
            await view.locator('#add-group').click();
            await view.locator('#new-group-name').fill('Not A Name');
            await view.getByText(/lower-case letters/).waitFor();
            assert.equal(await view.locator('#confirm-group').isDisabled(), true);
            await view.locator('#new-group-name').fill('ops');
            assert.equal(await view.locator('#confirm-group').isDisabled(), false);
            await view.getByRole('button', { name: 'Cancel' }).click();
            await view.locator('#no-groups').waitFor();
        });

        it('forms a group of a fixed source and a whole discovering source', async () => {
            await addGroup('ops', 'Operations of the shop');
            await chooseSource('ops', 'orders');
            await view.getByText('Orders of the shop').waitFor();
            // a fixed source has no members to choose
            assert.equal(await view.locator('#whole').count(), 0);
            await view.locator('#confirm-source').click();
            await view.locator('#group-ops [data-entry="orders"]').waitFor();

            await chooseSource('ops', 'all-logs');
            assert.equal(await view.locator('#whole').isChecked(), true);
            // the person is told that the whole source also lifts the limit on what a query may reach
            await view.getByText(/With the whole source, its own settings decide what a query may reach/).waitFor();
            await view.locator('#confirm-source').click();
            await view.locator('#group-ops [data-entry="all-logs"]', { hasText: 'all members' }).waitFor();
            assert.deepEqual(await entriesOf('ops'), ['orders', 'all-logs']);
        });

        it('forms a group of single members, found in a list that can be searched', async () => {
            await addGroup('audit', 'Logs for the audit');
            await chooseSource('audit', 'all-logs');
            await view.locator('#single').click();
            assert.equal(await view.locator('#confirm-source').isDisabled(), true);
            await view.locator('#members').click();
            await offered(['alpha', 'beta'], MEMBER);
            await view.locator('#members').fill('BE');
            await offered(['beta'], MEMBER);
            await view.getByRole(MEMBER, { name: 'beta' }).click();
            await view.locator('#chosen-members', { hasText: 'beta' }).waitFor();
            await closeList('audit');
            await view.locator('#confirm-source').click();
            await view
                .locator(`#group-audit [data-entry="all-logs/${memberIdOf(BETA)}"]`, { hasText: 'all-logs / beta' })
                .waitFor();

            // a second member joins the first; a source that is in the group as a whole is not offered again
            await chooseSource('audit', 'all-logs');
            await view.locator('#single').click();
            await view.locator('#members').click();
            await offered(['alpha'], MEMBER);
            await view.getByRole(MEMBER, { name: 'alpha' }).click();
            await closeList('audit');
            await view.locator('#confirm-source').click();
            assert.deepEqual(await entriesOf('audit'), [
                `all-logs/${memberIdOf(BETA)}`,
                `all-logs/${memberIdOf(ALPHA)}`,
            ]);
            await view.locator('#group-ops [data-action="add-source"]').click();
            await view.locator('#source').click();
            await offered(['fixed-logs (loganalytics)']);
            await closeList('ops');
            await view.getByRole('button', { name: 'Cancel' }).click();

            // and an entry can be taken out again
            await view
                .locator(`#group-audit [data-entry="all-logs/${memberIdOf(ALPHA)}"] [data-action="remove-entry"]`)
                .click();
            assert.deepEqual(await entriesOf('audit'), [`all-logs/${memberIdOf(BETA)}`]);
        });

        it('hands the configuration over when the person saves, and the host keeps what the server accepted', async () => {
            assert.equal(host.stored, undefined);
            assert.deepEqual(host.calls, []);
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: 'Saved: 2 groups, 3 sources' }).waitFor();
            assert.deepEqual(host.calls, ['validate_configuration']);
            assert.equal(host.summary, '2 groups, 3 sources');
            assert.deepEqual(host.stored, {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: 'Operations of the shop',
                        entries: [{ source: 'orders' }, { source: 'all-logs', members: 'all' }],
                    },
                    {
                        name: 'audit',
                        description: 'Logs for the audit',
                        entries: [{ source: 'all-logs', members: [memberIdOf(BETA)] }],
                    },
                ],
            });
        });

        it('made a configuration with which the server offers the groups as tools', async () => {
            const kept: Carried = { value: host.stored };
            assert.deepEqual((await periscope.toolNames(kept)).sort(), ['ops', 'audit', ...RESULTS].sort());
            assert.deepEqual(await periscope.rows('audit', { source: 'all-logs/beta', query: 'AppTraces' }, kept), [
                [BETA.workspaceId],
            ]);
            const outside = await periscope.call('audit', { source: 'all-logs/alpha', query: 'AppTraces' }, kept);
            assert.equal(outside.isError, true);
            assert.deepEqual(await periscope.rows('ops', { source: 'all-logs/alpha', query: 'AppTraces' }, kept), [
                [ALPHA.workspaceId],
            ]);
        });

        it('shows the stored configuration when it is opened again', async () => {
            await open();
            assert.deepEqual(await entriesOf('ops'), ['orders', 'all-logs']);
            assert.deepEqual(await entriesOf('audit'), [`all-logs/${memberIdOf(BETA)}`]);
            assert.equal(
                await view.locator('#group-audit [data-field="description"]').inputValue(),
                'Logs for the audit'
            );
            assert.equal(await view.locator('#missing').count(), 0);
            assert.equal(await view.locator('[data-missing="true"]').count(), 0);
        });

        it('says what the server does not accept, and the host keeps nothing of it', async () => {
            const before = structuredClone(host.stored);
            await view.locator('#group-audit [data-field="description"]').fill('x'.repeat(501));
            await view.locator('#save').click();
            await view
                .locator('#refused', { hasText: 'groups[1].description: must be at most 500 characters' })
                .waitFor();
            assert.equal(await view.locator('#saved').count(), 0);
            assert.deepEqual(host.stored, before);
        });

        it('says when the host could not keep the configuration', async () => {
            const before = structuredClone(host.stored);
            await view.locator('#group-audit [data-field="description"]').fill('Logs for the audit, revised');
            host.refusal = 'changed by someone else in the meantime';
            await view.locator('#save').click();
            await view.locator('#refused', { hasText: 'changed by someone else in the meantime' }).waitFor();
            assert.deepEqual(host.stored, before);
            host.refusal = undefined;
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: '2 groups, 3 sources' }).waitFor();
            const [, audit] = (host.stored as { groups: { description: string }[] }).groups;
            assert.equal(audit?.description, 'Logs for the audit, revised');
        });

        it('lets nothing be changed while a save is on its way, so that no change is lost', async () => {
            const before = structuredClone(host.stored);
            host.delayMs = 1500;
            try {
                await view.locator('#save').click();
                await view.locator('#save', { hasText: 'Saving' }).waitFor();
                // every way to change a group is switched off until the answer is there
                for (const control of [
                    '#add-group',
                    '#save',
                    '#group-audit [data-field="description"]',
                    '#group-audit [data-action="remove-group"]',
                    '#group-audit [data-action="remove-entry"]',
                    '#group-ops [data-action="add-source"]',
                ]) {
                    assert.equal(await view.locator(control).first().isDisabled(), true, control);
                }
                // a click does nothing: no dialog opens, no group goes
                await view.locator('#add-group').click({ force: true });
                await view.locator('#group-audit [data-action="remove-group"]').click({ force: true });
                assert.equal(await view.locator('#new-group-name').count(), 0);
                await view.locator('#saved', { hasText: '2 groups, 3 sources' }).waitFor();
            } finally {
                host.delayMs = 0;
            }
            assert.deepEqual(host.stored, before);
            assert.equal(await view.locator('#group-audit').count(), 1);
            // after the answer the page takes changes again
            assert.equal(await view.locator('#add-group').isDisabled(), false);
            assert.equal(await view.locator('#group-audit [data-field="description"]').isDisabled(), false);
        });

        it('marks what the stored configuration names that can no longer be chosen', async () => {
            host.stored = {
                version: 1,
                groups: [
                    {
                        name: 'ops',
                        description: '',
                        entries: [
                            { source: 'orders' },
                            { source: 'gone' },
                            { source: 'all-logs', members: [memberIdOf(ALPHA), memberIdOf(GAMMA)] },
                        ],
                    },
                ],
            };
            await open();
            await view.locator('#missing', { hasText: '2 entries name' }).waitFor();
            const marked = await view
                .locator('[data-missing="true"]')
                .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-entry')));
            assert.deepEqual(marked, ['gone', `all-logs/${memberIdOf(GAMMA)}`]);
            // taking them out and saving leaves a configuration without them
            for (const entry of marked)
                await view.locator(`[data-entry="${entry}"] [data-action="remove-entry"]`).click();
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: '1 group, 2 sources' }).waitFor();
            const [ops] = (host.stored as { groups: { entries: unknown[] }[] }).groups;
            assert.deepEqual(ops?.entries, [
                { source: 'orders' },
                { source: 'all-logs', members: [memberIdOf(ALPHA)] },
            ]);
        });

        it('lets a person start anew when the stored configuration cannot be read', async () => {
            host.stored = { version: 0, sources: ['orders'] };
            await open();
            await view.locator('#unreadable').waitFor();
            await view.locator('#no-groups').waitFor();
            await addGroup('fresh', '');
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: '1 group, 0 sources' }).waitFor();
            assert.deepEqual(host.stored, { version: 1, groups: [{ name: 'fresh', description: '', entries: [] }] });
        });

        it('removes a group', async () => {
            await view.locator('#group-fresh [data-action="remove-group"]').click();
            await view.locator('#no-groups').waitFor();
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: '0 groups, 0 sources' }).waitFor();
            assert.deepEqual(host.stored, { version: 1, groups: [] });
        });

        it('lets a group take sources by a rule: of some types, but the ones it leaves out', async () => {
            const ruledOf = (group: string): Promise<(string | null)[]> =>
                view
                    .locator(`#group-${group} [data-ruled]`)
                    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-ruled')));
            await addGroup('logs', 'Every log');
            const logs = view.locator('#group-logs');
            assert.equal(await logs.locator('[data-rule]').getAttribute('data-rule'), 'none');
            await logs.getByRole('switch').click();
            // without more said, the rule takes every source
            assert.deepEqual(await ruledOf('logs'), ['orders', 'fixed-logs', 'all-logs']);
            await logs.locator('[data-ruled="all-logs"]', { hasText: 'all members' }).waitFor();

            await logs.getByRole('radio', { name: 'Only sources of these types or with these labels' }).click();
            await logs.getByText('Choose at least one type or label.').waitFor();
            assert.deepEqual(await ruledOf('logs'), []);
            const choose = async (field: string, option: string): Promise<void> => {
                await logs.locator(`[data-field="${field}"]`).click();
                await view.getByRole(MEMBER, { name: option }).click();
                await view.getByRole('heading', { name: 'Source groups' }).click();
                await view.getByRole('listbox').waitFor({ state: 'hidden' });
            };
            await choose('rule-types', 'loganalytics');
            assert.deepEqual(await ruledOf('logs'), ['fixed-logs', 'all-logs']);
            // a label takes a source whatever its type
            await choose('rule-labels', 'shop');
            assert.deepEqual(await ruledOf('logs'), ['orders', 'fixed-logs', 'all-logs']);
            await logs.locator('[data-ruled="orders"]', { hasText: 'redis, labelled shop, by the rule' }).waitFor();

            // a single source is left out
            await logs.locator('[data-ruled="fixed-logs"] [data-action="leave-out"]').click();
            assert.deepEqual(await ruledOf('logs'), ['orders', 'all-logs']);
            await logs.locator('[data-left-out="fixed-logs"]', { hasText: 'left out' }).waitFor();

            await view.locator('#save').click();
            const summary = '1 group, 2 sources; 1 group takes sources by a rule, 2 now and the ones added later';
            await view.locator('#saved', { hasText: summary }).waitFor();
            assert.deepEqual(host.stored, {
                version: 1,
                groups: [
                    {
                        name: 'logs',
                        description: 'Every log',
                        entries: [],
                        all: { types: ['loganalytics'], labels: ['shop'], except: ['fixed-logs'] },
                    },
                ],
            });
            // the server offers through the group what the rule takes, and not what it leaves out
            const kept: Carried = { value: host.stored };
            assert.deepEqual(await periscope.rows('logs', { source: 'all-logs/alpha', query: 'AppTraces' }, kept), [
                [ALPHA.workspaceId],
            ]);
            assert.equal((await periscope.call('logs', { source: 'fixed-logs' }, kept)).isError, true);

            // opened again, the page shows the rule; what was left out can be taken again, and the rule can go
            await open();
            assert.equal(await view.locator('#group-logs [data-rule]').getAttribute('data-rule'), 'only');
            assert.deepEqual(await ruledOf('logs'), ['orders', 'all-logs']);
            await view.locator('#group-logs [data-left-out="fixed-logs"] [data-action="take-again"]').click();
            assert.deepEqual(await ruledOf('logs'), ['orders', 'fixed-logs', 'all-logs']);
            await view.locator('#group-logs').getByRole('switch').click();
            assert.deepEqual(await ruledOf('logs'), []);
            await view.locator('#save').click();
            await view.locator('#saved', { hasText: '1 group, 0 sources' }).waitFor();
            assert.deepEqual(host.stored, {
                version: 1,
                groups: [{ name: 'logs', description: 'Every log', entries: [] }],
            });
        });

        it('ran without an error and loaded nothing but what the host served', () => {
            assert.deepEqual(errors, []);
            assert.ok(requests.length > 0);
            for (const url of requests) assert.ok(url.startsWith(`${host.origin}/`), url);
            // the page itself asked for nothing: the host fetched it and wrote it into the frame
            const paths = new Set(requests.map((url) => new URL(url).pathname));
            assert.deepEqual([...paths].sort(), ['/', '/call', '/host.js', '/loader.html', '/open']);
        });
    });
}
