import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { loadConfig, parseSources } from '../../src/config/env.ts';
import { PeriscopeError } from '../../src/core/errors.ts';

const defaults = { maxQueryDurationMs: 900_000, maxResultBytes: 10 * 1024 ** 3 };

const expectConfigError = (fn: () => unknown, variable: RegExp): void => {
    assert.throws(
        fn,
        (error: unknown) =>
            error instanceof PeriscopeError && error.code === 'config_invalid' && variable.test(error.message)
    );
};

describe('source configuration', () => {
    it('parses one source of every type', () => {
        const sources = parseSources(
            {
                PERISCOPE_SOURCE_N: '6',
                PERISCOPE_SOURCE_0_NAME: 'pg',
                PERISCOPE_SOURCE_0_TYPE: 'postgres',
                PERISCOPE_SOURCE_0_URL: 'postgres://u:p@h/db',
                PERISCOPE_SOURCE_0_ALLOW_ROUTINES: 'public.f, g',
                PERISCOPE_SOURCE_1_NAME: 'erp',
                PERISCOPE_SOURCE_1_TYPE: 'oracle',
                PERISCOPE_SOURCE_1_HOST: 'db',
                PERISCOPE_SOURCE_1_SID: 'ORCL',
                PERISCOPE_SOURCE_1_USER: 'u',
                PERISCOPE_SOURCE_1_PASSWORD: 'p',
                PERISCOPE_SOURCE_2_NAME: 'docs',
                PERISCOPE_SOURCE_2_TYPE: 'cosmos',
                PERISCOPE_SOURCE_2_CONNECTION_STRING:
                    'AccountEndpoint=https://a.documents.azure.com:443/;AccountKey=k==;',
                PERISCOPE_SOURCE_2_MAX_RU_PER_SEC: '500',
                PERISCOPE_SOURCE_3_NAME: 'files',
                PERISCOPE_SOURCE_3_TYPE: 'blob',
                PERISCOPE_SOURCE_3_ACCOUNT_URL: 'https://a.blob.core.windows.net',
                PERISCOPE_SOURCE_3_AUTH: 'azure',
                PERISCOPE_SOURCE_4_NAME: 'logs',
                PERISCOPE_SOURCE_4_TYPE: 'loganalytics',
                PERISCOPE_SOURCE_4_WORKSPACE_ID: 'ws',
                PERISCOPE_SOURCE_4_MAX_QUERY_DURATION: 'PT5M',
                PERISCOPE_SOURCE_5_NAME: 'cache',
                PERISCOPE_SOURCE_5_TYPE: 'redis',
                PERISCOPE_SOURCE_5_HOST: 'r',
                PERISCOPE_SOURCE_5_CLUSTER: 'true',
            },
            defaults
        );
        assert.deepEqual(
            sources.map((s) => s.type),
            ['postgres', 'oracle', 'cosmos', 'blob', 'loganalytics', 'redis']
        );
        const [pg, oracle, cosmos, , logs, redis] = sources;
        assert.deepEqual(pg?.type === 'postgres' && pg.allowRoutines, ['public.f', 'g']);
        assert.equal(
            oracle?.type === 'oracle' && oracle.connectString,
            '(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=db)(PORT=1521))(CONNECT_DATA=(SID=ORCL)))'
        );
        assert.equal(cosmos?.type === 'cosmos' && cosmos.endpoint, 'https://a.documents.azure.com:443/');
        assert.equal(logs?.maxQueryDurationMs, 300_000);
        assert.equal(redis?.type === 'redis' && redis.cluster, true);
    });

    it('parses sql server sources and derives the read intent', () => {
        const [pooled, direct] = parseSources(
            {
                PERISCOPE_SOURCE_N: '2',
                PERISCOPE_SOURCE_0_NAME: 'crm',
                PERISCOPE_SOURCE_0_TYPE: 'mssql',
                PERISCOPE_SOURCE_0_CONNECTION_STRING:
                    'Server=tcp:db,1433;Database=crm;User Id=u;Password=p;ApplicationIntent=ReadOnly',
                PERISCOPE_SOURCE_0_ALLOW_ROUTINES: 'dbo.f',
                PERISCOPE_SOURCE_1_NAME: 'billing',
                PERISCOPE_SOURCE_1_TYPE: 'mssql',
                PERISCOPE_SOURCE_1_HOST: 'db',
                PERISCOPE_SOURCE_1_DATABASE: 'billing',
                PERISCOPE_SOURCE_1_AUTH: 'azure',
            },
            defaults
        );
        assert.equal(pooled?.type === 'mssql' && pooled.readIntent, true);
        assert.deepEqual(pooled?.type === 'mssql' && pooled.allowRoutines, ['DBO.F']);
        assert.equal(direct?.type === 'mssql' && direct.readIntent, false);
        assert.equal(direct?.type === 'mssql' && direct.port, 1433);
        assert.equal(direct?.type === 'mssql' && direct.encrypt, true);
        assert.throws(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'x',
                        PERISCOPE_SOURCE_0_TYPE: 'mssql',
                        PERISCOPE_SOURCE_0_HOST: 'db',
                    },
                    defaults
                ),
            /USER and PASSWORD/
        );
    });

    it('takes no source that is named like a tool for results', () => {
        const named = (name: string) => () =>
            parseSources(
                {
                    PERISCOPE_SOURCE_N: '1',
                    PERISCOPE_SOURCE_0_NAME: name,
                    PERISCOPE_SOURCE_0_TYPE: 'postgres',
                    PERISCOPE_SOURCE_0_URL: 'postgres://u:p@db/app',
                },
                defaults
            );
        for (const name of ['get_result', 'read_result', 'cancel_query']) {
            assert.throws(named(name), /name of a tool for results/, name);
        }
        assert.doesNotThrow(named('results'));
    });

    it('takes no source that is named like a tool for configuring', () => {
        const named = (name: string) => () =>
            parseSources(
                {
                    PERISCOPE_SOURCE_N: '1',
                    PERISCOPE_SOURCE_0_NAME: name,
                    PERISCOPE_SOURCE_0_TYPE: 'redis',
                    PERISCOPE_SOURCE_0_HOST: 'h',
                },
                defaults
            );
        for (const name of ['get_configuration_options', 'validate_configuration']) {
            assert.throws(named(name), /name of a tool for configuring/, name);
        }
        assert.doesNotThrow(named('configuration'));
    });

    it('lets a log analytics source discover its workspaces instead of naming one', () => {
        const logs = (keys: Record<string, string>) => {
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
            for (const [key, value] of Object.entries({ NAME: 'logs', TYPE: 'loganalytics', ...keys })) {
                env[`PERISCOPE_SOURCE_0_${key}`] = value;
            }
            const [source] = parseSources(env, defaults);
            assert.ok(source?.type === 'loganalytics');
            return source;
        };
        // a source that names its workspace stays what it was
        assert.equal(logs({ WORKSPACE_ID: 'ws' }).discovery, undefined);
        assert.equal(logs({ WORKSPACE_ID: 'ws', DISCOVER: 'false' }).discovery, undefined);
        const discovering = logs({ DISCOVER: 'true' });
        assert.deepEqual(discovering.discovery, { endpoint: 'https://management.azure.com' });
        assert.deepEqual(
            [discovering.workspaceId, discovering.resourceId, discovering.allowCrossResource],
            [undefined, undefined, true]
        );
        assert.deepEqual(logs({ DISCOVER: 'true', DISCOVER_ENDPOINT: 'https://management.example.com/' }).discovery, {
            endpoint: 'https://management.example.com',
        });
        assert.equal(logs({ DISCOVER: 'true', ALLOW_CROSS_RESOURCE: 'false' }).allowCrossResource, false);
        expectConfigError(
            () => logs({ DISCOVER: 'true', WORKSPACE_ID: 'ws' }),
            /excludes WORKSPACE_ID and RESOURCE_ID/
        );
        expectConfigError(() => logs({ DISCOVER: 'true', RESOURCE_ID: '/subscriptions/s' }), /PERISCOPE_SOURCE_0/);
        expectConfigError(() => logs({ DISCOVER: 'false' }), /WORKSPACE_ID or RESOURCE_ID, or DISCOVER=true/);
        expectConfigError(() => logs({ DISCOVER: 'maybe' }), /PERISCOPE_SOURCE_0_DISCOVER/);
        expectConfigError(
            () => logs({ WORKSPACE_ID: 'ws', DISCOVER_ENDPOINT: 'https://management.example.com' }),
            /DISCOVER_ENDPOINT needs DISCOVER=true/
        );
        expectConfigError(
            () => logs({ DISCOVER: 'true', DISCOVER_ENDPOINT: 'management' }),
            /PERISCOPE_SOURCE_0_DISCOVER_ENDPOINT/
        );
        // its token never travels unencrypted, except to the machine itself
        for (const endpoint of [
            'http://management.example.com',
            'http://10.0.0.4:8080',
            'ftp://management.example.com',
            // no other scheme than http reaches the machine itself either
            'ftp://localhost',
            'ws://127.0.0.1:8080',
            'gopher://[::1]',
            'file:///management',
            'data:text/plain,management',
        ]) {
            expectConfigError(
                () => logs({ DISCOVER: 'true', DISCOVER_ENDPOINT: endpoint }),
                /DISCOVER_ENDPOINT gets a token for Azure Resource Manager and must be https/
            );
        }
        for (const endpoint of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
            assert.deepEqual(logs({ DISCOVER: 'true', DISCOVER_ENDPOINT: endpoint }).discovery, { endpoint });
        }
    });

    it('parses kim sources and normalizes origins', () => {
        const [kim] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'records',
                PERISCOPE_SOURCE_0_TYPE: 'kim',
                PERISCOPE_SOURCE_0_URL: 'https://kim.example.com/',
                PERISCOPE_SOURCE_0_STAGE: 'acme.crm.prod',
                PERISCOPE_SOURCE_0_API_KEY: `kim_sk_${'0'.repeat(64)}`,
            },
            defaults
        );
        assert.ok(kim?.type === 'kim');
        assert.equal(kim.url, 'https://kim.example.com');
        assert.equal(kim.identityUrl, 'https://kim.example.com');
        assert.equal(kim.allowReveal, false);
        assert.throws(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'records',
                        PERISCOPE_SOURCE_0_TYPE: 'kim',
                        PERISCOPE_SOURCE_0_URL: 'https://kim.example.com',
                        PERISCOPE_SOURCE_0_STAGE: 'acme.crm.prod',
                        PERISCOPE_SOURCE_0_API_KEY: 'not-a-key',
                    },
                    defaults
                ),
            /API_KEY/
        );
    });

    it('parses the identity sign-in of rest sources and refuses a token that would leave unprotected', () => {
        const rest = (keys: Record<string, string>) => {
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
            const all = { NAME: 'api', TYPE: 'rest', BASE_URL: 'https://api.example.com/v1', ...keys };
            for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
            return parseSources(env, defaults)[0];
        };
        const plain = rest({});
        assert.ok(plain?.type === 'rest');
        assert.equal(plain.azureAuth, undefined);
        const signedIn = rest({
            AUTH: 'azure',
            AUTH_SCOPE: 'api://11111111-2222-3333-4444-555555555555/.default',
            ALLOW: 'GET /documents/**, GET https://files.example.com/**',
            AUTH_ORIGINS: 'https://files.example.com',
        });
        assert.ok(signedIn?.type === 'rest');
        assert.deepEqual(signedIn.azureAuth, {
            scope: 'api://11111111-2222-3333-4444-555555555555/.default',
            origins: ['https://api.example.com', 'https://files.example.com'],
        });
        const scope = { AUTH: 'azure', AUTH_SCOPE: 'https://api.example.com/.default' };
        for (const [keys, reason] of [
            [{ AUTH: 'azure' }, /AUTH_SCOPE/],
            [{ AUTH_SCOPE: 'https://api.example.com/.default' }, /need AUTH=azure/],
            [{ AUTH_ORIGINS: 'https://files.example.com' }, /need AUTH=azure/],
            [{ ...scope, BASE_URL: 'http://api.example.com/v1' }, /must be https/],
            [{ ...scope, ALLOW_HEADERS: 'Authorization' }, /ALLOW_HEADERS/],
            [{ ...scope, AUTH_ORIGINS: 'https://files.example.com' }, /not the origin of any ALLOW rule/],
            [{ ...scope, ALLOW: 'GET https://files.example.com/**', AUTH_ORIGINS: 'files.example.com' }, /origin/],
            [
                { ...scope, ALLOW: 'GET https://files.example.com/**', AUTH_ORIGINS: 'https://files.example.com/a' },
                /must be an origin/,
            ],
            [{ ...scope, ALLOW: 'GET http://files.example.com/**', AUTH_ORIGINS: 'http://files.example.com' }, /https/],
        ] as const) {
            expectConfigError(() => rest(keys), reason);
        }
        // a token may go to the machine itself without TLS (a sidecar, a test)
        assert.ok(rest({ ...scope, BASE_URL: 'http://localhost:8080' }));
    });

    it('parses the roles of a source and whether a log analytics source may leave its workspace', () => {
        const logs = (keys: Record<string, string>) => {
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
            const all = { NAME: 'logs', TYPE: 'loganalytics', WORKSPACE_ID: 'ws', ...keys };
            for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
            return parseSources(env, defaults)[0];
        };
        const open = logs({});
        assert.ok(open?.type === 'loganalytics');
        assert.deepEqual([open.roles, open.allowCrossResource], [[], true]);
        const assigned = logs({ ROLES: 'Periscope.Operations, Periscope.Finance', ALLOW_CROSS_RESOURCE: 'false' });
        assert.ok(assigned?.type === 'loganalytics');
        assert.deepEqual(
            [assigned.roles, assigned.allowCrossResource],
            [['Periscope.Operations', 'Periscope.Finance'], false]
        );
        expectConfigError(() => logs({ ROLES: 'Periscope Operations' }), /PERISCOPE_SOURCE_0_ROLES/);
        expectConfigError(() => logs({ ROLES: `Periscope.${'x'.repeat(120)}` }), /PERISCOPE_SOURCE_0_ROLES/);
        expectConfigError(() => logs({ ALLOW_CROSS_RESOURCE: 'never' }), /PERISCOPE_SOURCE_0_ALLOW_CROSS_RESOURCE/);
        // labels say what a source is, for the rules of source groups
        assert.deepEqual(open.labels, []);
        assert.deepEqual(logs({ LABELS: 'logs, platform ,logs' })?.labels, ['logs', 'platform']);
        expectConfigError(() => logs({ LABELS: 'Logs of the platform' }), /PERISCOPE_SOURCE_0_LABELS/);
        const tooMany = Array.from({ length: 21 }, (_, index) => `label-${index}`).join(',');
        expectConfigError(() => logs({ LABELS: tooMany }), /PERISCOPE_SOURCE_0_LABELS/);
    });

    it('parses the secrets query of a resource graph source and takes none that is empty', () => {
        const env = {
            PERISCOPE_SOURCE_N: '2',
            PERISCOPE_SOURCE_0_NAME: 'azure',
            PERISCOPE_SOURCE_0_TYPE: 'resourcegraph',
            PERISCOPE_SOURCE_0_SECRETS_QUERY:
                " resources | mv-expand header = properties.requestHeaders | where header.name =~ 'X-Origin-Secret' | project secret = header.value\n",
            PERISCOPE_SOURCE_1_NAME: 'open',
            PERISCOPE_SOURCE_1_TYPE: 'resourcegraph',
        };
        const [azure, open] = parseSources(env, defaults);
        assert.equal(
            azure?.type === 'resourcegraph' && azure.secretsQuery,
            "resources | mv-expand header = properties.requestHeaders | where header.name =~ 'X-Origin-Secret' | project secret = header.value"
        );
        assert.equal(open?.type === 'resourcegraph' && open.secretsQuery, undefined);
        // set but empty, it would leave the source without redaction
        for (const empty of ['', '  ']) {
            expectConfigError(
                () => parseSources({ ...env, PERISCOPE_SOURCE_0_SECRETS_QUERY: empty }, defaults),
                /PERISCOPE_SOURCE_0_SECRETS_QUERY/
            );
        }
        // no other type takes one
        expectConfigError(
            () =>
                parseSources(
                    { ...env, PERISCOPE_SOURCE_1_TYPE: 'loganalytics', PERISCOPE_SOURCE_1_SECRETS_QUERY: 'x' },
                    defaults
                ),
            /PERISCOPE_SOURCE_1_SECRETS_QUERY/
        );
    });

    it('parses sftp sources and starts none whose server it could not tell from another', () => {
        const fingerprint = 'SHA256:Zm9yLWV4YW1wbGUtb25seS1ub3QtYS1yZWFsLWtleQo';
        const sftp = (keys: Record<string, string>) => {
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
            const all = { NAME: 'exchange', TYPE: 'sftp', HOST: 'sftp.example.com', USER: 'reader', ...keys };
            for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
            return parseSources(env, defaults)[0];
        };
        const plain = sftp({ PASSWORD: 'p', HOST_KEY: fingerprint });
        assert.ok(plain?.type === 'sftp');
        assert.deepEqual(
            { ...plain.ssh, root: plain.root, maxDepth: plain.maxDepth, maxEntries: plain.maxEntries },
            {
                host: 'sftp.example.com',
                port: 22,
                user: 'reader',
                password: 'p',
                privateKey: undefined,
                passphrase: undefined,
                hostKeys: [fingerprint],
                trustAnyHostKey: false,
                legacyAlgorithms: false,
                root: '.',
                maxDepth: 32,
                maxEntries: 1_000_000,
            }
        );
        const keyed = sftp({
            PORT: '2222',
            PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\\nAAAA\\n-----END OPENSSH PRIVATE KEY-----',
            PASSPHRASE: 'pp',
            HOST_KEY: `${fingerprint}, SHA256:${'A'.repeat(43)}`,
            LEGACY_ALGORITHMS: 'true',
            ROOT: '/srv/exchange',
            MAX_DEPTH: '4',
            MAX_ENTRIES: '5000',
        });
        assert.ok(keyed?.type === 'sftp');
        assert.equal(keyed.ssh.port, 2222);
        assert.equal(
            keyed.ssh.privateKey,
            '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----'
        );
        assert.equal(keyed.ssh.hostKeys.length, 2);
        assert.ok(keyed.ssh.legacyAlgorithms && keyed.maxDepth === 4 && keyed.maxEntries === 5000);
        assert.equal(keyed.root, '/srv/exchange');
        const untested = sftp({ PASSWORD: 'p', TRUST_ANY_HOST_KEY: 'true' });
        assert.ok(untested?.type === 'sftp' && untested.ssh.trustAnyHostKey);
        for (const [keys, reason] of [
            [{ PASSWORD: 'p' }, /needs HOST_KEY/],
            [{ PASSWORD: 'p', TRUST_ANY_HOST_KEY: 'false' }, /needs HOST_KEY/],
            [{ PASSWORD: 'p', HOST_KEY: fingerprint, TRUST_ANY_HOST_KEY: 'true' }, /exclude each other/],
            [{ PASSWORD: 'p', HOST_KEY: 'MD5:aa:bb:cc' }, /must be a fingerprint/],
            [{ PASSWORD: 'p', HOST_KEY: `${fingerprint}=` }, /must be a fingerprint/],
            [{ HOST_KEY: fingerprint }, /PASSWORD or PRIVATE_KEY/],
            [{ PASSWORD: 'p', PASSPHRASE: 'pp', HOST_KEY: fingerprint }, /PASSPHRASE needs PRIVATE_KEY/],
            [{ PASSWORD: 'p', HOST_KEY: fingerprint, MAX_DEPTH: '0' }, /MAX_DEPTH/],
            [{ PASSWORD: 'p', HOST_KEY: fingerprint, COMMAND: 'ls' }, /COMMAND/],
        ] as const) {
            expectConfigError(() => sftp(keys), reason);
        }
    });

    it('parses mysql sources, verifies the server by default and sends no token over an unverified connection', () => {
        const mysql = (keys: Record<string, string>) => {
            const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
            const all = { NAME: 'erp', TYPE: 'mysql', HOST: 'db.example.com', USER: 'reader', ...keys };
            for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
            return parseSources(env, defaults)[0];
        };
        const plain = mysql({ PASSWORD: 'p' });
        assert.ok(plain?.type === 'mysql');
        assert.deepEqual(
            [plain.host, plain.port, plain.database, plain.password, plain.azureAuth, plain.ssl, plain.allowRoutines],
            ['db.example.com', 3306, undefined, 'p', false, 'verify-full', []]
        );
        assert.equal(plain.ssh, undefined);
        const full = mysql({
            PASSWORD: 'p',
            PORT: '3307',
            DATABASE: 'app',
            SSL: 'disable',
            ALLOW_ROUTINES: 'app.f, g',
        });
        assert.ok(full?.type === 'mysql');
        assert.deepEqual(
            [full.port, full.database, full.ssl, full.allowRoutines],
            [3307, 'app', 'disable', ['APP.F', 'G']]
        );
        const entra = mysql({ AUTH: 'azure', SSL: 'require' });
        assert.ok(entra?.type === 'mysql' && entra.azureAuth && entra.password === undefined);
        for (const [keys, reason] of [
            [{ AUTH: 'azure', PASSWORD: 'p' }, /exclude each other/],
            [{ AUTH: 'azure', SSL: 'no-verify' }, /verified TLS/],
            [{ AUTH: 'azure', SSL: 'disable' }, /verified TLS/],
            [{ PASSWORD: 'p', SSL: 'prefer' }, /PERISCOPE_SOURCE_0_SSL/],
            [{ PASSWORD: 'p', URL: 'mysql://db.example.com/app' }, /URL/],
            [{ PASSWORD: 'p', LOCAL_INFILE: 'true' }, /LOCAL_INFILE/],
            [{ PASSWORD: 'p', MULTIPLE_STATEMENTS: 'true' }, /MULTIPLE_STATEMENTS/],
        ] as const) {
            expectConfigError(() => mysql(keys), reason);
        }
        // through an SSH server: the same keys as an sftp source, each with SSH_ in front
        const fingerprint = `SHA256:${'A'.repeat(43)}`;
        const bastion = { PASSWORD: 'p', SSH_HOST: 'bastion.example.com', SSH_USER: 'tunnel' };
        const tunnelled = mysql({ ...bastion, SSH_PASSWORD: 's', SSH_HOST_KEY: fingerprint });
        assert.ok(tunnelled?.type === 'mysql');
        assert.deepEqual(tunnelled.ssh, {
            host: 'bastion.example.com',
            port: 22,
            user: 'tunnel',
            password: 's',
            privateKey: undefined,
            passphrase: undefined,
            hostKeys: [fingerprint],
            trustAnyHostKey: false,
            legacyAlgorithms: false,
        });
        const keyed = mysql({
            ...bastion,
            SSH_PORT: '2222',
            SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\\nAAAA\\n-----END OPENSSH PRIVATE KEY-----',
            SSH_PASSPHRASE: 'pp',
            SSH_TRUST_ANY_HOST_KEY: 'true',
            SSH_LEGACY_ALGORITHMS: 'true',
        });
        assert.ok(keyed?.type === 'mysql' && keyed.ssh);
        assert.deepEqual(
            [keyed.ssh.port, keyed.ssh.passphrase, keyed.ssh.trustAnyHostKey, keyed.ssh.legacyAlgorithms],
            [2222, 'pp', true, true]
        );
        assert.match(String(keyed.ssh.privateKey), /KEY-----\nAAAA\n-----END/);
        for (const [keys, reason] of [
            [{ PASSWORD: 'p', SSH_USER: 'tunnel' }, /SSH_USER needs SSH_HOST/],
            [{ PASSWORD: 'p', SSH_HOST_KEY: fingerprint }, /SSH_HOST_KEY needs SSH_HOST/],
            [{ PASSWORD: 'p', SSH_HOST: 'bastion.example.com', SSH_PASSWORD: 's' }, /SSH_HOST needs SSH_USER/],
            [{ ...bastion, SSH_HOST_KEY: fingerprint }, /needs SSH_PASSWORD or SSH_PRIVATE_KEY/],
            [{ ...bastion, SSH_PASSWORD: 's' }, /needs SSH_HOST_KEY/],
            [
                { ...bastion, SSH_PASSWORD: 's', SSH_HOST_KEY: 'MD5:aa:bb' },
                /SSH_HOST_KEY entry .+ must be a fingerprint/,
            ],
            [
                { ...bastion, SSH_PASSWORD: 's', SSH_HOST_KEY: fingerprint, SSH_TRUST_ANY_HOST_KEY: 'true' },
                /SSH_HOST_KEY and SSH_TRUST_ANY_HOST_KEY exclude each other/,
            ],
            [
                { ...bastion, SSH_PASSWORD: 's', SSH_HOST_KEY: fingerprint, SSH_PASSPHRASE: 'pp' },
                /SSH_PASSPHRASE needs/,
            ],
            [{ ...bastion, SSH_PASSWORD: 's', SSH_HOST_KEY: fingerprint, SSH_COMMAND: 'ls' }, /SSH_COMMAND/],
        ] as const) {
            expectConfigError(() => mysql(keys), reason);
        }
    });

    it('parses rest sources with rules, headers and script variables', () => {
        const [source] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'api',
                PERISCOPE_SOURCE_0_TYPE: 'rest',
                PERISCOPE_SOURCE_0_BASE_URL: 'https://api.example.com/v1/',
                PERISCOPE_SOURCE_0_ALLOW: 'GET /items/**,\nPOST /search',
                PERISCOPE_SOURCE_0_ALLOW_HEADERS: 'X-Api-Version',
                PERISCOPE_SOURCE_0_VAR_USERNAME: 'reader',
                PERISCOPE_SOURCE_0_VAR_PASSWORD: 'secret',
            },
            defaults
        );
        assert.ok(source?.type === 'rest');
        assert.equal(source.baseUrl, 'https://api.example.com/v1');
        assert.deepEqual(source.allow, ['GET /items/**', 'POST /search']);
        assert.deepEqual(source.allowHeaders, ['x-api-version']);
        assert.deepEqual(source.vars, { USERNAME: 'reader', PASSWORD: 'secret' });
        assert.equal(source.maxRequests, 1000);
        const [plain] = parseSources(
            {
                PERISCOPE_SOURCE_N: '1',
                PERISCOPE_SOURCE_0_NAME: 'api',
                PERISCOPE_SOURCE_0_TYPE: 'rest',
                PERISCOPE_SOURCE_0_BASE_URL: 'https://api.example.com',
            },
            defaults
        );
        assert.deepEqual(plain?.type === 'rest' && plain.allow, ['GET /**']);
        expectConfigError(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'api',
                        PERISCOPE_SOURCE_0_TYPE: 'rest',
                        PERISCOPE_SOURCE_0_BASE_URL: 'https://api.example.com',
                        PERISCOPE_SOURCE_0_ALLOW: 'GET /a/../b',
                    },
                    defaults
                ),
            /PERISCOPE_SOURCE_0/
        );
        expectConfigError(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'pg',
                        PERISCOPE_SOURCE_0_TYPE: 'postgres',
                        PERISCOPE_SOURCE_0_URL: 'postgres://h/db',
                        PERISCOPE_SOURCE_0_VAR_X: 'y',
                    },
                    defaults
                ),
            /PERISCOPE_SOURCE_0_VAR_X/
        );
    });

    it('rejects missing, extra and duplicate entries and unknown keys', () => {
        expectConfigError(() => parseSources({ PERISCOPE_SOURCE_N: '1' }, defaults), /PERISCOPE_SOURCE_0/);
        expectConfigError(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'a',
                        PERISCOPE_SOURCE_0_TYPE: 'redis',
                        PERISCOPE_SOURCE_0_HOST: 'h',
                        PERISCOPE_SOURCE_1_NAME: 'b',
                    },
                    defaults
                ),
            /PERISCOPE_SOURCE_1_NAME/
        );
        expectConfigError(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '1',
                        PERISCOPE_SOURCE_0_NAME: 'a',
                        PERISCOPE_SOURCE_0_TYPE: 'redis',
                        PERISCOPE_SOURCE_0_HOST: 'h',
                        PERISCOPE_SOURCE_0_SAS: 'x',
                    },
                    defaults
                ),
            /PERISCOPE_SOURCE_0_SAS.*unknown key/
        );
        // the keys of the first per-source roles stay unknown: a source names its roles with ROLES
        for (const key of ['REQUIRED_ROLE', 'DOWNLOAD_ROLE']) {
            expectConfigError(
                () =>
                    parseSources(
                        {
                            PERISCOPE_SOURCE_N: '1',
                            PERISCOPE_SOURCE_0_NAME: 'a',
                            PERISCOPE_SOURCE_0_TYPE: 'redis',
                            PERISCOPE_SOURCE_0_HOST: 'h',
                            [`PERISCOPE_SOURCE_0_${key}`]: 'Periscope.Other',
                        },
                        defaults
                    ),
                new RegExp(`PERISCOPE_SOURCE_0_${key}.*unknown key`)
            );
        }
        expectConfigError(
            () =>
                parseSources(
                    {
                        PERISCOPE_SOURCE_N: '2',
                        PERISCOPE_SOURCE_0_NAME: 'a',
                        PERISCOPE_SOURCE_0_TYPE: 'redis',
                        PERISCOPE_SOURCE_0_HOST: 'h',
                        PERISCOPE_SOURCE_1_NAME: 'a',
                        PERISCOPE_SOURCE_1_TYPE: 'redis',
                        PERISCOPE_SOURCE_1_HOST: 'h',
                    },
                    defaults
                ),
            /duplicate/
        );
        expectConfigError(
            () =>
                parseSources(
                    { PERISCOPE_SOURCE_N: '1', PERISCOPE_SOURCE_0_NAME: 'Bad Name', PERISCOPE_SOURCE_0_TYPE: 'redis' },
                    defaults
                ),
            /PERISCOPE_SOURCE_0_NAME/
        );
        expectConfigError(
            () =>
                parseSources(
                    { PERISCOPE_SOURCE_N: '1', PERISCOPE_SOURCE_0_NAME: 'l', PERISCOPE_SOURCE_0_TYPE: 'loganalytics' },
                    defaults
                ),
            /WORKSPACE_ID or RESOURCE_ID/
        );
    });
});

describe('global configuration', () => {
    it('reads the Oracle driver and additional CA certificates', () => {
        const certificate = readFileSync(new URL('../fixtures/tls-test.crt', import.meta.url), 'utf8');
        const defaults = loadConfig({});
        assert.equal(defaults.oracleDriver, 'thin');
        assert.deepEqual(defaults.extraCaCerts, []);
        const config = loadConfig({
            PERISCOPE_ORACLE_DRIVER: 'thick',
            PERISCOPE_EXTRA_CA_CERTS: `${certificate}\n${certificate}`,
        });
        assert.equal(config.oracleDriver, 'thick');
        assert.equal(config.extraCaCerts.length, 2);
        expectConfigError(() => loadConfig({ PERISCOPE_ORACLE_DRIVER: 'instant' }), /PERISCOPE_ORACLE_DRIVER/);
        expectConfigError(
            () => loadConfig({ PERISCOPE_EXTRA_CA_CERTS: 'not a certificate' }),
            /PERISCOPE_EXTRA_CA_CERTS/
        );
        expectConfigError(
            () =>
                loadConfig({
                    PERISCOPE_EXTRA_CA_CERTS: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----',
                }),
            /PERISCOPE_EXTRA_CA_CERTS/
        );
    });

    it('leaves expired results to the sweep, with the lifecycle rule of the Terraform module a day behind', () => {
        const module = readFileSync(new URL('../../terraform/main.tf', import.meta.url), 'utf8');
        assert.match(module, /PERISCOPE_RESULTS_RETENTION\s+= "P\$\{var\.results_retention_days\}D"/);
        assert.match(module, /delete_after_days_since_creation_greater_than = var\.results_retention_days \+ 1\n/);
    });

    it('defaults to stdio without auth and a filesystem store', () => {
        const config = loadConfig({});
        assert.equal(config.transport, 'stdio');
        assert.equal(config.auth.mode, 'none');
        assert.equal(config.results.store, 'filesystem');
        assert.equal(config.results.retentionMs, 24 * 3_600_000);
        assert.equal(config.results.partBytes, 16 * 1024 * 1024);
        assert.equal(config.auditLog, 'stderr');
    });

    it('takes requests without a configuration unless told to require one, which only http can', () => {
        const http = {
            PERISCOPE_TRANSPORT: 'http',
            PERISCOPE_AUTH: 'none',
            PERISCOPE_HOST: '127.0.0.1',
            PERISCOPE_RESULTS_STORE: 'filesystem',
        };
        assert.equal(loadConfig({}).configuration, 'optional');
        assert.equal(loadConfig(http).configuration, 'optional');
        assert.equal(loadConfig({ ...http, PERISCOPE_CONFIGURATION: 'optional' }).configuration, 'optional');
        assert.equal(loadConfig({ ...http, PERISCOPE_CONFIGURATION: 'required' }).configuration, 'required');
        assert.equal(loadConfig({ PERISCOPE_CONFIGURATION: 'optional' }).configuration, 'optional');
        // over stdio no request carries a configuration: a server that requires one would offer nothing, ever
        expectConfigError(() => loadConfig({ PERISCOPE_CONFIGURATION: 'required' }), /PERISCOPE_CONFIGURATION/);
        expectConfigError(() => loadConfig({ ...http, PERISCOPE_CONFIGURATION: 'always' }), /PERISCOPE_CONFIGURATION/);
    });

    it('requires Entra settings, a public URL and a signing key for http', () => {
        expectConfigError(() => loadConfig({ PERISCOPE_TRANSPORT: 'http' }), /PERISCOPE_AUTH_TENANT_ID/);
        expectConfigError(
            () =>
                loadConfig({
                    PERISCOPE_TRANSPORT: 'http',
                    PERISCOPE_AUTH_TENANT_ID: 't',
                    PERISCOPE_AUTH_CLIENT_ID: 'c',
                }),
            /PERISCOPE_PUBLIC_URL/
        );
        expectConfigError(
            () =>
                loadConfig({
                    PERISCOPE_TRANSPORT: 'http',
                    PERISCOPE_AUTH_TENANT_ID: 't',
                    PERISCOPE_AUTH_CLIENT_ID: 'c',
                    PERISCOPE_PUBLIC_URL: 'https://p.example.com',
                    PERISCOPE_RESULTS_ACCOUNT_URL: 'https://a.blob.core.windows.net',
                }),
            /PERISCOPE_SIGNING_KEY/
        );
    });

    it('reads the hosts of artifacts, and names a wrong one', () => {
        assert.deepEqual(loadConfig({}).artifactHosts, []);
        const value = 'https://lighttable.example.com=http://lighttable.internal:8080';
        assert.deepEqual(loadConfig({ PERISCOPE_ARTIFACT_HOSTS: value }).artifactHosts, [
            { publicOrigin: 'https://lighttable.example.com', origin: 'http://lighttable.internal:8080' },
        ]);
        expectConfigError(
            () => loadConfig({ PERISCOPE_ARTIFACT_HOSTS: 'http://lighttable.example.com' }),
            /PERISCOPE_ARTIFACT_HOSTS.*must use https/
        );
    });

    it('configures the entra broker with a federated token file or a secret', () => {
        const base = {
            PERISCOPE_TRANSPORT: 'http',
            PERISCOPE_AUTH: 'entra-broker',
            PERISCOPE_AUTH_TENANT_ID: '11111111-2222-3333-4444-555555555555',
            PERISCOPE_AUTH_CLIENT_ID: 'c',
            PERISCOPE_PUBLIC_URL: 'https://p.example.com',
            PERISCOPE_RESULTS_ACCOUNT_URL: 'https://a.blob.core.windows.net',
            PERISCOPE_SIGNING_KEY: 'k'.repeat(32),
        };
        expectConfigError(() => loadConfig(base), /PERISCOPE_AUTH_CLIENT_ASSERTION_FILE/);
        const federated = loadConfig({ ...base, AZURE_FEDERATED_TOKEN_FILE: '/var/run/token' });
        assert.equal(federated.auth.clientAssertionFile, '/var/run/token');
        assert.deepEqual(federated.auth.redirectUris, [
            'https://claude.ai/api/mcp/auth_callback',
            'https://claude.com/api/mcp/auth_callback',
        ]);
        assert.equal(federated.auth.sessionTtlMs, 30 * 86_400_000);
        assert.equal(loadConfig({ ...base, PERISCOPE_AUTH_CLIENT_SECRET: 's' }).auth.clientSecret, 's');
        assert.equal(
            loadConfig({ ...base, PERISCOPE_AUTH_ASSERTION_IDENTITY: 'mi-client-id' }).auth.assertionIdentity,
            'mi-client-id'
        );
        expectConfigError(
            () => loadConfig({ ...base, PERISCOPE_AUTH_CLIENT_SECRET: 's', PERISCOPE_AUTH_TENANT_ID: 'contoso.com' }),
            /PERISCOPE_AUTH_TENANT_ID/
        );
        expectConfigError(
            () =>
                loadConfig({
                    ...base,
                    PERISCOPE_AUTH_CLIENT_SECRET: 's',
                    PERISCOPE_PUBLIC_URL: 'https://p.example.com/periscope',
                }),
            /PERISCOPE_PUBLIC_URL/
        );
        const { PERISCOPE_SIGNING_KEY: _key, ...withoutKey } = base;
        expectConfigError(
            () => loadConfig({ ...withoutKey, PERISCOPE_AUTH_CLIENT_SECRET: 's' }),
            /PERISCOPE_SIGNING_KEY/
        );
        expectConfigError(
            () =>
                loadConfig({
                    ...base,
                    PERISCOPE_AUTH_CLIENT_SECRET: 's',
                    PERISCOPE_AUTH_REDIRECT_URIS: 'http://x.example.com/cb',
                }),
            /PERISCOPE_AUTH_REDIRECT_URIS/
        );
    });

    it('only allows disabled auth on localhost', () => {
        expectConfigError(() => loadConfig({ PERISCOPE_TRANSPORT: 'http', PERISCOPE_AUTH: 'none' }), /localhost/);
        const config = loadConfig({
            PERISCOPE_TRANSPORT: 'http',
            PERISCOPE_AUTH: 'none',
            PERISCOPE_HOST: '127.0.0.1',
            PERISCOPE_RESULTS_STORE: 'filesystem',
        });
        assert.equal(config.auth.mode, 'none');
    });
});
