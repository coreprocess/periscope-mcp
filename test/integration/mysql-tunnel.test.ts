import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { Client } from 'ssh2';
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from 'testcontainers';
import { parseSources } from '../../src/config/env.ts';
import type { MysqlSourceConfig } from '../../src/config/sources.ts';
import { WireGuardError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { MysqlAdapter } from '../../src/sources/mysql/adapter.ts';
import { connectSsh } from '../../src/sources/ssh/connection.ts';
import { createResultHarness, type ResultHarness } from '../helpers/results.ts';

const ROOT_PASSWORD = 'Periscope-Test-1';

const SETUP = [
    'CREATE DATABASE app CHARACTER SET utf8mb4',
    "CREATE USER 'writer'@'%' IDENTIFIED BY 'Writer-Test-1'",
    "GRANT ALL PRIVILEGES ON *.* TO 'writer'@'%'",
    `USE app; CREATE TABLE orders (id INT PRIMARY KEY, name VARCHAR(40))
              AS SELECT seq AS id, CONCAT('name-', seq) AS name FROM seq_1_to_3000`,
];

/** A statement that sends nothing before it is done, and is not done for a long time. */
const SLOW = 'SELECT SUM(CRC32(CONCAT(a.name, b.name, c.name))) FROM orders a, orders b, orders c';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A database that is reachable from the SSH server only: it has no port outside the network the two share, and its
 * name `db` means something only there.
 */
describe('mysql source through an ssh tunnel', () => {
    let network: StartedNetwork;
    let database: StartedTestContainer;
    let sshd: StartedTestContainer;
    let harness: ResultHarness;
    let hostKey: string;
    const adapters: MysqlAdapter[] = [];

    const sql = async (statement: string): Promise<string> => {
        const { output, exitCode } = await database.exec([
            'mariadb',
            '-uroot',
            `-p${ROOT_PASSWORD}`,
            '-N',
            '-e',
            statement,
        ]);
        assert.equal(exitCode, 0, output);
        return output.trim();
    };

    const atSshServer = async (script: string): Promise<string> => {
        const { output, exitCode } = await sshd.exec(['sh', '-c', script]);
        assert.equal(exitCode, 0, output);
        return output.trim();
    };

    const configOf = (keys: Record<string, string> = {}): MysqlSourceConfig => {
        const all: Record<string, string> = {
            NAME: 'erp',
            TYPE: 'mysql',
            HOST: 'db',
            DATABASE: 'app',
            USER: 'writer',
            PASSWORD: 'Writer-Test-1',
            SSL: 'disable',
            SSH_HOST: sshd.getHost(),
            SSH_PORT: String(sshd.getMappedPort(22)),
            SSH_USER: 'writer',
            SSH_PASSWORD: 'secret',
            SSH_HOST_KEY: hostKey,
            ...keys,
        };
        const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
        for (const [key, value] of Object.entries(all)) env[`PERISCOPE_SOURCE_0_${key}`] = value;
        const [config] = parseSources(env, { maxQueryDurationMs: 60_000, maxResultBytes: 1024 ** 3 });
        assert.ok(config?.type === 'mysql');
        return config;
    };

    const started = async (keys: Record<string, string> = {}): Promise<MysqlAdapter> => {
        const adapter = new MysqlAdapter(configOf(keys));
        adapters.push(adapter);
        await adapter.init(nullLoggers().log);
        return adapter;
    };

    const rowsOf = async (resultId: string) => {
        const window = await harness.service.readRows(resultId, 0, 10, undefined);
        return window.rows.map((row) => Object.fromEntries(window.columns.map((c, i) => [c, row[i]])));
    };

    /** The connections the SSH server holds for the user. */
    const sshConnections = async (): Promise<number> =>
        Number(await atSshServer("ps -o args | grep -c '[s]shd.*: writer' || true"));

    /** Statements of the user the database is running now. */
    const running = async (): Promise<number> =>
        Number(
            await sql("SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE USER = 'writer' AND COMMAND = 'Query'")
        );

    const until = async (what: string, reached: () => Promise<boolean>): Promise<void> => {
        for (let waited = 0; !(await reached()); waited += 100) {
            assert.ok(waited < 10_000, what);
            await sleep(100);
        }
    };

    before(async () => {
        network = await new Network().start();
        const image = await GenericContainer.fromDockerfile(join(import.meta.dirname, '../fixtures/sshd')).build(
            'periscope-test-sshd',
            { deleteOnExit: false }
        );
        [database, sshd] = await Promise.all([
            new GenericContainer('mariadb:11.8')
                .withEnvironment({ MARIADB_ROOT_PASSWORD: ROOT_PASSWORD })
                .withNetwork(network)
                .withNetworkAliases('db')
                // the image starts a first server to set itself up, then the real one
                .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2).withStartupTimeout(300_000))
                .start(),
            image.withNetwork(network).withExposedPorts(22).withWaitStrategy(Wait.forListeningPorts()).start(),
        ]);
        await until('the database answers', () =>
            database.exec(['mariadb', '-uroot', `-p${ROOT_PASSWORD}`, '-e', 'SELECT 1']).then((r) => r.exitCode === 0)
        );
        for (const statement of SETUP) await sql(statement);
        hostKey = (await atSshServer('ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub')).split(' ')[1] as string;
        harness = await createResultHarness();
    });

    afterEach(async () => {
        for (const adapter of adapters.splice(0)) await adapter.close();
    });

    after(async () => {
        await harness?.dispose();
        await Promise.all([database?.stop(), sshd?.stop()]);
        await network?.stop();
    });

    it('reads a database that only the SSH server reaches, and leaves no connection behind', async () => {
        const adapter = await started();
        assert.match(JSON.stringify(adapter.info().readOnlyLayers), /SSH tunnel/);
        const resultId = await harness.run(adapter, 'SELECT id, name FROM orders WHERE id <= ? ORDER BY id', [2]);
        assert.deepEqual(await rowsOf(resultId), [
            { id: 1, name: 'name-1' },
            { id: 2, name: 'name-2' },
        ]);
        const described = (await adapter.describe('app', undefined)) as { objects: { name: string }[] };
        assert.deepEqual(
            described.objects.map((object) => object.name),
            ['orders']
        );
        // the tunnel of a connection ends with it
        await until('SSH connections stayed behind', async () => (await sshConnections()) === 0);
    });

    it('encrypts to the database inside the tunnel when asked to', async () => {
        const adapter = await started({ SSL: 'no-verify' });
        const cipher = await harness.run(
            adapter,
            "SELECT VARIABLE_VALUE AS cipher FROM information_schema.SESSION_STATUS WHERE VARIABLE_NAME = 'Ssl_cipher'"
        );
        assert.match(String((await rowsOf(cipher))[0]?.cipher), /^(TLS_|ECDHE-|DHE-)/);
        // the certificate is checked against the name of the database, not of the SSH server
        const verified = new MysqlAdapter(configOf({ SSL: 'verify-full' }));
        await assert.rejects(verified.init(nullLoggers().log), /self[- ]signed|unable to verify|certificate/i);
    });

    it('ends a cancelled statement at the database and closes its tunnel', async () => {
        const adapter = await started();
        const prepared = await adapter.validate(SLOW, [], {});
        const resultId = await harness.service.start(adapter, prepared, { oid: 'test', roles: new Set() });
        await until('the statement did not start', async () => (await running()) === 1);
        assert.ok((await sshConnections()) > 0);
        await harness.service.cancel(resultId);
        await until('the statement still runs', async () => (await running()) === 0);
        await until('SSH connections stayed behind', async () => (await sshConnections()) === 0);
    });

    it('does not start through a server that presents another host key', async () => {
        const adapter = new MysqlAdapter(configOf({ SSH_HOST_KEY: `SHA256:${'A'.repeat(43)}` }));
        await assert.rejects(adapter.init(nullLoggers().log), /host key SHA256:.+ which is not one of/);
    });

    it('opens one connection to the database on a tunnel, and nothing else', async () => {
        const { ssh } = configOf();
        assert.ok(ssh);
        const done = (): void => undefined;
        /** Tries something on a guarded connection and reports what stopped it, unless the connection does. */
        type Attempt = (client: Client, stopped: (error: unknown) => void) => void;
        const attempts: [string, Attempt][] = [
            ['forward to another host', (client) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', 22, done)],
            ['forward to another port of the database', (client) => client.forwardOut('127.0.0.1', 0, 'db', 22, done)],
            ['run a command', (client) => client.exec('touch /tmp/evil-exec', done)],
            ['open a shell', (client) => client.shell(done)],
            ['open sftp', (client) => client.sftp(done)],
            ['forward a port from there', (client) => client.forwardIn('127.0.0.1', 0, done)],
            ['forward a socket', (client) => client.openssh_forwardOutStreamLocal('/tmp/evil.sock', done)],
            [
                'a second connection to the database',
                (client, stopped) => {
                    client.forwardOut('127.0.0.1', 0, 'db', 3306, (error) => {
                        try {
                            if (error) throw error;
                            client.forwardOut('127.0.0.1', 0, 'db', 3306, done);
                        } catch (thrown) {
                            stopped(thrown);
                        }
                    });
                },
            ],
        ];
        for (const [name, attempt] of attempts) {
            const client = await connectSsh('erp', ssh, { kind: 'forward', host: 'db', port: 3306 });
            const outcome = await new Promise<unknown>((resolve) => {
                client.once('error', resolve);
                setTimeout(() => resolve(new Error('nothing kept it from being sent')), 5_000).unref();
                try {
                    attempt(client, resolve);
                } catch (error) {
                    resolve(error);
                }
            });
            client.destroy();
            assert.ok(outcome instanceof WireGuardError, `${name}: ${String(outcome)}`);
        }
        assert.equal(await atSshServer('ls /tmp | grep -c evil || true'), '0');
        // a control: the same user does all of that on a connection without the guard
        const plain = new Client();
        await new Promise<void>((resolve, reject) => {
            plain.once('ready', resolve).once('error', reject);
            plain.connect({ host: ssh.host, port: ssh.port, username: ssh.user, password: ssh.password });
        });
        await new Promise<void>((resolve, reject) => {
            plain.exec('touch /tmp/control', (error, channel) => {
                if (error) reject(error);
                else channel.once('close', () => resolve()).resume();
            });
        });
        await new Promise<void>((resolve, reject) => {
            plain.forwardOut('127.0.0.1', 0, '127.0.0.1', 22, (error) => (error ? reject(error) : resolve()));
        });
        plain.destroy();
        assert.equal(await atSshServer('ls /tmp | grep -c control'), '1');
    });
});
