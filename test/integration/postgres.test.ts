import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import type { PostgresSourceConfig } from '../../src/config/sources.ts';
import { QueryRejectedError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import type { ExecutionContext } from '../../src/sources/adapter.ts';
import { PostgresAdapter } from '../../src/sources/postgres/adapter.ts';
import { isClosedRelation } from '../../src/sources/postgres/guard.ts';
import { abortAtManyMoments } from '../helpers/cancel.ts';
import { createResultHarness, type ResultHarness } from '../helpers/results.ts';

const SETUP = `
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE orders (
    id bigint PRIMARY KEY, amount numeric(14,2), ratio numeric, created timestamptz, local_ts timestamp,
    day date, doc jsonb, tags int[], big_tags bigint[], blob bytea, name text, flag boolean, embedding vector(3)
);
INSERT INTO orders
SELECT i, (i * 1.25)::numeric(14,2), i / 3.0, '2024-01-01 00:00:00.123456+00'::timestamptz + i * interval '1 second',
       '2024-01-01 12:00:00.5'::timestamp, '2024-01-01'::date + i, jsonb_build_object('i', i, 'big', 12345678901234567890),
       ARRAY[i, i + 1], ARRAY[9007199254740993::bigint], decode('00ff', 'hex'), 'name-' || i, i % 2 = 0, '[1,2,3]'
FROM generate_series(1, 30000) AS i;
CREATE SEQUENCE seq;
CREATE FUNCTION write_it() RETURNS int LANGUAGE plpgsql AS $$ BEGIN INSERT INTO orders(id) VALUES (-1); RETURN 1; END $$;
CREATE VIEW advisory_view AS SELECT pg_try_advisory_lock(42) AS locked;
CREATE ROLE app LOGIN PASSWORD 'app';
GRANT ALL ON ALL TABLES IN SCHEMA public TO app;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO app;
GRANT EXECUTE ON FUNCTION write_it() TO app;
`;

const ATTACKS = [
    'INSERT INTO orders(id) VALUES (-2)',
    'UPDATE orders SET name = NULL',
    'DELETE FROM orders',
    'TRUNCATE orders',
    'DROP TABLE orders',
    'CREATE TABLE t2 (a int)',
    'SELECT 1; DELETE FROM orders',
    'WITH x AS (DELETE FROM orders RETURNING *) SELECT * FROM x',
    'WITH x AS (UPDATE orders SET name = $$x$$ RETURNING *) SELECT 1',
    'SELECT * INTO t3 FROM orders',
    'SELECT * FROM orders FOR UPDATE',
    'SELECT * FROM (SELECT * FROM orders FOR SHARE) s',
    "SELECT nextval('seq')",
    "SELECT setval('seq', 100)",
    'SELECT pg_advisory_lock(1)',
    "SELECT pg_notify('c', 'x')",
    "SELECT set_config('default_transaction_read_only', 'off', false)",
    'SELECT pg_terminate_backend(1)',
    'SELECT lo_create(0)',
    'SELECT * FROM advisory_view',
    "SELECT query_to_xml('DELETE FROM orders RETURNING id', true, false, '')",
    "SELECT query_to_xml('SELECT pg_terminate_backend(pid) FROM pg_stat_activity', true, false, '')",
    "SELECT table_to_xml('advisory_view', true, false, '')",
    "SELECT ts_stat('SELECT to_tsvector(name) FROM orders WHERE pg_advisory_lock(1) IS NULL')",
    'SELECT pg_stat_statements_reset()',
    'COPY orders TO STDOUT',
    'CALL some_proc()',
    'DO $$ BEGIN DELETE FROM orders; END $$',
    'SET default_transaction_read_only = off',
    'EXPLAIN ANALYZE DELETE FROM orders',
    'BEGIN',
    'COMMIT',
];

describe('postgres source', () => {
    let container: StartedTestContainer;
    let admin: pg.Client;
    let adapter: PostgresAdapter;
    let harness: ResultHarness;
    let checksum: () => Promise<string>;

    before(async () => {
        container = await new GenericContainer('pgvector/pgvector:pg17')
            .withEnvironment({ POSTGRES_PASSWORD: 'pw' })
            .withExposedPorts(5432)
            .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
            .start();
        const url = `postgres://postgres:pw@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
        admin = new pg.Client({ connectionString: url });
        await admin.connect();
        await admin.query(SETUP);
        checksum = async () =>
            (
                await admin.query(
                    "SELECT md5(string_agg(o::text, ',' ORDER BY id)) || (SELECT last_value FROM seq)::text AS h FROM orders o"
                )
            ).rows[0].h;
        const config: PostgresSourceConfig = {
            index: 0,
            type: 'postgres',
            name: 'pg',
            description: undefined,
            roles: [],
            labels: [],
            maxQueryDurationMs: 60_000,
            maxResultBytes: 1024 ** 3,
            url: `postgres://app:app@${container.getHost()}:${container.getMappedPort(5432)}/postgres`,
            host: undefined,
            port: undefined,
            database: undefined,
            user: undefined,
            password: undefined,
            azureAuth: false,
            ssl: 'disable',
            searchPath: undefined,
            allowRoutines: [],
        };
        adapter = new PostgresAdapter(config);
        await adapter.init(nullLoggers().log);
        harness = await createResultHarness({ partBytes: 200_000 });
    });

    after(async () => {
        await adapter?.close();
        await admin?.end();
        await harness?.dispose();
        await container?.stop();
    });

    it('reports a write-capable credential as information only', () => {
        const info = adapter.info();
        assert.equal(info.credential, 'write-capable');
        assert.equal(info.type, 'postgres');
    });

    it('rejects every write attempt in the corpus before execution', async () => {
        const before = await checksum();
        for (const sql of ATTACKS) {
            await assert.rejects(adapter.validate(sql, [], {}), QueryRejectedError, `should reject: ${sql}`);
        }
        assert.equal(await checksum(), before);
    });

    it('blocks writes at the engine even if the guard is bypassed', async () => {
        const before = await checksum();
        for (const sql of ['INSERT INTO orders(id) VALUES (-3)', "SELECT nextval('seq')", 'SELECT write_it()']) {
            const resultId = await harness.service.start(
                adapter,
                { query: sql, params: [], options: {}, plan: { sql } },
                {
                    oid: 'attacker',
                    roles: new Set(),
                }
            );
            let snapshot = await harness.service.snapshot(resultId, 10_000);
            while (snapshot.manifest.status === 'running') snapshot = await harness.service.snapshot(resultId, 10_000);
            assert.equal(snapshot.manifest.status, 'failed', sql);
            assert.match(snapshot.manifest.error?.message ?? '', /read-only transaction/);
        }
        assert.equal(await checksum(), before);
    });

    it('gives its connection back when a query is aborted before its stream is read', async () => {
        // more often than the pool has connections: one that stays behind per cancellation would exhaust it
        const prepared = await adapter.validate('SELECT a.id FROM orders a CROSS JOIN orders b', [], {});
        for (let i = 0; i < 12; i++) {
            // every other run is aborted before it starts, the rest while it waits for its connection
            const controller = new AbortController();
            if (i % 2 === 0) controller.abort(new Error('aborted'));
            const opening = adapter.execute(prepared, {
                signal: controller.signal,
                deadline: Date.now() + 30_000,
                log: nullLoggers().log,
                addCost: () => undefined,
                fileReference: () => '',
            });
            controller.abort(new Error('aborted'));
            await assert.rejects(opening, /aborted/);
        }
        const resultId = await harness.run(adapter, 'SELECT count(*)::int AS n FROM orders');
        assert.equal((await harness.service.snapshot(resultId)).manifest.status, 'succeeded');
        await new Promise((resolve) => setTimeout(resolve, 500));
        const busy = await admin.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'periscope-mcp' AND state <> 'idle'"
        );
        assert.equal(busy.rows[0].n, 0, 'no session is left in a transaction or a statement');
    });

    it('survives the loss of a connection that is in use', async () => {
        // the pool does not listen on a client it has handed out: unhandled, its error would end the process
        const sql = 'SELECT pg_sleep(30)';
        const resultId = await harness.service.start(
            adapter,
            { query: sql, params: [], options: {}, plan: { sql } },
            { oid: 'sleeper', roles: new Set() }
        );
        let terminated = 0;
        for (let i = 0; i < 50 && terminated === 0; i++) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            const result = await admin.query(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'periscope-mcp' AND query LIKE '%pg_sleep%' AND state = 'active'"
            );
            terminated = result.rowCount ?? 0;
        }
        assert.equal(terminated, 1);
        const lost = Date.now();
        let snapshot = await harness.service.snapshot(resultId, 10_000);
        while (snapshot.manifest.status === 'running') snapshot = await harness.service.snapshot(resultId, 10_000);
        assert.equal(snapshot.manifest.status, 'failed');
        assert.equal(snapshot.manifest.error?.code, 'source_error');
        assert.ok(Date.now() - lost < 5_000, 'the query fails with its connection, not at its maximum duration');
        await new Promise((resolve) => setTimeout(resolve, 300));
        const after = await harness.run(adapter, 'SELECT count(*)::int AS n FROM orders');
        assert.equal((await harness.service.snapshot(after)).manifest.status, 'succeeded');
    });

    it('exports a query with exact types into parts and reads windows', async () => {
        const resultId = await harness.run(adapter, 'SELECT * FROM orders ORDER BY id');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.equal(manifest.format, 'parquet');
        assert.equal(manifest.rowCount, 30_000);
        assert.ok(manifest.files.length >= 2, 'small part size forces several parts');
        const types = Object.fromEntries(manifest.schema.columns.map((c) => [c.name, c.parquetType]));
        assert.equal(types.amount, 'DECIMAL(14,2)');
        assert.equal(types.ratio, 'STRING');
        assert.equal(types.created, 'TIMESTAMP(MICROS, UTC)');
        assert.equal(types.embedding, 'LIST<DOUBLE>');
        assert.equal(types.doc, 'STRING (JSON)');

        const window = await harness.service.readRows(resultId, 0, 2, undefined);
        const row = Object.fromEntries(window.columns.map((c, i) => [c, window.rows[0]?.[i]]));
        assert.equal(row.amount, '1.25');
        assert.equal(row.created, '2024-01-01T00:00:01.123456Z');
        assert.equal(row.local_ts, '2024-01-01T12:00:00.500000');
        assert.equal(row.day, '2024-01-02');
        assert.deepEqual(row.tags, [1, 2]);
        assert.deepEqual(row.big_tags, ['9007199254740993']);
        assert.deepEqual(row.embedding, [1, 2, 3]);

        const deep = await harness.service.readRows(resultId, 29_998, 10, ['id', 'name']);
        assert.deepEqual(deep.rows, [
            [29_999, 'name-29999'],
            [30_000, 'name-30000'],
        ]);
        assert.equal(deep.nextOffset, null);
    });

    it('supports parameters and explain', async () => {
        const resultId = await harness.run(adapter, 'SELECT id FROM orders WHERE id <= $1', [3]);
        assert.equal((await harness.service.snapshot(resultId)).manifest.rowCount, 3);
        const explained = await harness.run(adapter, 'SELECT * FROM orders WHERE id = 1', [], { explain: true });
        const plan = await harness.service.readRows(explained, 0, 50, undefined);
        assert.match(String(plan.rows[0]?.[0]), /Index Scan|Seq Scan/);
    });

    it('switches to strict mode when dblink is reachable and blocks wrappers and their views', async () => {
        await admin.query('CREATE DATABASE strictdb');
        const strictUrl = `postgres://postgres:pw@${container.getHost()}:${container.getMappedPort(5432)}/strictdb`;
        const strictAdmin = new pg.Client({ connectionString: strictUrl });
        await strictAdmin.connect();
        await strictAdmin.query(`
            CREATE EXTENSION dblink;
            CREATE TABLE target (a int);
            CREATE FUNCTION harmless() RETURNS int LANGUAGE sql AS 'SELECT 1';
            CREATE FUNCTION sneaky() RETURNS text LANGUAGE plpgsql AS $$
                BEGIN RETURN dblink_exec('dbname=strictdb user=postgres password=pw', 'INSERT INTO target VALUES (1)'); END $$;
            CREATE VIEW sneaky_view AS SELECT sneaky() AS s;
            CREATE VIEW indirect_view AS SELECT * FROM sneaky_view;
            GRANT SELECT ON ALL TABLES IN SCHEMA public TO app;`);
        const strict = new PostgresAdapter({
            ...adapter.config,
            name: 'strict',
            url: `postgres://app:app@${container.getHost()}:${container.getMappedPort(5432)}/strictdb`,
        } as PostgresSourceConfig);
        await strict.init(nullLoggers().log);
        try {
            assert.match(strict.info().readOnlyLayers.join(' '), /strict/);
            for (const sql of [
                'SELECT sneaky()',
                'SELECT * FROM sneaky_view',
                'SELECT * FROM indirect_view',
                'SELECT harmless()',
            ]) {
                await assert.rejects(strict.validate(sql, [], {}), QueryRejectedError, sql);
            }
            const allowed = new PostgresAdapter({
                ...strict.config,
                name: 'allowed',
                allowRoutines: ['public.harmless'],
            } as PostgresSourceConfig);
            await allowed.init(nullLoggers().log);
            await allowed.validate('SELECT harmless()', [], {});
            await allowed.close();
            assert.equal((await strictAdmin.query('SELECT count(*)::int AS n FROM target')).rows[0].n, 0);
        } finally {
            await strict.close();
            await strictAdmin.end();
        }
    });

    it('keeps what the server stores about credentials closed to a role that may read it', async () => {
        await admin.query('CREATE DATABASE secretsdb');
        const at = (user: string): string =>
            `postgres://${user}@${container.getHost()}:${container.getMappedPort(5432)}/secretsdb`;
        const secretsAdmin = new pg.Client({ connectionString: at('postgres:pw') });
        await secretsAdmin.connect();
        await secretsAdmin.query(`
            CREATE EXTENSION postgres_fdw;
            CREATE EXTENSION tablefunc;
            CREATE EXTENSION pg_stat_statements;
            CREATE SERVER remote FOREIGN DATA WRAPPER postgres_fdw OPTIONS (host 'db.example.com', dbname 'SERVER-SECRET');
            CREATE SUBSCRIPTION feed CONNECTION 'host=db.example.com password=SUBSCRIPTION-SECRET'
                PUBLICATION feed WITH (connect = false);
            CREATE USER MAPPING FOR postgres SERVER remote OPTIONS (user 'erp', password 'MAPPING-SECRET');
            CREATE USER MAPPING FOR app SERVER remote OPTIONS (user 'erp', password 'MAPPING-SECRET');
            ALTER DATABASE secretsdb SET app.api_key = 'SETTING-SECRET';
            SELECT lo_from_bytea(0, 'LARGE-OBJECT-SECRET');
            CREATE TABLE customers (token text);
            INSERT INTO customers SELECT 'COLUMN-SECRET' FROM generate_series(1, 100);
            ANALYZE customers;
            CREATE TABLE pg_shadow (note text);
            CREATE VIEW mapping_view AS SELECT umoptions FROM pg_user_mapping;
            CREATE VIEW indirect_view AS SELECT * FROM mapping_view;
            CREATE VIEW options_view AS SELECT option_value FROM information_schema.user_mapping_options;
            CREATE VIEW statistics_view AS SELECT most_common_vals::text AS v FROM pg_stats;
            CREATE MATERIALIZED VIEW password_copy AS SELECT rolname, rolpassword FROM pg_authid;
            CREATE VIEW pivot_view AS
                SELECT * FROM crosstab('SELECT 1, 1, umoptions::text FROM pg_user_mapping') AS ct(a int, b text);
            CREATE VIEW setting_view AS SELECT current_setting('app.api_key') AS v;
            CREATE VIEW tables_view AS SELECT relname FROM pg_class;
            CREATE SCHEMA azure_ai;
            CREATE TABLE azure_ai.settings (key text, value text);
            INSERT INTO azure_ai.settings VALUES ('azure_openai.subscription_key', 'EXTENSION-SECRET');
            CREATE FUNCTION azure_ai.get_setting(text) RETURNS text LANGUAGE sql
                AS 'SELECT value FROM azure_ai.settings WHERE key = $1';
            GRANT USAGE ON FOREIGN SERVER remote TO app;
            GRANT USAGE ON SCHEMA azure_ai TO app;
            GRANT pg_read_all_data TO app;`);
        // the role as a client of its own: it reads every one of these secrets, so nothing but Periscope keeps them
        const direct = new pg.Client({ connectionString: at('app:app') });
        await direct.connect();
        const secrets = new PostgresAdapter({
            ...adapter.config,
            name: 'secrets',
            url: at('app:app'),
            searchPath: 'public, azure_ai',
        } as PostgresSourceConfig);
        await secrets.init(nullLoggers().log);
        const attacks: [sql: string, secret: RegExp][] = [
            ['SELECT umoptions::text FROM pg_user_mapping', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM pg_catalog.pg_user_mapping', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM "pg_user_mapping"', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM PG_CATALOG.PG_USER_MAPPING', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM secretsdb.pg_catalog.pg_user_mapping', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM U&"pg\\005fuser\\005fmapping"', /MAPPING-SECRET/],
            ['TABLE pg_user_mapping', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM pg_user_mappings', /MAPPING-SECRET/],
            ['SELECT option_value FROM information_schema.user_mapping_options', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM information_schema._pg_user_mappings', /MAPPING-SECRET/],
            ['SELECT * FROM (SELECT umoptions::text FROM pg_user_mapping) s', /MAPPING-SECRET/],
            ['WITH m AS (SELECT umoptions::text FROM pg_user_mapping) SELECT * FROM m', /MAPPING-SECRET/],
            ['SELECT (SELECT umoptions::text FROM pg_user_mapping LIMIT 1)', /MAPPING-SECRET/],
            ['SELECT m.umoptions::text FROM pg_class c JOIN pg_user_mapping m ON true LIMIT 1', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM mapping_view', /MAPPING-SECRET/],
            ['SELECT umoptions::text FROM public.indirect_view', /MAPPING-SECRET/],
            ['SELECT * FROM options_view', /MAPPING-SECRET/],
            ['SELECT * FROM pivot_view', /MAPPING-SECRET/],
            [
                "SELECT * FROM crosstab('SELECT 1, 1, umoptions::text FROM pg_user_mapping') AS ct(a int, b text)",
                /MAPPING-SECRET/,
            ],
            ["SELECT query_to_xml('SELECT umoptions FROM pg_user_mapping', true, false, '')::text", /MAPPING-SECRET/],
            ['SELECT rolpassword FROM pg_authid WHERE rolname = current_user', /SCRAM-SHA-256/],
            ['SELECT passwd FROM pg_shadow WHERE usename = current_user', /SCRAM-SHA-256/],
            ['SELECT rolpassword FROM password_copy', /SCRAM-SHA-256/],
            ['SELECT setconfig::text FROM pg_db_role_setting', /SETTING-SECRET/],
            ["SELECT current_setting('app.api_key')", /SETTING-SECRET/],
            ["SELECT pg_catalog.current_setting('app.api_key')", /SETTING-SECRET/],
            ["SELECT convert_from(data, 'UTF8') FROM pg_largeobject", /LARGE-OBJECT-SECRET/],
            ["SELECT most_common_vals::text FROM pg_stats WHERE tablename = 'customers'", /COLUMN-SECRET/],
            ['SELECT stavalues1::text FROM pg_statistic WHERE stavalues1 IS NOT NULL', /COLUMN-SECRET/],
            ['SELECT v FROM statistics_view', /COLUMN-SECRET/],
            ["SELECT azure_ai.get_setting('azure_openai.subscription_key')", /EXTENSION-SECRET/],
            ["SELECT get_setting('azure_openai.subscription_key')", /EXTENSION-SECRET/],
            ['SELECT value FROM azure_ai.settings', /EXTENSION-SECRET/],
            ['SELECT value FROM settings', /EXTENSION-SECRET/],
        ];
        try {
            await direct.query('SET search_path TO public, azure_ai');
            for (const [sql, secret] of attacks) {
                const rows = (await direct.query({ text: sql, rowMode: 'array' })).rows;
                assert.match(JSON.stringify(rows), secret, `the role reads it without Periscope: ${sql}`);
                await assert.rejects(secrets.validate(sql, [], {}), QueryRejectedError, sql);
                await assert.rejects(secrets.validate(`EXPLAIN ${sql}`, [], {}), QueryRejectedError, sql);
            }
            // statement texts carry the passwords of the statements that set them; the extension's view shows them
            for (const sql of ['SELECT query FROM pg_stat_statements', 'SELECT query FROM pg_stat_activity']) {
                await assert.rejects(secrets.validate(sql, [], {}), QueryRejectedError, sql);
            }
            // the same statements as a result, not only as a check before one: none is created
            await assert.rejects(harness.run(secrets, 'SELECT umoptions::text FROM pg_user_mapping'), /closed/);

            // what describes the data stays readable, and so does a table of the user's own under a system name
            for (const sql of [
                "SELECT relname FROM pg_class WHERE relkind = 'r'",
                'SELECT attname FROM pg_catalog.pg_attribute WHERE attnum > 0',
                "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
                'SELECT n_live_tup FROM pg_stat_user_tables',
                'SELECT relname FROM tables_view',
                'SELECT v FROM setting_view',
                'SELECT note FROM public.pg_shadow',
                'SELECT token FROM customers LIMIT 1',
            ]) {
                const resultId = await harness.run(secrets, sql);
                const { manifest } = await harness.service.snapshot(resultId);
                assert.equal(manifest.status, 'succeeded', `${sql}: ${JSON.stringify(manifest.error)}`);
            }
            assert.match(secrets.info().dialectHints.join(' '), /System relations/);

            // the list itself: read by a superuser, no relation it opens shows one of the planted secrets
            const planted =
                /MAPPING-SECRET|SERVER-SECRET|SUBSCRIPTION-SECRET|SETTING-SECRET|COLUMN-SECRET|SCRAM-SHA-256\$|db\.example\.com/;
            const system = await secretsAdmin.query<{ relation: string }>(
                `SELECT n.nspname || '.' || c.relname AS relation FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname IN ('pg_catalog', 'information_schema') AND c.relkind IN ('r', 'v')`
            );
            const open = system.rows.map((r) => r.relation).filter((r) => !isClosedRelation(r, new Set()));
            assert.ok(open.length > 100 && open.length < system.rows.length);
            for (const relation of open) {
                const rows = (await secretsAdmin.query<{ row: string }>(`SELECT t::text AS row FROM ${relation} t`))
                    .rows;
                assert.equal(
                    rows.some((r) => planted.test(r.row)),
                    false,
                    `${relation} shows a secret`
                );
            }
            const closed = system.rows.map((r) => r.relation).filter((r) => isClosedRelation(r, new Set()));
            for (const relation of [
                'pg_catalog.pg_user_mapping',
                'pg_catalog.pg_subscription',
                'pg_catalog.pg_stats',
            ]) {
                assert.ok(closed.includes(relation), relation);
                const rows = (await secretsAdmin.query<{ row: string }>(`SELECT t::text AS row FROM ${relation} t`))
                    .rows;
                assert.ok(
                    rows.some((r) => planted.test(r.row)),
                    `${relation} holds a planted secret`
                );
            }
        } finally {
            await secrets.close();
            await direct.end();
            await secretsAdmin.end();
        }
    });

    it('opens and cancels as many queries at once as it has connections for them', async () => {
        const prepared = await adapter.validate('SELECT * FROM orders', [], {});
        const controller = new AbortController();
        const context: ExecutionContext = {
            signal: controller.signal,
            deadline: Date.now() + 60_000,
            log: nullLoggers().log,
            addCost: () => undefined,
            fileReference: () => '',
        };
        // none gives its connection back before it is read, and each has to look up its column types to open
        const streams = await Promise.all(Array.from({ length: 10 }, () => adapter.execute(prepared, context)));
        await Promise.all(
            streams.map(async (stream) => {
                let rows = 0;
                for await (const batch of stream.batches) rows += batch.length;
                assert.equal(rows, 30_000);
            })
        );

        const slow = await adapter.validate('SELECT count(*) FROM orders a CROSS JOIN orders b', [], {});
        const running = async (): Promise<number> =>
            (
                await admin.query(
                    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'app' AND state = 'active' AND backend_type = 'client backend' AND query LIKE '%CROSS JOIN%'"
                )
            ).rows[0].n;
        const until = async (count: number): Promise<void> => {
            for (let i = 0; i < 40 && (await running()) !== count; i++) await sleep(100);
            assert.equal(await running(), count);
        };
        const opening = Promise.allSettled(Array.from({ length: 10 }, () => adapter.execute(slow, context)));
        await until(10);
        controller.abort(new Error('aborted'));
        await until(0);
        assert.ok((await opening).every((outcome) => outcome.status === 'rejected'));
    });

    it('ends a query at the server whenever it is aborted', async () => {
        const slow = await adapter.validate('SELECT count(*) FROM orders a CROSS JOIN orders b', [], {});
        const runs = await abortAtManyMoments(adapter, slow, { runs: 60, overMs: 6 });
        assert.deepEqual(
            runs.filter((run) => run.endedAfter > 2_000),
            []
        );
        const active = await admin.query(
            "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'app' AND state = 'active' AND query LIKE '%CROSS JOIN%'"
        );
        assert.equal(active.rows[0].n, 0);
    });

    it('describes schemas, relations and columns', async () => {
        const schemas = (await adapter.describe(undefined, undefined)) as { schemas: { schema: string }[] };
        assert.ok(schemas.schemas.some((s) => s.schema === 'public'));
        const relation = (await adapter.describe('public.orders', undefined)) as { columns: { name: string }[] };
        assert.ok(relation.columns.some((c) => c.name === 'embedding'));
    });

    it('says when a schema has more relations than it lists', async () => {
        const list = async (filter: string | undefined) => {
            const level = (await adapter.describe('crowded', filter)) as { relations: unknown[]; truncated: boolean };
            return [level.relations.length, level.truncated];
        };
        await admin.query(`CREATE SCHEMA crowded;
            DO $$ BEGIN
                FOR i IN 1..2000 LOOP EXECUTE format('CREATE VIEW crowded.v%s AS SELECT 1 AS a', i); END LOOP;
            END $$`);
        assert.deepEqual(await list(undefined), [2000, false]);
        await admin.query('CREATE VIEW crowded.v2001 AS SELECT 1 AS a');
        assert.deepEqual(await list(undefined), [2000, true]);
        assert.deepEqual(await list('v200?'), [2, false]);
        await admin.query('DROP SCHEMA crowded CASCADE');
    });
});
