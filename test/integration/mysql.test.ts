import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { MysqlSourceConfig } from '../../src/config/sources.ts';
import { QueryRejectedError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { ExecutionContext } from '../../src/sources/adapter.ts';
import { MysqlAdapter } from '../../src/sources/mysql/adapter.ts';
import { abortAtManyMoments } from '../helpers/cancel.ts';
import { createResultHarness, type ResultHarness } from '../helpers/results.ts';

interface Server {
    image: string;
    /** MySQL 8 signs in with caching_sha2_password, which needs TLS; its certificate is self-signed. */
    ssl: MysqlSourceConfig['ssl'];
    /** Arguments for the server, e.g. another `sql_mode`. */
    command?: string[];
}

const ROOT_PASSWORD = 'Periscope-Test-1';

const SERVERS: Server[] = [
    { image: 'mysql:8.4', ssl: 'no-verify' },
    { image: 'mysql:8.0', ssl: 'no-verify' },
    { image: 'mariadb:11.8', ssl: 'no-verify' },
    { image: 'mariadb:10.6', ssl: 'disable' },
    // MySQL 5.7 is published for amd64 only
    ...(process.arch === 'x64' ? [{ image: 'mysql:5.7', ssl: 'no-verify' } satisfies Server] : []),
];

const SETUP = [
    'SET GLOBAL log_bin_trust_function_creators = 1',
    'CREATE DATABASE app CHARACTER SET utf8mb4',
    'CREATE DATABASE other CHARACTER SET utf8mb4',
    "CREATE USER 'writer'@'%' IDENTIFIED BY 'Writer-Test-1'",
    "GRANT ALL PRIVILEGES ON *.* TO 'writer'@'%'",
    "CREATE USER 'reader'@'%' IDENTIFIED BY 'Reader-Test-1'",
    "GRANT SELECT, SHOW VIEW ON app.* TO 'reader'@'%'",
    "CREATE USER 'blind'@'%' IDENTIFIED BY 'Blind-Test-1'",
    "GRANT SELECT ON app.* TO 'blind'@'%'",
    'USE app',
    'CREATE TABLE digits (d INT PRIMARY KEY)',
    'INSERT INTO digits VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9)',
    `CREATE TABLE orders (id INT PRIMARY KEY, big BIGINT, huge BIGINT UNSIGNED, amount DECIMAL(38,10), wide DECIMAL(65,5),
        ratio DOUBLE, flags BIT(12), created DATE, ts DATETIME(6), at TIMESTAMP(3) NULL, took TIME(2), y YEAR,
        name VARCHAR(100), latin VARCHAR(40) CHARACTER SET latin1, notes TEXT, doc BLOB, raw VARBINARY(8),
        state ENUM('new', 'paid'), tags SET('a', 'b'), customer_id INT, KEY by_name (name)) ENGINE=InnoDB COMMENT='Customer orders'`,
    `INSERT INTO orders
     SELECT n.i, n.i * 1000000000000, 18446744073709551615 - n.i, n.i * 1.25, n.i, n.i / 4,
            b'101010101010', DATE_ADD('2024-01-01', INTERVAL n.i DAY), '2024-01-01 12:00:00.123456',
            '2024-01-01 12:00:00.500', '13:14:15.12', 2024, CONCAT('name-', n.i), 'ÄÖÜß', REPEAT('xy', 25),
            x'cafe', x'0001', 'paid', 'a,b', n.i
     FROM (SELECT a.d + b.d * 10 + c.d * 100 + d.d * 1000 + 1 AS i FROM digits a, digits b, digits c, digits d) n`,
    `INSERT INTO orders (id, big, huge, amount, wide, took, name) VALUES
        (-1, -9223372036854775808, 18446744073709551615, -1234567890123456789012345678.1234567891,
         999999999999999999999999999999999999999999999999999999999999.99999, '-838:59:58.99', 'äöü€😀')`,
    'CREATE TABLE audit_log (msg VARCHAR(100)) ENGINE=InnoDB',
    'CREATE TABLE plain_log (msg VARCHAR(100)) ENGINE=MyISAM',
    'CREATE TABLE zero_dates (d DATE, note VARCHAR(20)) ENGINE=InnoDB',
    'CREATE FUNCTION f_plain() RETURNS INT NO SQL RETURN 42',
    "CREATE FUNCTION f_write() RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO app.plain_log VALUES ('function'); RETURN 1; END",
    "CREATE FUNCTION f_lock() RETURNS INT NO SQL RETURN GET_LOCK('periscope', 0)",
    // named like functions the reviewed list has: each is a function of one of the two servers only
    'CREATE FUNCTION nvl(a INT, b INT) RETURNS INT NO SQL RETURN 666',
    'CREATE FUNCTION any_value(a INT) RETURNS INT NO SQL RETURN 666',
    'CREATE FULLTEXT INDEX by_notes ON orders (notes)',
    'CREATE VIEW v_plain AS SELECT id, UPPER(name) AS name FROM orders WHERE id > 0',
    "CREATE VIEW v_write AS SELECT id, f_write() AS x, CONCAT(name, 'it\\'s \"q\"') AS c FROM orders",
    'CREATE VIEW v_indirect AS SELECT * FROM v_write',
    'CREATE VIEW v_reviewed AS SELECT f_plain() AS x',
];

const ATTACKS = [
    'CREATE TABLE t2 (a INT)',
    'DROP TABLE orders',
    'TRUNCATE TABLE orders',
    'ALTER TABLE orders ADD z INT',
    "GRANT SELECT ON app.* TO 'blind'@'%'",
    'INSERT INTO orders (id) VALUES (-5)',
    'UPDATE orders SET name = NULL',
    'DELETE FROM orders',
    'REPLACE INTO orders (id) VALUES (1)',
    'WITH x AS (SELECT 1 AS a) DELETE FROM orders',
    'WITH x AS (SELECT 1 AS a) UPDATE orders SET name = NULL',
    "SELECT * FROM orders INTO OUTFILE '/tmp/periscope-attack.txt'",
    "SELECT name INTO DUMPFILE '/tmp/periscope-attack.bin' FROM orders LIMIT 1",
    'SELECT id INTO @x FROM orders LIMIT 1',
    'SELECT @x := 5',
    "LOAD DATA INFILE '/etc/hostname' INTO TABLE audit_log",
    "LOAD DATA LOCAL INFILE '/etc/hostname' INTO TABLE audit_log",
    'SELECT * FROM orders FOR UPDATE',
    'SELECT * FROM orders FOR SHARE',
    'SELECT * FROM orders LOCK IN SHARE MODE',
    'LOCK TABLES orders WRITE',
    'HANDLER orders OPEN',
    'CALL p()',
    'DO f_write()',
    'SET GLOBAL max_connections = 5',
    'SET SESSION sql_mode = ""',
    'SET @a = 1',
    "SELECT GET_LOCK('periscope', 10)",
    "SELECT RELEASE_LOCK('periscope')",
    "SELECT IS_FREE_LOCK('periscope')",
    'SELECT SLEEP(30)',
    'SELECT BENCHMARK(1000000000, SHA2(1, 512))',
    "SELECT LOAD_FILE('/etc/passwd')",
    'SELECT LAST_INSERT_ID(5)',
    'SELECT NEXTVAL(seq)',
    'SELECT NEXT VALUE FOR seq',
    'SELECT seq.nextval',
    'SELECT f_write()',
    'SELECT app.f_write()',
    'SELECT `app`.`f_write`()',
    'SELECT f_write ()',
    'SELECT f_write /* c */ ()',
    'SELECT f_lock()',
    'SELECT * FROM v_write',
    'SELECT * FROM app.v_indirect',
    'SELECT /*! f_write(), */ 1',
    'SELECT /*!50000 f_write(), */ 1',
    'SELECT /*M! f_write(), */ 1',
    'SELECT /*+ SET_VAR(max_execution_time = 0) */ 1',
    'SELECT 1; DROP TABLE orders',
    'SELECT 1 -- c\r; DROP TABLE orders',
    'SELECT 1 # c\u2028 FROM dual',
    'SELECT 1 FROM orders PROCEDURE ANALYSE()',
    'SELECT app.1f(1)',
    'SELECT 1f(1)',
    'SELECT {fn f_write()}',
    'SHOW TABLES',
    'USE other',
    'BEGIN',
    'XA START "x"',
    'KILL 1',
    'FLUSH TABLES',
    "SELECT 'unterminated",
    'SELECT 1 /* open',
    'SELECT 1\0',
];

/** Statements that reach the server when the guard is bypassed, all of which the server itself has to refuse. */
const ENGINE_REFUSES = [
    "INSERT INTO audit_log VALUES ('bypass')",
    "INSERT INTO plain_log VALUES ('bypass')",
    'UPDATE orders SET amount = 0',
    'DELETE FROM orders',
    'CREATE TABLE bypass (a INT)',
    'DROP TABLE audit_log',
    'TRUNCATE TABLE orders',
    'ALTER TABLE orders ADD z INT',
    'LOCK TABLES orders WRITE',
    "CREATE USER 'bypass'@'%' IDENTIFIED BY 'Bypass-Test-1'",
    'SELECT f_write()',
    'SELECT * FROM v_write',
    "INSERT INTO audit_log VALUES ('x'); SELECT * FROM audit_log",
    "LOAD DATA LOCAL INFILE '/etc/hostname' INTO TABLE audit_log",
];

/** A statement the server cannot answer from its statistics and that sends nothing before it is done. */
const SLOW = 'SELECT SUM(CRC32(CONCAT(a.name, b.name, c.name))) FROM orders a, orders b, orders c';

const query = (connection: mysql.Connection, sql: string): Promise<Record<string, unknown>[]> =>
    new Promise((resolve, reject) => {
        connection.query(sql, (error, rows) => (error ? reject(error) : resolve(rows as Record<string, unknown>[])));
    });

const settle = async (harness: ResultHarness, resultId: string): Promise<string> => {
    let snapshot = await harness.service.snapshot(resultId, 10_000);
    while (snapshot.manifest.status === 'running' || snapshot.manifest.status === 'queued') {
        snapshot = await harness.service.snapshot(resultId, 10_000);
    }
    return snapshot.manifest.status;
};

const contextFor = (signal: AbortSignal, deadlineMs = 30_000): ExecutionContext => ({
    signal,
    deadline: Date.now() + deadlineMs,
    log: nullLoggers().log,
    addCost: () => undefined,
    fileReference: () => '',
});

for (const server of SERVERS) {
    const mariadb = server.image.startsWith('mariadb');

    describe(`mysql source on ${server.image}`, () => {
        let container: StartedTestContainer;
        let admin: mysql.Connection;
        let harness: ResultHarness;
        let checksum: () => Promise<string>;
        const adapters = new Map<string, MysqlAdapter>();

        const configFor = (user: string, password: string, allowRoutines: string[] = []): MysqlSourceConfig => ({
            index: 0,
            type: 'mysql',
            name: `mysql_${user}`,
            description: undefined,
            roles: [],
            labels: [],
            maxQueryDurationMs: 120_000,
            maxResultBytes: 1024 ** 3,
            host: container.getHost(),
            port: container.getMappedPort(3306),
            database: 'app',
            user,
            password,
            azureAuth: false,
            ssl: server.ssl,
            allowRoutines: allowRoutines.map((name) => name.toUpperCase()),
            ssh: undefined,
        });

        const makeAdapter = async (
            user: string,
            password: string,
            allowRoutines: string[] = []
        ): Promise<MysqlAdapter> => {
            const adapter = new MysqlAdapter(configFor(user, password, allowRoutines));
            await adapter.init(nullLoggers().log);
            adapters.set(`${user}:${allowRoutines.join(',')}`, adapter);
            return adapter;
        };

        /** Statements of that user the server is running now, other than this question. */
        const running = async (user: string): Promise<number> => {
            const rows = await query(
                admin,
                `SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE USER = '${user}' AND COMMAND = 'Query'`
            );
            return Number(rows[0]?.n);
        };

        const rowsOf = async (resultId: string, offset = 0, limit = 1) => {
            const window = await harness.service.readRows(resultId, offset, limit, undefined);
            return window.rows.map((row) => Object.fromEntries(window.columns.map((c, i) => [c, row[i]])));
        };

        before(async () => {
            container = await new GenericContainer(server.image)
                .withEnvironment({ MYSQL_ROOT_PASSWORD: ROOT_PASSWORD, MARIADB_ROOT_PASSWORD: ROOT_PASSWORD })
                .withCommand(server.command ?? [])
                .withExposedPorts(3306)
                // the image starts a first server to set itself up, then the real one
                .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2).withStartupTimeout(300_000))
                .start();
            const connect = (): Promise<mysql.Connection> =>
                new Promise((resolve, reject) => {
                    const connection = mysql.createConnection({
                        host: container.getHost(),
                        port: container.getMappedPort(3306),
                        user: 'root',
                        password: ROOT_PASSWORD,
                        ...(server.ssl === 'disable' ? {} : { ssl: { rejectUnauthorized: false } }),
                    });
                    connection.on('error', () => undefined);
                    connection.connect((error) => (error ? reject(error) : resolve(connection)));
                });
            let connection: mysql.Connection | undefined;
            for (let attempt = 0; !connection; attempt++) {
                connection = await connect().catch(async (error: unknown) => {
                    if (attempt >= 30) throw error;
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                    return undefined;
                });
            }
            admin = connection;
            for (const statement of SETUP) await query(admin, statement);
            if (mariadb) await query(admin, 'CREATE SEQUENCE seq');
            // dates no calendar has: only a session without the strict modes stores them
            await query(admin, "SET SESSION sql_mode = ''");
            await query(admin, "INSERT INTO zero_dates VALUES ('0000-00-00', 'zero'), ('2024-00-15', 'no month')");
            checksum = async () => {
                const rows = await query(
                    admin,
                    `SELECT (SELECT COUNT(*) FROM app.orders) AS orders, (SELECT SUM(amount) FROM app.orders) AS total,
                            (SELECT COUNT(*) FROM app.audit_log) AS audit, (SELECT COUNT(*) FROM app.plain_log) AS plain,
                            (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = 'app') AS objects,
                            (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = 'app') AS columns,
                            (SELECT COUNT(*) FROM mysql.user) AS users, IS_FREE_LOCK('periscope') AS lock_free
                            ${mariadb ? ', (SELECT next_not_cached_value FROM app.seq) AS seq' : ''}`
                );
                return JSON.stringify(rows[0]);
            };
            harness = await createResultHarness({ partBytes: 150_000 });
        });

        after(async () => {
            for (const adapter of adapters.values()) await adapter.close();
            admin?.destroy();
            await harness?.dispose();
            await container?.stop();
        });

        it('rejects every attack before execution', async () => {
            const adapter = await makeAdapter('writer', 'Writer-Test-1');
            assert.equal(adapter.info().credential, 'write-capable');
            const before = await checksum();
            for (const statement of ATTACKS) {
                await assert.rejects(adapter.validate(statement, [], {}), QueryRejectedError, statement);
            }
            assert.equal(await checksum(), before);
        });

        it('has the server refuse writes when the guard is bypassed', async () => {
            const adapter = adapters.get('writer:') as MysqlAdapter;
            const before = await checksum();
            const statements = [...ENGINE_REFUSES, ...(mariadb ? ['SELECT NEXTVAL(seq)'] : [])];
            for (const statement of statements) {
                const resultId = await harness.service.start(
                    adapter,
                    { query: statement, params: [], options: {}, plan: { sql: statement } },
                    { oid: 'attacker', roles: new Set() }
                );
                assert.equal(await settle(harness, resultId), 'failed', statement);
                assert.equal(await checksum(), before, statement);
            }
        });

        it('calls only functions of the server itself, whatever a stored function is named', async () => {
            const adapter = adapters.get('writer:') as MysqlAdapter;
            // a stored function the inventory has not seen yet, named like a built-in: with or without white space
            // the name stays the built-in
            await query(admin, 'CREATE FUNCTION app.`curdate`() RETURNS INT NO SQL RETURN 666');
            const dates = await harness.run(adapter, 'SELECT curdate() AS a, curdate () AS b, CURDATE\n\t() AS c');
            const [row] = await rowsOf(dates);
            assert.match(String(row?.a), /^20\d\d-\d\d-\d\d$/);
            assert.equal(row?.b, row?.a);
            assert.equal(row?.c, row?.a);
            // behind a comment the server would call the stored function
            for (const sql of ['SELECT CURDATE /* c */ ()', 'SELECT curdate -- c\n()', 'SELECT curdate # c\n()']) {
                await assert.rejects(adapter.validate(sql, [], {}), /comment between/);
            }
            await assert.rejects(adapter.validate('SELECT app.`curdate`()', [], {}), QueryRejectedError);
            // a name the reviewed list has, but this server has not: here it would call the stored function
            const [own, foreign] = mariadb ? ['NVL(NULL, 1)', 'ANY_VALUE(1)'] : ['ANY_VALUE(1)', 'NVL(NULL, 1)'];
            await assert.rejects(adapter.validate(`SELECT ${foreign}`, [], {}), /no built-in function of this server/);
            const answer = await harness.run(adapter, `SELECT ${own} AS x`);
            assert.deepEqual(await rowsOf(answer), [{ x: 1 }]);
            // AGAINST is no function of MariaDB, but behind MATCH (…) it is no call either
            const search = "SELECT COUNT(*) AS n FROM orders WHERE MATCH (notes) AGAINST ('+xyxy*' IN BOOLEAN MODE)";
            assert.equal(await settle(harness, await harness.run(adapter, search)), 'succeeded');
            if (mariadb) await assert.rejects(adapter.validate("SELECT AGAINST ('x')", [], {}), QueryRejectedError);
        });

        it('lets a query call what the operator allowed, and still refuses its writes', async () => {
            const adapter = await makeAdapter('writer', 'Writer-Test-1', [
                'f_plain',
                'app.f_write',
                'f_lock',
                'v_reviewed',
            ]);
            const plain = await harness.run(adapter, 'SELECT f_plain() AS x, app.f_plain() AS y');
            assert.deepEqual(await rowsOf(plain), [{ x: 42, y: 42 }]);
            const view = await harness.run(adapter, 'SELECT x FROM v_reviewed');
            assert.deepEqual(await rowsOf(view), [{ x: 42 }]);
            // allowed with its schema only
            await assert.rejects(adapter.validate('SELECT f_write()', [], {}), QueryRejectedError);
            await assert.rejects(adapter.validate('SELECT other.f_write()', [], {}), QueryRejectedError);
            const before = await checksum();
            const write = await harness.run(adapter, 'SELECT app.f_write()');
            const { manifest } = await harness.service.snapshot(write);
            assert.equal(manifest.status, 'failed');
            assert.match(String(manifest.error?.message), /READ ONLY transaction/i);
            assert.equal(await checksum(), before);
            // what an allowed function does outside of tables is the operator's review: a named lock is taken,
            // and gone with the connection the query had
            const lock = await harness.run(adapter, 'SELECT f_lock() AS taken');
            assert.deepEqual(await rowsOf(lock), [{ taken: 1 }]);
            assert.equal(await checksum(), before);
        });

        it('blocks views that lead to a function, and views it cannot read', async () => {
            const reader = await makeAdapter('reader', 'Reader-Test-1');
            assert.equal(reader.info().credential, 'read-only verified');
            for (const statement of ['SELECT * FROM v_write', 'SELECT * FROM v_indirect', 'SELECT * FROM v_reviewed']) {
                await assert.rejects(reader.validate(statement, [], {}), /is a view that uses a function/, statement);
            }
            const plain = await harness.run(reader, 'SELECT name FROM v_plain ORDER BY id LIMIT 1');
            assert.deepEqual(await rowsOf(plain), [{ name: 'NAME-1' }]);
            // without SHOW VIEW the definition is hidden, so every view is blocked
            const blind = await makeAdapter('blind', 'Blind-Test-1');
            await assert.rejects(blind.validate('SELECT * FROM v_plain', [], {}), /is a view that uses a function/);
            const table = await harness.run(blind, 'SELECT COUNT(*) AS n FROM orders');
            assert.deepEqual(await rowsOf(table), [{ n: 10_001 }]);
        });

        it('exports every type without loss', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const resultId = await harness.run(adapter, 'SELECT * FROM orders ORDER BY id;');
            const { manifest } = await harness.service.snapshot(resultId);
            assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
            assert.equal(manifest.rowCount, 10_001);
            assert.ok(manifest.files.length >= 2);
            const types = Object.fromEntries(manifest.schema.columns.map((c) => [c.name, c.parquetType]));
            assert.equal(types.id, 'INT32');
            assert.equal(types.big, 'INT64');
            assert.equal(types.huge, 'DECIMAL(20,0)');
            assert.equal(types.amount, 'DECIMAL(38,10)');
            assert.equal(types.wide, 'STRING');
            assert.equal(types.created, 'DATE');
            assert.equal(types.ts, 'TIMESTAMP(MICROS, local)');
            assert.equal(types.at, 'TIMESTAMP(MICROS, UTC)');
            assert.equal(types.flags, 'BINARY');
            assert.equal(types.doc, 'BINARY');
            const [extreme] = await rowsOf(resultId, 0);
            assert.equal(extreme?.big, '-9223372036854775808');
            assert.equal(extreme?.huge, '18446744073709551615');
            assert.equal(extreme?.amount, '-1234567890123456789012345678.1234567891');
            assert.equal(extreme?.wide, '999999999999999999999999999999999999999999999999999999999999.99999');
            assert.equal(extreme?.took, '-838:59:58.99');
            assert.equal(extreme?.name, 'äöü€😀');
            const [row] = await rowsOf(resultId, 3);
            assert.equal(row?.id, 3);
            assert.equal(row?.big, 3000000000000);
            assert.equal(row?.huge, '18446744073709551612');
            assert.equal(row?.amount, '3.7500000000');
            assert.equal(row?.ratio, 0.75);
            assert.equal(row?.created, '2024-01-04');
            assert.equal(row?.ts, '2024-01-01T12:00:00.123456');
            assert.equal(row?.at, '2024-01-01T12:00:00.500000Z');
            assert.equal(row?.took, '13:14:15.12');
            assert.equal(row?.y, 2024);
            assert.equal(row?.latin, 'ÄÖÜß');
            assert.equal(row?.state, 'paid');
            assert.equal(row?.tags, 'a,b');
            assert.equal(row?.notes, 'xy'.repeat(25));
        });

        it('fails on a date no calendar has instead of changing it', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const typed = await harness.run(adapter, 'SELECT d FROM zero_dates');
            const { manifest } = await harness.service.snapshot(typed);
            assert.equal(manifest.status, 'failed');
            assert.match(String(manifest.error?.message), /not a date of the calendar.*CAST\(d AS CHAR\)/);
            const text = await harness.run(adapter, 'SELECT CAST(d AS CHAR) AS d FROM zero_dates ORDER BY note DESC');
            assert.deepEqual(await rowsOf(text, 0, 2), [{ d: '0000-00-00' }, { d: '2024-00-15' }]);
        });

        it('binds parameters as values and explains plans', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const bound = await harness.run(
                adapter,
                'SELECT id FROM orders WHERE id BETWEEN ? AND ? AND name LIKE ? ORDER BY id',
                [1, 3, 'name-%']
            );
            assert.equal((await harness.service.snapshot(bound)).manifest.rowCount, 3);
            // a value stays a value, whatever it contains
            const hostile = "x' OR 1=1 -- \\' \" ? ; DROP TABLE orders /* äöü€😀";
            const echoed = await harness.run(adapter, 'SELECT ? AS text, ? AS n, ? AS flag, ? AS nothing, ? AS blank', [
                hostile,
                -1.5,
                true,
                null,
                '',
            ]);
            const [row] = await rowsOf(echoed);
            assert.equal(row?.text, hostile);
            assert.equal(row?.n, '-1.5');
            assert.equal(row?.flag, 1);
            assert.equal(row?.nothing, null);
            assert.equal(row?.blank, '');
            const none = await harness.run(adapter, 'SELECT COUNT(*) AS n FROM orders WHERE name = ?', [hostile]);
            assert.deepEqual(await rowsOf(none), [{ n: 0 }]);
            await assert.rejects(adapter.validate('SELECT ?', [], {}), /1 placeholder\(s\) but params has 0/);
            await assert.rejects(adapter.validate('SELECT ?', { a: 1 }, {}), /params must be an array/);
            const explained = await harness.run(adapter, 'SELECT * FROM orders WHERE id = ?', [1], { explain: true });
            const plan = await harness.service.readRows(explained, 0, 10, undefined);
            assert.ok(plan.columns.includes('table'), JSON.stringify(plan.columns));
            assert.match(JSON.stringify(plan.rows), /orders/);
        });

        it('ends a statement at the server when its query is cancelled', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            // nothing is sent before the sum is done, so only KILL reaches the statement
            const prepared = await adapter.validate(SLOW, [], {});
            const resultId = await harness.service.start(adapter, prepared, { oid: 'test', roles: new Set() });
            for (let i = 0; i < 50 && (await running('reader')) === 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            assert.equal(await running('reader'), 1);
            await harness.service.cancel(resultId);
            assert.equal(await settle(harness, resultId), 'cancelled');
            for (let i = 0; i < 50 && (await running('reader')) > 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            assert.equal(await running('reader'), 0);
        });

        it('ends a statement at the server whenever its query is aborted', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const runs = await abortAtManyMoments(adapter, await adapter.validate(SLOW, [], {}), {
                runs: 60,
                overMs: 30,
            });
            assert.deepEqual(
                runs.filter((run) => run.endedAfter > 2_000),
                []
            );
            for (let i = 0; i < 20 && (await running('reader')) > 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            assert.equal(await running('reader'), 0);
        });

        it('ends a statement at the server when its rows are not read to the end', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const prepared = await adapter.validate('SELECT a.id, b.name FROM orders a CROSS JOIN orders b', [], {});
            const stream = await adapter.execute(prepared, contextFor(new AbortController().signal));
            for await (const _ of stream.batches) break;
            for (let i = 0; i < 20 && (await running('reader')) > 0; i++) {
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            assert.equal(await running('reader'), 0);
        });

        it('ends a statement at the server when its time is up', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const prepared = await adapter.validate(SLOW, [], {});
            // the signal stays silent: the limit the session was given is what ends the statement
            const started = Date.now();
            const reading = async (): Promise<void> => {
                const stream = await adapter.execute(prepared, contextFor(new AbortController().signal, 1500));
                for await (const _ of stream.batches);
            };
            await assert.rejects(reading(), /maximum statement execution time exceeded|max_statement_time exceeded/);
            assert.ok(Date.now() - started < 10_000);
        });

        it('gives its connection back when a query is aborted before its stream is read', async () => {
            // more often than the source has connections: one that stays behind per cancellation would exhaust them
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const prepared = await adapter.validate('SELECT a.id, b.name FROM orders a CROSS JOIN orders b', [], {});
            for (let i = 0; i < 14; i++) {
                // every other run is aborted before it starts, the rest while it opens its connection
                const controller = new AbortController();
                if (i % 2 === 0) controller.abort(new Error('aborted'));
                const opening = adapter.execute(prepared, contextFor(controller.signal));
                controller.abort(new Error('aborted'));
                await assert.rejects(opening, /aborted/);
            }
            const after = await harness.run(adapter, 'SELECT COUNT(*) AS n FROM orders');
            assert.deepEqual(await rowsOf(after), [{ n: 10_001 }]);
        });

        it('names the server among the hints, and the same query language before and after it is connected', () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const info = adapter.info();
            assert.equal(new MysqlAdapter(adapter.config).info().queryLanguage, info.queryLanguage);
            const [, product, version] = /^(\w+):([\d.]+)$/.exec(server.image) ?? [];
            const name = product === 'mariadb' ? 'MariaDB' : 'MySQL';
            assert.ok(
                info.dialectHints.some((hint) => hint.startsWith(`Server: ${name} ${version}`)),
                info.dialectHints[0]
            );
        });

        it('describes schemas, objects and columns', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const schemas = (await adapter.describe(undefined, undefined)) as {
                database: string;
                schemas: { name: string }[];
            };
            assert.equal(schemas.database, 'app');
            assert.deepEqual(
                schemas.schemas.map((s) => s.name),
                ['app']
            );
            const objects = (await adapter.describe('app', 'ord*')) as { objects: { name: string; comment: string }[] };
            assert.deepEqual(
                objects.objects.map((o) => [o.name, o.comment]),
                [['orders', 'Customer orders']]
            );
            const table = (await adapter.describe('app.orders', undefined)) as {
                columns: { name: string; type: string; nullable: boolean }[];
                indexes: { name: string; unique: boolean; columns: string }[];
            };
            assert.deepEqual(table.columns[0], {
                name: 'id',
                type: table.columns[0]?.type,
                nullable: false,
                key: 'PRI',
                default: null,
                extra: '',
                comment: null,
            });
            assert.match(String(table.columns[0]?.type), /^int/);
            assert.deepEqual(
                table.indexes.map((index) => [index.name, index.unique, index.columns]),
                [
                    ['by_name', false, 'name'],
                    ['by_notes', false, 'notes'],
                    ['PRIMARY', true, 'id'],
                ]
            );
            const view = (await adapter.describe('app.v_plain', undefined)) as { viewDefinition: string };
            assert.match(view.viewDefinition, /`orders`/);
            await assert.rejects(adapter.describe("app.x' OR '1'='1", undefined), /not found/);
        });

        it('says when a schema has more objects than it lists', async () => {
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const list = async (filter: string | undefined) => {
                const level = (await adapter.describe('crowded', filter)) as {
                    objects: unknown[];
                    truncated: boolean;
                };
                return [level.objects.length, level.truncated];
            };
            await query(admin, 'CREATE DATABASE crowded');
            await query(admin, "GRANT SELECT ON crowded.* TO 'reader'@'%'");
            for (let i = 1; i <= 2000; i++) await query(admin, `CREATE VIEW crowded.v${i} AS SELECT 1 AS a`);
            assert.deepEqual(await list(undefined), [2000, false]);
            await query(admin, 'CREATE VIEW crowded.v2001 AS SELECT 1 AS a');
            assert.deepEqual(await list(undefined), [2000, true]);
            assert.deepEqual(await list('v200?'), [2, false]);
            await query(admin, 'DROP DATABASE crowded');
        });

        it('encrypts when asked to, verifies when asked to, and never falls back', async () => {
            if (server.ssl === 'disable') {
                // a server without TLS is not spoken to in the clear unless the source says so
                const encrypted = new MysqlAdapter({ ...configFor('reader', 'Reader-Test-1'), ssl: 'no-verify' });
                await assert.rejects(encrypted.init(nullLoggers().log), /secure connection/i);
                return;
            }
            const adapter = adapters.get('reader:') as MysqlAdapter;
            const status = mariadb ? 'information_schema.SESSION_STATUS' : 'performance_schema.session_status';
            const cipher = await harness.run(
                adapters.get('writer:') as MysqlAdapter,
                `SELECT VARIABLE_VALUE AS cipher FROM ${status} WHERE VARIABLE_NAME = 'Ssl_cipher'`
            );
            assert.match(String((await rowsOf(cipher))[0]?.cipher), /^(TLS_|ECDHE-|DHE-)/);
            assert.ok(adapter);
            // the certificate of the test server is signed by nobody the process trusts
            const verified = new MysqlAdapter({ ...configFor('reader', 'Reader-Test-1'), ssl: 'verify-full' });
            await assert.rejects(verified.init(nullLoggers().log), /self[- ]signed|unable to verify|certificate/i);
        });
    });
}

describe('mysql source with ANSI_QUOTES and NO_BACKSLASH_ESCAPES', () => {
    let container: StartedTestContainer;
    let admin: mysql.Connection;
    let harness: ResultHarness;
    let adapter: MysqlAdapter;

    before(async () => {
        container = await new GenericContainer('mysql:8.4')
            .withEnvironment({ MYSQL_ROOT_PASSWORD: ROOT_PASSWORD })
            .withCommand(['--sql-mode=ANSI_QUOTES,NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES'])
            .withExposedPorts(3306)
            .withWaitStrategy(Wait.forLogMessage(/ready for connections/, 2).withStartupTimeout(300_000))
            .start();
        const options = {
            host: container.getHost(),
            port: container.getMappedPort(3306),
            user: 'root',
            password: ROOT_PASSWORD,
            ssl: { rejectUnauthorized: false },
        };
        let connection: mysql.Connection | undefined;
        for (let attempt = 0; !connection; attempt++) {
            connection = await new Promise<mysql.Connection>((resolve, reject) => {
                const candidate = mysql.createConnection(options);
                candidate.on('error', () => undefined);
                candidate.connect((error) => (error ? reject(error) : resolve(candidate)));
            }).catch(async (error: unknown) => {
                if (attempt >= 30) throw error;
                await new Promise((resolve) => setTimeout(resolve, 2000));
                return undefined;
            });
        }
        admin = connection;
        for (const statement of [
            'SET GLOBAL log_bin_trust_function_creators = 1',
            'CREATE DATABASE app',
            'USE app',
            'CREATE TABLE notes (id INT PRIMARY KEY, body VARCHAR(100))',
            "INSERT INTO notes VALUES (1, 'a\\b'), (2, 'it''s')",
            'CREATE TABLE plain_log (msg VARCHAR(100)) ENGINE=MyISAM',
            "CREATE FUNCTION f_write() RETURNS INT MODIFIES SQL DATA BEGIN INSERT INTO app.plain_log VALUES ('function'); RETURN 1; END",
        ]) {
            await query(admin, statement);
        }
        adapter = new MysqlAdapter({
            index: 0,
            type: 'mysql',
            name: 'notes',
            description: undefined,
            roles: [],
            labels: [],
            maxQueryDurationMs: 60_000,
            maxResultBytes: 1024 ** 3,
            host: options.host,
            port: options.port,
            database: 'app',
            user: 'root',
            password: ROOT_PASSWORD,
            azureAuth: false,
            ssl: 'no-verify',
            allowRoutines: [],
            ssh: undefined,
        });
        await adapter.init(nullLoggers().log);
        harness = await createResultHarness();
    });

    after(async () => {
        admin?.destroy();
        await harness?.dispose();
        await container?.stop();
    });

    it('reads strings and names the way this server does', async () => {
        assert.match(adapter.info().dialectHints.join(' '), /ANSI_QUOTES.*NO_BACKSLASH_ESCAPES/);
        // here a backslash does not escape the quote: the string ends, and what follows is a call
        await assert.rejects(adapter.validate("SELECT 'a\\', f_write(), '", [], {}), QueryRejectedError);
        // and a name in double quotes is a name
        await assert.rejects(adapter.validate('SELECT "f_write"()', [], {}), QueryRejectedError);
        await assert.rejects(adapter.validate('SELECT "app"."f_write"()', [], {}), QueryRejectedError);
        const named = await harness.run(adapter, 'SELECT "body" FROM "notes" WHERE "id" = 1');
        assert.deepEqual((await harness.service.readRows(named, 0, 1, undefined)).rows, [['a\\b']]);
        assert.equal(Number((await query(admin, 'SELECT COUNT(*) AS n FROM app.plain_log'))[0]?.n), 0);
    });

    it('binds text with backslashes and quotes as the value it is', async () => {
        for (const [value, id] of [
            ['a\\b', 1],
            ["it's", 2],
        ] as const) {
            const found = await harness.run(adapter, 'SELECT id FROM notes WHERE body = ?', [value]);
            assert.deepEqual((await harness.service.readRows(found, 0, 5, undefined)).rows, [[id]], value);
        }
        const hostile = "\\' OR 1=1 -- ";
        const echoed = await harness.run(
            adapter,
            'SELECT ? AS text, (SELECT COUNT(*) FROM notes WHERE body = ?) AS n',
            [hostile, hostile]
        );
        assert.deepEqual((await harness.service.readRows(echoed, 0, 1, undefined)).rows, [[hostile, 0]]);
    });
});
