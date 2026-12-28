import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { zstdDecompressSync } from 'node:zlib';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { parquetMetadata, parquetReadObjects } from 'hyparquet';
import { type CryptoKey, exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { type LighttableMock, startLighttable } from '../helpers/lighttable.ts';

const TENANT = '11111111-2222-3333-4444-555555555555';
const APP_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const freePort = (): Promise<number> =>
    new Promise((resolve) => {
        const server = createServer();
        server.listen(0, '127.0.0.1', () => {
            const { port } = server.address() as AddressInfo;
            server.close(() => resolve(port));
        });
    });

const text = (result: unknown): Record<string, unknown> => {
    const content = (result as { content: { type: string; text?: string }[] }).content;
    return JSON.parse(content.find((c) => c.type === 'text')?.text ?? '{}') as Record<string, unknown>;
};

describe('end to end (http + entra auth, stdio)', () => {
    let container: StartedTestContainer;
    let jwks: Server;
    let lighttable: LighttableMock;
    let jwksUrl: string;
    let privateKey: CryptoKey;
    let periscope: ChildProcess;
    let base: string;
    let dir: string;
    let sourceEnv: Record<string, string>;

    const mint = (claims: Record<string, unknown> = {}, audience = APP_ID): Promise<string> =>
        new SignJWT({
            scp: 'Periscope.Access',
            roles: ['Periscope.Reader'],
            tid: TENANT,
            oid: 'user-1',
            preferred_username: 'ada@example.com',
            ver: '2.0',
            ...claims,
        })
            .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
            .setIssuer(`https://login.microsoftonline.com/${TENANT}/v2.0`)
            .setAudience(audience)
            .setIssuedAt()
            .setExpirationTime('10m')
            .sign(privateKey);

    const connect = async (token: string): Promise<Client> => {
        const client = new Client({ name: 'e2e', version: '1.0.0' });
        await client.connect(
            new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
                requestInit: { headers: { Authorization: `Bearer ${token}` } },
            })
        );
        return client;
    };

    before(async () => {
        container = await new GenericContainer('pgvector/pgvector:pg17')
            .withEnvironment({ POSTGRES_PASSWORD: 'pw' })
            .withExposedPorts(5432)
            .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
            .start();
        const url = `postgres://postgres:pw@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
        const admin = new pg.Client({ connectionString: url });
        await admin.connect();
        await admin.query(
            `CREATE TABLE items AS SELECT i AS id, 'item-' || i AS name, (i * 0.5)::numeric(10,2) AS price FROM generate_series(1, 20000) i`
        );
        await admin.end();

        const keys = await generateKeyPair('RS256', { extractable: true });
        privateKey = keys.privateKey;
        const jwk = { ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
        jwks = createServer((_req, res) => res.end(JSON.stringify({ keys: [jwk] })));
        await new Promise<void>((resolve) => jwks.listen(0, '127.0.0.1', resolve));
        jwksUrl = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/keys`;

        lighttable = await startLighttable();
        dir = await mkdtemp(join(tmpdir(), 'periscope-e2e-'));
        const port = await freePort();
        base = `http://127.0.0.1:${port}`;
        sourceEnv = {
            PERISCOPE_SOURCE_N: '2',
            PERISCOPE_SOURCE_0_NAME: 'shop',
            PERISCOPE_SOURCE_0_TYPE: 'postgres',
            PERISCOPE_SOURCE_0_URL: url,
            PERISCOPE_SOURCE_0_SSL: 'disable',
            PERISCOPE_SOURCE_0_DESCRIPTION: 'Shop items',
            PERISCOPE_SOURCE_1_NAME: 'ledger',
            PERISCOPE_SOURCE_1_TYPE: 'postgres',
            PERISCOPE_SOURCE_1_URL: url,
            PERISCOPE_SOURCE_1_SSL: 'disable',
            PERISCOPE_SOURCE_1_DESCRIPTION: 'The same items, for those who keep the books',
            PERISCOPE_SOURCE_1_ROLES: 'Periscope.Finance, Periscope.Audit',
        };
        periscope = spawn(process.execPath, ['src/index.ts'], {
            env: {
                ...process.env,
                ...sourceEnv,
                PERISCOPE_TRANSPORT: 'http',
                PERISCOPE_HOST: '127.0.0.1',
                PERISCOPE_PORT: String(port),
                PERISCOPE_PUBLIC_URL: base,
                PERISCOPE_AUTH_TENANT_ID: TENANT,
                PERISCOPE_AUTH_CLIENT_ID: APP_ID,
                PERISCOPE_AUTH_JWKS_URI: jwksUrl,
                PERISCOPE_RESULTS_STORE: 'filesystem',
                PERISCOPE_RESULTS_DIR: join(dir, 'http'),
                PERISCOPE_RESULTS_PART_BYTES: '50000',
                PERISCOPE_ARTIFACT_HOSTS: lighttable.origin,
                PERISCOPE_SIGNING_KEY: 'e2e-signing-key-that-is-long-enough-123',
                PERISCOPE_AUDIT_LOG: join(dir, 'audit.log'),
                PERISCOPE_LOG_LEVEL: 'warn',
            },
            stdio: ['ignore', 'inherit', 'inherit'],
        });
        for (let i = 0; i < 100; i++) {
            const ok = await fetch(`${base}/healthz`).then(
                (r) => r.ok,
                () => false
            );
            if (ok) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
    });

    after(async () => {
        periscope?.kill('SIGTERM');
        jwks?.close();
        await lighttable?.stop();
        await container?.stop();
        await rm(dir, { recursive: true, force: true });
    });

    it('publishes protected resource metadata and challenges unauthenticated requests', async () => {
        const metadata = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as Record<
            string,
            unknown
        >;
        assert.equal(metadata.resource, `${base}/mcp`);
        assert.deepEqual(metadata.scopes_supported, [`${base}/mcp/Periscope.Access`]);
        assert.deepEqual(metadata.authorization_servers, [`https://login.microsoftonline.com/${TENANT}/v2.0`]);

        const unauthenticated = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        });
        assert.equal(unauthenticated.status, 401);
        const challenge = unauthenticated.headers.get('www-authenticate') ?? '';
        assert.match(challenge, /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
        assert.match(challenge, new RegExp(`scope="${base}/mcp/Periscope.Access"`));

        const wrongAudience = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { authorization: `Bearer ${await mint({}, 'someone-else')}`, 'content-type': 'application/json' },
            body: '{}',
        });
        assert.equal(wrongAudience.status, 401);
        const noRole = await fetch(`${base}/mcp`, {
            method: 'POST',
            headers: { authorization: `Bearer ${await mint({ roles: [] })}`, 'content-type': 'application/json' },
            body: '{}',
        });
        assert.equal(noRole.status, 403);
        assert.equal((await fetch(`${base}/mcp`)).status, 405);
    });

    it('lets an application in by its app role, and takes no other token without a scope', async () => {
        const status = async (claims: Record<string, unknown>): Promise<number> => {
            const response = await fetch(`${base}/mcp`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${await mint({ scp: undefined, preferred_username: undefined, ...claims })}`,
                    'content-type': 'application/json',
                    accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
            });
            await response.body?.cancel();
            return response.status;
        };
        const application = { oid: 'app-1', sub: 'app-1', azp: 'client-1' };
        assert.equal(await status(application), 200);
        assert.equal(await status({ ...application, idtyp: 'app' }), 200);
        assert.equal(await status({ ...application, roles: undefined }), 403);
        assert.equal(await status({ ...application, idtyp: 'user' }), 403);
        // a user's ID token has the same audience and roles
        assert.equal(await status({ sub: 'pairwise-1', name: 'Ada' }), 403);
        assert.equal(await status({ ...application, sub: 'pairwise-1' }), 403);
        assert.equal(await status({ ...application, scp: 'Other.Scope' }), 403);
    });

    it('runs the full flow: the source as a tool, describe, query, get_result, read_result, export_result', async () => {
        const client = await connect(await mint());
        const tools = await client.listTools();
        // the source is a tool of its own name; one the caller may not use is no tool
        assert.deepEqual(tools.tools.map((t) => t.name).sort(), [
            'cancel_query',
            'export_result',
            'get_result',
            'read_result',
            'shop',
        ]);
        // only an export writes something, and that not to a source
        assert.deepEqual(
            tools.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name),
            ['export_result']
        );
        const shop = tools.tools.find((t) => t.name === 'shop');
        assert.match(shop?.description ?? '', /A postgres source, queried in: PostgreSQL SQL/);

        const rejected = await client.callTool({ name: 'shop', arguments: { query: 'DELETE FROM items' } });
        assert.equal(rejected.isError, true);
        assert.equal((text(rejected).error as { code: string }).code, 'query_rejected');

        // without a path the tool tells how to query the source, and shows its top level
        const top = text(await client.callTool({ name: 'shop', arguments: {} }));
        const guide = top.source as { name: string; dialectHints: string[]; limits: { maxResultBytes: number } };
        assert.equal(guide.name, 'shop');
        assert.ok(guide.dialectHints.length > 0);
        assert.ok(guide.limits.maxResultBytes > 0);
        assert.ok((top.schemas as { schema: string }[]).some((s) => s.schema === 'public'));

        const described = text(await client.callTool({ name: 'shop', arguments: { path: 'public.items' } }));
        assert.ok((described.columns as { name: string }[]).some((c) => c.name === 'price'));
        assert.equal(described.source, undefined);

        const both = await client.callTool({ name: 'shop', arguments: { query: 'SELECT 1', path: 'public' } });
        assert.equal((text(both).error as { code: string }).code, 'invalid_argument');

        const started = text(
            await client.callTool({ name: 'shop', arguments: { query: 'SELECT * FROM items ORDER BY id' } })
        );
        const resultId = started.resultId as string;
        let result = text(await client.callTool({ name: 'get_result', arguments: { resultId, wait: 10 } }));
        while (result.status === 'running' || result.status === 'queued') {
            result = text(await client.callTool({ name: 'get_result', arguments: { resultId, wait: 10 } }));
        }
        assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
        assert.equal(result.rowCount, 20000);
        const content = result.content as { fileCount: number; bytes: number; format: string };
        assert.equal(content.format, 'parquet');
        assert.ok(content.fileCount >= 2);
        assert.ok(!JSON.stringify(result).includes('http'), 'a result has no address of its own');

        const window = text(
            await client.callTool({ name: 'read_result', arguments: { resultId, offset: 9999, limit: 2 } })
        );
        assert.deepEqual(window.rows, [
            [10000, 'item-10000', '5000.00'],
            [10001, 'item-10001', '5000.50'],
        ]);

        const version = lighttable.upload();
        const exported = text(
            await client.callTool({ name: 'export_result', arguments: { resultId, link: version.link } })
        );
        assert.equal(exported.status, 'succeeded', JSON.stringify(exported));
        assert.equal((exported.artifact as { id: string }).id, version.id);
        assert.equal(version.files.size, content.fileCount + 1);
        const manifest = JSON.parse((version.files.get('manifest.json') as Buffer).toString()) as {
            rowCount: number;
            schema: { columns: { name: string }[] };
            files: { path: string; sha256: string }[];
        };
        assert.equal(manifest.rowCount, 20000);
        assert.deepEqual(
            manifest.schema.columns.map((column) => column.name),
            ['id', 'name', 'price']
        );
        let rows = 0;
        for (const file of manifest.files) {
            const bytes = version.files.get(file.path) as Buffer;
            assert.equal(createHash('sha256').update(bytes).digest('hex'), file.sha256);
            const { buffer } = new Uint8Array(bytes);
            const objects = await parquetReadObjects({
                file: buffer,
                metadata: parquetMetadata(buffer),
                compressors: { ZSTD: (input: Uint8Array) => new Uint8Array(zstdDecompressSync(input)) },
            });
            rows += objects.length;
        }
        assert.equal(rows, 20000);
        assert.ok(!(await readFile(join(dir, 'audit.log'), 'utf8')).includes(version.token));

        // nothing but the MCP endpoint, the metadata and the health check is reachable
        for (const path of [`/r/${resultId}/manifest.json`, `/${resultId}/manifest.json`, '/results']) {
            assert.equal((await fetch(`${base}${path}`)).status, 404, path);
        }
        await client.close();
    });

    it('refuses a query that is longer than a query may be without reading it, and notes its length only', async () => {
        const client = await connect(await mint());
        const call = (query: string) => client.callTool({ name: 'shop', arguments: { query } });
        // the longest query is read, here by Postgres' own parser
        const longest = `SELECT 1${' '.repeat(99_992)}`;
        assert.equal(longest.length, 100_000);
        assert.ok(text(await call(longest)).resultId);
        // one character more, and 400,000 characters of comments: Postgres' scanner reads the rest of such a text
        // again from every comment, on the thread that serves requests, which held the server for many seconds
        const tooLong = [`${longest} `, `SELECT 1 ${'/**/'.repeat(100_000)}`];
        const started = performance.now();
        for (const query of tooLong) {
            const refused = await call(query);
            assert.equal(refused.isError, true);
            assert.deepEqual(text(refused).error, {
                code: 'query_rejected',
                message: `The query is ${query.length} characters long; a query may have at most 100000 characters`,
            });
        }
        const took = performance.now() - started;
        assert.ok(took < 1000, `the two refusals took ${took.toFixed(0)} ms`);
        const noted = (await readFile(join(dir, 'audit.log'), 'utf8'))
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as { queryChars?: number; query?: string; rejected?: string })
            .filter((event) => event.queryChars !== undefined);
        assert.deepEqual(
            noted.map(({ queryChars, query, rejected }) => [queryChars, query, rejected?.slice(0, 13)]),
            tooLong.map((query) => [query.length, undefined, 'The query is '])
        );
        await client.close();
    });

    it('shows a source with roles only to callers who hold one of them, and its results too', async () => {
        const reader = await connect(await mint());
        const finance = await connect(await mint({ oid: 'user-2', roles: ['Periscope.Reader', 'Periscope.Finance'] }));
        const auditor = await connect(await mint({ oid: 'user-3', roles: ['Periscope.Audit', 'Periscope.Reader'] }));
        const sourcesOf = async (client: Client): Promise<string[]> =>
            (await client.listTools()).tools
                .map((tool) => tool.name)
                .filter((name) => !['get_result', 'read_result', 'export_result', 'cancel_query'].includes(name));
        const codeOf = async (client: Client, name: string, args: Record<string, unknown>): Promise<string> => {
            const result = await client.callTool({ name, arguments: args });
            return result.isError ? (text(result).error as { code: string }).code : 'ok';
        };
        /** What a caller is told who calls a tool that is not theirs, without the name they asked for. */
        const refusalOf = async (client: Client, name: string): Promise<string> => {
            const outcome = await client.callTool({ name, arguments: {} }).then(
                (result) => JSON.stringify(result),
                (error: unknown) => String(error)
            );
            return outcome.replaceAll(name, '');
        };
        assert.deepEqual(await sourcesOf(reader), ['shop']);
        assert.deepEqual(await sourcesOf(finance), ['shop', 'ledger']);
        assert.deepEqual(await sourcesOf(auditor), ['shop', 'ledger']);

        // to a caller without the role the source is as unknown as one that does not exist
        const query = { query: 'SELECT id FROM items WHERE id <= 3 ORDER BY id' };
        assert.match(await refusalOf(reader, 'ledger'), /not found/i);
        assert.equal(await refusalOf(reader, 'ledger'), await refusalOf(reader, 'nope'));
        assert.equal(await codeOf(finance, 'ledger', {}), 'ok');

        const { resultId } = text(await finance.callTool({ name: 'ledger', arguments: query })) as {
            resultId: string;
        };
        let result = text(await finance.callTool({ name: 'get_result', arguments: { resultId, wait: 10 } }));
        while (result.status === 'running' || result.status === 'queued') {
            result = text(await finance.callTool({ name: 'get_result', arguments: { resultId, wait: 10 } }));
        }
        assert.equal(result.status, 'succeeded', JSON.stringify(result.error));

        // a result belongs to everyone who may use its source, and to nobody else
        const rows = text(await auditor.callTool({ name: 'read_result', arguments: { resultId } }));
        assert.deepEqual(rows.rows, [[1], [2], [3]]);
        for (const tool of ['get_result', 'read_result', 'cancel_query']) {
            assert.equal(await codeOf(reader, tool, { resultId }), 'not_found', tool);
            assert.equal(await codeOf(finance, tool, { resultId }), 'ok', tool);
        }
        const { link } = lighttable.upload();
        assert.equal(await codeOf(reader, 'export_result', { resultId, link }), 'not_found');
        assert.equal(await codeOf(auditor, 'export_result', { resultId, link }), 'ok');
        const missing = await reader.callTool({
            name: 'get_result',
            arguments: { resultId: resultId.replace(/.$/, '0') },
        });
        const hidden = await reader.callTool({ name: 'get_result', arguments: { resultId } });
        assert.equal(
            (text(hidden).error as { message: string }).message.replace(resultId, ''),
            (text(missing).error as { message: string }).message.replace(resultId.replace(/.$/, '0'), ''),
            'a result of a hidden source must look like one that does not exist'
        );
        // results of a source without roles stay shared among all callers
        const shared = text(await finance.callTool({ name: 'shop', arguments: query }));
        assert.equal(await codeOf(reader, 'get_result', { resultId: shared.resultId, wait: 10 }), 'ok');
        await Promise.all([reader.close(), finance.close(), auditor.close()]);
    });

    it('works over stdio and exports to a local directory', async () => {
        const client = new Client({ name: 'e2e-stdio', version: '1.0.0' });
        await client.connect(
            new StdioClientTransport({
                command: process.execPath,
                args: ['src/index.ts'],
                env: {
                    ...(process.env as Record<string, string>),
                    ...sourceEnv,
                    PERISCOPE_TRANSPORT: 'stdio',
                    PERISCOPE_RESULTS_DIR: join(dir, 'stdio'),
                    PERISCOPE_LOG_LEVEL: 'warn',
                    PERISCOPE_AUDIT_LOG: join(dir, 'audit-stdio.log'),
                },
                stderr: 'inherit',
            })
        );
        // a failed assertion must still stop the server process, or the test file never exits
        try {
            // without sign-in there are no roles to tell callers apart: the local user has every source as a tool
            const tools = (await client.listTools()).tools.map((tool) => tool.name);
            assert.ok(tools.includes('shop') && tools.includes('ledger'), tools.join(', '));
            const started = text(
                await client.callTool({ name: 'shop', arguments: { query: 'SELECT id FROM items WHERE id <= 5' } })
            );
            let result = text(
                await client.callTool({ name: 'get_result', arguments: { resultId: started.resultId, wait: 10 } })
            );
            while (result.status === 'running' || result.status === 'queued') {
                result = text(
                    await client.callTool({ name: 'get_result', arguments: { resultId: started.resultId, wait: 10 } })
                );
            }
            assert.equal(result.status, 'succeeded', JSON.stringify(result.error));
            const directory = join(dir, 'export');
            const exported = text(
                await client.callTool({
                    name: 'export_result',
                    arguments: { resultId: started.resultId, directory },
                })
            );
            assert.equal(exported.status, 'succeeded', JSON.stringify(exported));
            assert.deepEqual((await readdir(directory)).sort(), ['manifest.json', 'part-0000.parquet']);
            const manifest = JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')) as {
                rowCount: number;
            };
            assert.equal(manifest.rowCount, 5);
        } finally {
            await client.close();
        }
    });
});
