import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, describe, it } from 'node:test';
import { QueryRejectedError, WireGuardError } from '../../src/core/errors.ts';
import { isAllowedCosmosRequest } from '../../src/sources/cosmos/guard.ts';
import { isAllowedKimRequest } from '../../src/sources/kim/client.ts';
import { analyzeKimQuery, lexKim } from '../../src/sources/kim/guard.ts';
import { literalOf, nodePage, planKimQuery, recordPage } from '../../src/sources/kim/query.ts';
import { checkOwnResourceOnly, crossResourceCall, lexKql } from '../../src/sources/loganalytics/guard.ts';
import { checkReadOnlyStatement as checkTsql, lex as lexTsql } from '../../src/sources/mssql/lexer.ts';
import { BUILTIN_FUNCTIONS, PAREN_KEYWORDS } from '../../src/sources/mysql/functions.ts';
import { credentialOf, namesOfPlainView, type Run, readServer } from '../../src/sources/mysql/inventory.ts';
import {
    bindParameters,
    checkReadOnlyStatement as checkMysql,
    lex as lexMysql,
    literal as mysqlLiteral,
} from '../../src/sources/mysql/lexer.ts';
import { checkReadOnlyStatement, lex } from '../../src/sources/oracle/lexer.ts';
import {
    collectReferences,
    ensureParser,
    isClosedRelation,
    isDeniedFunction,
    parseReadOnlyQuery,
} from '../../src/sources/postgres/guard.ts';
import { isAllowedOnWire, parseReadOnlyCommand } from '../../src/sources/redis/guard.ts';
import {
    compileRules,
    DEFAULT_AGENT_HEADERS,
    parseRequestText,
    type RestRequest,
    rejectionOf,
} from '../../src/sources/rest/guard.ts';
import { isAllowedSftpPacket, writeSftpPacket } from '../../src/sources/sftp/protocol.ts';
import { guardSshProtocol, hostKeyFingerprint, isHostKeyFingerprint } from '../../src/sources/ssh/guard.ts';

describe('postgres syntax-tree guard', () => {
    before(() => ensureParser());

    it('accepts single reading statements', () => {
        for (const sql of [
            'SELECT 1',
            'WITH a AS (SELECT 1 AS x) SELECT * FROM a',
            'SELECT * FROM (SELECT 1) s UNION ALL SELECT 2',
            'VALUES (1), (2)',
            'TABLE pg_class',
            'EXPLAIN SELECT 1',
            'EXPLAIN (ANALYZE, BUFFERS) SELECT 1',
            "SELECT 'DELETE FROM x; DROP TABLE y'",
            'SELECT now(), current_user',
        ]) {
            parseReadOnlyQuery(sql);
        }
        assert.equal(parseReadOnlyQuery('EXPLAIN ANALYZE SELECT 1').analyze, true);
    });

    it('rejects writes, locks, multiple statements and side-effect functions', () => {
        for (const sql of [
            'SELECT 1; SELECT 2',
            'INSERT INTO t VALUES (1)',
            'WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x',
            'WITH x AS (INSERT INTO t VALUES (1) RETURNING *) SELECT 1',
            'SELECT * FROM (WITH x AS (UPDATE t SET a = 1 RETURNING *) SELECT * FROM x) s',
            'SELECT * INTO t2 FROM t',
            'SELECT * FROM t FOR UPDATE',
            'SELECT * FROM t FOR KEY SHARE',
            'SELECT * FROM (SELECT * FROM t FOR NO KEY UPDATE) s',
            'EXPLAIN ANALYZE INSERT INTO t VALUES (1)',
            'CREATE TABLE t AS SELECT 1',
            'COPY t TO STDOUT',
            'SET search_path = x',
            'SELECT pg_advisory_lock(1)',
            'SELECT pg_catalog.pg_terminate_backend(1)',
            "SELECT dblink_exec('x', 'DELETE FROM t')",
            "SELECT public.dblink('x', 'SELECT 1')",
            "SELECT oracle_execute('srv', 'DELETE FROM t')",
            "SELECT cron.schedule('* * * * *', 'DELETE FROM t')",
            "SELECT nextval('s')",
            'SELECT lo_unlink(1)',
            "SELECT pg_logical_emit_message(true, 'x', 'y')",
            'SELECT 1 FROM t WHERE pg_sleep(100) IS NULL',
            "SELECT query_to_xml('SELECT pg_terminate_backend(pid) FROM pg_stat_activity', true, false, '')",
            "SELECT pg_catalog.query_to_xml_and_xmlschema('SELECT 1', true, false, '')",
            "SELECT cursor_to_xml('c', 1, true, false, '')",
            "SELECT table_to_xml('blocked_view', true, false, '')",
            "SELECT ts_stat('SELECT dblink_exec(''x'', ''DELETE FROM t'')')",
            'SELECT pg_stat_statements_reset()',
            "SELECT pg_logical_slot_get_changes('s', NULL, NULL)",
            "SELECT pg_replication_origin_advance('o', '0/0')",
            'DO $$ BEGIN END $$',
            'NOT EVEN SQL',
        ]) {
            assert.throws(() => parseReadOnlyQuery(sql), QueryRejectedError, sql);
        }
    });

    it('fails closed on statements nested deeper than the parser reads', () => {
        // the parser has a depth limit of its own; beyond it a statement is rejected, never passed on unread
        const nested = (depth: number, innermost: string): string =>
            `${'SELECT * FROM ('.repeat(depth)}${innermost}${') t'.repeat(depth)}`;
        assert.doesNotThrow(() => parseReadOnlyQuery(nested(100, 'SELECT 1')));
        assert.throws(() => parseReadOnlyQuery(nested(5000, 'SELECT 1')), QueryRejectedError);
        // a write at the deepest level the parser still reads is seen
        assert.throws(() => parseReadOnlyQuery(nested(100, 'DELETE FROM t RETURNING *')), QueryRejectedError);
        assert.throws(() => parseReadOnlyQuery(nested(100, 'SELECT pg_sleep(1)')), /pg_sleep/);
        // and the guard goes on working after input it could not read
        for (let i = 0; i < 5; i++) {
            assert.throws(
                () => parseReadOnlyQuery(`SELECT ${'('.repeat(20_000)}1${')'.repeat(20_000)}`),
                QueryRejectedError
            );
        }
        assert.doesNotThrow(() => parseReadOnlyQuery('SELECT 1'));
    });

    it('collects functions and relations of view definitions', () => {
        const found = collectReferences('SELECT f(1), s.g(x) FROM a JOIN b.c ON true');
        assert.deepEqual(found.functions, ['f', 's.g']);
        assert.deepEqual(found.relations.sort(), ['a', 'b.c']);
    });

    it('rejects functions that hand out settings, statement texts or relations given by name', () => {
        for (const sql of [
            "SELECT current_setting('app.api_key')",
            "SELECT pg_catalog.current_setting('app.api_key', true)",
            "SELECT CURRENT_SETTING('server_version')",
            'SELECT name, setting FROM pg_show_all_settings()',
            'SELECT * FROM pg_show_all_file_settings()',
            'SELECT * FROM pg_hba_file_rules()',
            'SELECT * FROM pg_ident_file_mappings()',
            'SELECT query FROM pg_stat_get_activity(NULL)',
            'SELECT pg_stat_get_backend_activity(1)',
            'SELECT conninfo FROM pg_stat_get_wal_receiver()',
            'SELECT query FROM pg_stat_statements(true)',
            'SELECT statement FROM pg_prepared_statement()',
            'SELECT statement FROM pg_cursor()',
            "SELECT * FROM crosstab('SELECT 1, 1, umoptions::text FROM pg_user_mapping') AS ct(a int, b text)",
            "SELECT * FROM public.crosstab2('SELECT 1, 1, rolpassword FROM pg_authid')",
            "SELECT * FROM connectby('pg_authid', 'rolname', 'rolpassword', 'x', 0) AS t(a text, b text, c int)",
            "SELECT * FROM xpath_table('oid', 'umoptions', 'pg_user_mapping', '/x', 'true') AS t(a int, b text)",
            "SELECT get_raw_page('pg_authid', 0)",
            "SELECT * FROM pg_get_wal_block_info('0/0', '0/1')",
            "SELECT azure_ai.get_setting('azure_openai.subscription_key')",
            'SELECT "azure_ai".get_setting($1)',
            'SELECT azure_ai.anything_new()',
        ]) {
            assert.throws(() => parseReadOnlyQuery(sql), QueryRejectedError, sql);
        }
        // a view is judged by what its author wrote: a setting it names stays, the rest blocks it
        assert.equal(isDeniedFunction('current_setting'), false);
        for (const name of ['crosstab', 'public.crosstab3', 'pg_show_all_settings', 'pg_stat_statements']) {
            assert.equal(isDeniedFunction(name), true, name);
        }
        for (const name of ['cron.schedule', 'azure_ai.get_setting', 'AZURE_AI.version', 'dblink.anything']) {
            assert.equal(isDeniedFunction(name), true, name);
        }
        for (const name of ['count', 'pg_catalog.version', 'app.get_setting', 'pg_stat_get_numscans']) {
            assert.equal(isDeniedFunction(name), false, name);
        }
    });

    it('closes the system relations that are not on the reviewed list', () => {
        // what a server reports for the guarded schemas, and one extension relation the list does not know
        const guarded = new Set(
            [
                'pg_catalog.pg_class',
                'pg_catalog.pg_authid',
                'pg_catalog.pg_shadow',
                'pg_catalog.pg_user_mapping',
                'pg_catalog.pg_user_mappings',
                'pg_catalog.pg_stats',
                'pg_catalog.pg_settings',
                'pg_catalog.pg_dist_authinfo',
                'information_schema.tables',
                'information_schema.user_mapping_options',
                'information_schema._pg_user_mappings',
                'azure_ai.settings',
            ].map((name) => name.toLowerCase())
        );
        const closed = (relation: string): boolean => isClosedRelation(relation, guarded);

        const mustBeClosed = [
            'pg_authid',
            'pg_shadow',
            'pg_roles',
            'pg_user',
            'pg_db_role_setting',
            'pg_user_mapping',
            'pg_user_mappings',
            'pg_foreign_server',
            'pg_foreign_data_wrapper',
            'pg_foreign_table',
            'pg_subscription',
            'pg_largeobject',
            'pg_statistic',
            'pg_statistic_ext_data',
            'pg_stats',
            'pg_stats_ext',
            'pg_stats_ext_exprs',
            'pg_settings',
            'pg_file_settings',
            'pg_hba_file_rules',
            'pg_stat_activity',
            'pg_prepared_statements',
            'pg_stat_wal_receiver',
            'pg_rewrite',
            'pg_a_relation_of_a_later_version',
        ];
        for (const name of mustBeClosed) assert.equal(closed(`pg_catalog.${name}`), true, name);
        for (const name of [
            'user_mapping_options',
            'user_mappings',
            '_pg_user_mappings',
            '_pg_foreign_servers',
            'foreign_server_options',
            'foreign_data_wrapper_options',
            'foreign_table_options',
            'column_options',
            'a_view_of_a_later_version',
        ]) {
            assert.equal(closed(`information_schema.${name}`), true, name);
        }
        // the other schemas of the server and those of extensions that keep secrets are closed as a whole
        for (const relation of [
            'pg_toast.pg_toast_1213',
            'pg_temp_3.anything',
            'pg_toast_temp_3.x',
            'azure_ai.settings',
        ]) {
            assert.equal(closed(relation), true, relation);
        }
        // a bare name is closed when the server has a closed relation of that name in a guarded schema
        for (const relation of [
            'pg_authid',
            'pg_user_mapping',
            'pg_stats',
            'pg_dist_authinfo',
            'user_mapping_options',
            '_pg_user_mappings',
            'settings',
        ]) {
            assert.equal(closed(relation), true, relation);
        }
        // spelled differently: upper case, and a quoted name with a dot never opens a system schema
        for (const relation of ['PG_CATALOG.PG_AUTHID', 'Pg_Authid', 'pg_catalog.x.y', 'pg_catalog.pg_class.x']) {
            assert.equal(closed(relation), true, relation);
        }

        for (const relation of [
            'pg_class',
            'pg_catalog.pg_class',
            'pg_catalog.pg_attribute',
            'pg_catalog.pg_stat_user_tables',
            'tables',
            'information_schema.tables',
            'information_schema.columns',
            'orders',
            'public.orders',
            // tables of the user's own carry any name once their schema is written
            'public.pg_authid',
            'app.settings',
            'constructor.x',
            'x.pg_catalog.pg_authid',
        ]) {
            assert.equal(closed(relation), false, relation);
        }
    });

    it('sees a closed relation wherever a statement names it', () => {
        const guarded = new Set(['pg_catalog.pg_authid', 'pg_catalog.pg_user_mapping', 'pg_catalog.pg_class']);
        const reads = (sql: string): boolean =>
            parseReadOnlyQuery(sql).relations.some((relation) => isClosedRelation(relation, guarded));
        for (const sql of [
            'SELECT rolpassword FROM pg_authid',
            'SELECT rolpassword FROM pg_catalog.pg_authid',
            'SELECT rolpassword FROM postgres.pg_catalog.pg_authid',
            'SELECT rolpassword FROM "pg_authid"',
            'SELECT rolpassword FROM "pg_catalog"."pg_authid" AS a',
            'SELECT rolpassword FROM PG_CATALOG.PG_AUTHID',
            'SELECT rolpassword FROM U&"pg\\005fauthid"',
            'SELECT rolpassword FROM pg_catalog . /* c */ pg_authid',
            'SELECT rolpassword FROM ONLY pg_authid',
            'SELECT rolpassword FROM pg_authid*',
            'TABLE pg_authid',
            'SELECT * FROM (SELECT * FROM pg_authid) s',
            'SELECT (SELECT rolpassword FROM pg_authid LIMIT 1)',
            'SELECT 1 WHERE EXISTS (SELECT 1 FROM pg_authid WHERE rolpassword LIKE $1)',
            'SELECT 1 WHERE 1 IN (TABLE pg_authid)',
            'WITH a AS (SELECT * FROM pg_authid) SELECT * FROM a',
            'WITH a AS MATERIALIZED (TABLE pg_user_mapping) SELECT * FROM a',
            'SELECT * FROM pg_class c JOIN pg_authid a ON a.oid = c.relowner',
            'SELECT * FROM pg_class c, LATERAL (SELECT * FROM pg_authid WHERE oid = c.relowner) a',
            'SELECT 1 UNION ALL SELECT count(*) FROM pg_authid',
            'SELECT a FROM pg_authid a',
            'SELECT row_to_json(pg_authid) FROM pg_authid',
            'SELECT 1 ORDER BY (SELECT rolpassword FROM pg_authid LIMIT 1)',
            'SELECT count(*) FILTER (WHERE EXISTS (TABLE pg_authid)) FROM pg_class',
            'SELECT * FROM pg_class WHERE relowner = ANY (ARRAY(SELECT oid FROM pg_authid))',
            'EXPLAIN SELECT * FROM pg_authid',
            'EXPLAIN (ANALYZE) SELECT * FROM pg_authid',
            'VALUES ((SELECT rolpassword FROM pg_authid LIMIT 1))',
        ]) {
            assert.equal(reads(sql), true, sql);
        }
        for (const sql of [
            'SELECT relname FROM pg_class',
            "SELECT 'pg_authid', 'FROM pg_authid'",
            'SELECT 1 AS pg_authid',
        ]) {
            assert.equal(reads(sql), false, sql);
        }
    });
});

describe('oracle lexer and statement filter', () => {
    const check = (sql: string) => checkReadOnlyStatement(sql, { allowDbLinks: false });

    it('handles quoting, comments and binds', () => {
        assert.deepEqual(
            lex("SELECT q'[it's ; ]' , 'a;b', \"Weird;Name\", :p1 /* ; */ FROM dual -- ;").map((t) => t.type),
            ['word', 'string', 'punct', 'string', 'punct', 'quoted', 'punct', 'bind', 'word', 'word']
        );
        // a line comment ends at a lone CR as well
        assert.deepEqual(
            lex('SELECT 1 --c\rFROM dual').map((t) => t.value),
            ['SELECT', '1', 'FROM', 'DUAL']
        );
    });

    it('collects the names a statement refers to as dotted chains, without column aliases', () => {
        assert.deepEqual(
            check('SELECT d.id AS vertrag, x "Alias", pkg.f, CAST(1 AS t_num) FROM oasis . dokument d, "Own"."Tab"')
                .references,
            [
                ['SELECT'],
                ['D', 'ID'],
                ['AS'],
                ['X'],
                ['Alias'],
                ['PKG', 'F'],
                ['CAST'],
                ['AS'],
                ['T_NUM'],
                ['FROM'],
                ['OASIS', 'DOKUMENT'],
                ['D'],
                ['Own', 'Tab'],
            ]
        );
        // an alias without AS, or an AS before anything but "," or FROM, still counts as a name
        assert.deepEqual(check('SELECT 1 vertrag FROM dual').references, [['SELECT'], ['VERTRAG'], ['FROM'], ['DUAL']]);
    });

    it('accepts reading statements and strips one terminator', () => {
        assert.equal(check('SELECT 1 FROM dual;').sql, 'SELECT 1 FROM dual');
        assert.equal(check('SELECT 1 FROM dual\n/').sql, 'SELECT 1 FROM dual');
        for (const sql of [
            "SELECT q'{a}'';' FROM dual",
            'WITH a AS (SELECT 1 x FROM dual) SELECT * FROM a',
            '(SELECT 1 FROM dual)',
            'SELECT /*+ FULL(d) */ 1 FROM dual d',
            'SELECT DBMS_LOB.GETLENGTH(c) FROM t',
            "SELECT * FROM t AS OF TIMESTAMP SYSTIMESTAMP - INTERVAL '1' HOUR",
            'SELECT seq.CURRVAL FROM dual',
            // statement keywords only as parts of names, quoted, in strings or comments
            'SELECT update_date, deleted, "DELETE", savepoint FROM t',
            "SELECT 'DELETE FROM t' FROM dual -- DROP TABLE t",
            'SELECT /*+ MERGE(v) */ * FROM v',
            'SELECT * FROM t MODEL DIMENSION BY (a) MEASURES (b) RULES UPSERT (b[1] = 0)',
        ]) {
            check(sql);
        }
    });

    it('rejects everything else', () => {
        for (const sql of [
            'SELECT 1 FROM dual; DROP TABLE t',
            'CREATE TABLE t (a NUMBER)',
            'TRUNCATE TABLE t',
            'RENAME t TO u',
            'BEGIN NULL; END;',
            'WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual',
            'WITH PROCEDURE p IS BEGIN NULL; END; SELECT 1 FROM dual',
            'SELECT * FROM t FOR UPDATE NOWAIT',
            'SELECT s.NEXTVAL FROM dual',
            "SELECT DBMS_PIPE.SEND_MESSAGE('x') FROM dual",
            "SELECT UTL_HTTP.REQUEST('x') FROM dual",
            'SELECT * FROM t@remote',
            "SELECT 'open FROM dual",
            "SELECT q'[open FROM dual",
            'SELECT 1 /* open',
            'SELECT\u00a01 FROM dual',
            'SELECT 1 FROM dual --c\u2028DROP TABLE t',
            'SELECT a\u2028b FROM dual',
            'SELECT a\u200bb FROM dual',
            'MERGE INTO t USING dual ON (1=0) WHEN NOT MATCHED THEN INSERT (a) VALUES (1)',
            // statement keywords after a SELECT, without a ";"
            'SELECT 1 FROM dual --x\nDELETE FROM t',
            'SELECT 1 FROM dual --x\rDELETE FROM t',
            'SELECT 1 FROM dual DELETE FROM t',
            'SELECT 1 FROM dual /* x */ DROP TABLE t',
            'WITH a AS (SELECT 1 x FROM dual) SELECT * FROM a INSERT INTO t VALUES (1)',
            'SELECT * FROM (SELECT 1 FROM dual) TRUNCATE TABLE t',
            'SELECT 1 FROM dual\nCREATE TABLE t (a NUMBER)',
            'SELECT 1 FROM dual LOCK TABLE t IN EXCLUSIVE MODE',
            'SELECT 1 FROM dual GRANT SELECT ON t TO PUBLIC',
            "SELECT 1 FROM dual COMMENT ON TABLE t IS 'x'",
            'SELECT 1 FROM dual EXPLAIN PLAN FOR SELECT 1 FROM dual',
            'SELECT 1 FROM dual CALL p()',
            'SELECT * FROM t MODEL DIMENSION BY (a) MEASURES (b) RULES UPDATE (b[1] = 0)',
            '',
        ]) {
            assert.throws(() => check(sql), QueryRejectedError, JSON.stringify(sql));
        }
    });

    it('allows database links only when configured', () => {
        checkReadOnlyStatement('SELECT * FROM t@remote', { allowDbLinks: true });
    });
});

describe('sql server lexer and statement filter', () => {
    const check = (sql: string) => checkTsql(sql, { allowLinkedServers: false });

    it('handles brackets, nested comments, N-strings and variables', () => {
        assert.deepEqual(
            lexTsql("SELECT [a;]]b], N'x;''y', @p /* ; /* ; */ ; */ FROM t -- ;").map((t) => t.type),
            ['word', 'quoted', 'punct', 'string', 'punct', 'variable', 'word', 'word']
        );
    });

    it('accepts reading statements and strips one terminator', () => {
        assert.equal(check('SELECT 1;').sql, 'SELECT 1');
        for (const sql of [
            'WITH a AS (SELECT 1 AS x) SELECT * FROM a',
            '(SELECT 1) UNION ALL (SELECT 2)',
            'SELECT 1 UNION SELECT 2 EXCEPT SELECT 3',
            'SELECT TOP (10) * FROM dbo.t WITH (NOLOCK) ORDER BY id OFFSET 0 ROWS',
            'SELECT * FROM app.dbo.t',
            'SELECT * FROM app..t',
            "SELECT JSON_VALUE(doc, '$.a') FROM t CROSS APPLY OPENJSON(doc)",
            'SELECT * FROM t WHERE id = @id AND x = 0x1F',
            'SELECT COUNT(*) OVER (PARTITION BY a) FROM #temp',
            'SELECT 1 AS a -- note\r\nFROM t',
            'SELECT [Größe] FROM t',
        ]) {
            check(sql);
        }
    });

    it('rejects everything else', () => {
        for (const sql of [
            'SELECT 1 SELECT 2',
            'SELECT 1 DELETE FROM t',
            'SELECT 1; DROP TABLE t',
            'WITH a AS (SELECT 1 AS x) DELETE FROM t',
            'SELECT * INTO t2 FROM t',
            "EXEC('SELECT 1')",
            'xp_cmdshell',
            'SELECT NEXT VALUE FOR s',
            'SELECT * FROM t WITH (XLOCK)',
            "SELECT * FROM OPENROWSET(BULK 'x', SINGLE_CLOB) AS f",
            'SELECT * FROM srv.app.dbo.t',
            'SELECT * FROM [srv].[app].[dbo].[t]',
            'SELECT * FROM srv...t',
            "SELECT 'open",
            'SELECT [open',
            'SELECT 1 /* open /* nested */',
            'SELECT\u00a01',
            'SELECT 1 --c\rDELETE FROM t',
            'SELECT 1 --c\u2028DELETE FROM t',
            'SELECT a\u2028DELETE FROM t',
            'SET ROWCOUNT 1',
            '',
        ]) {
            assert.throws(() => check(sql), QueryRejectedError, JSON.stringify(sql));
        }
    });

    it('allows linked servers only when configured', () => {
        checkTsql('SELECT * FROM srv.app.dbo.t', { allowLinkedServers: true });
    });
});

describe('mysql lexer, statement filter and server inventory', () => {
    const plain = { ansiQuotes: false, noBackslashEscapes: false };
    const builtins = new Set([...BUILTIN_FUNCTIONS, ...PAREN_KEYWORDS]);
    const check = (sql: string, allowRoutines: string[] = [], mode = plain) =>
        checkMysql(sql, { ...mode, builtins, allowRoutines: new Set(allowRoutines) });
    const types = (sql: string, mode = plain) => lexMysql(sql, mode).map((token) => token.type);

    it('reads strings, names and comments the way the session mode says', () => {
        assert.deepEqual(types("SELECT `a;``b`, 'x;''y\\'z', \"s;\" /* ; */ FROM t -- ;\n# ;"), [
            'word',
            'quoted',
            'punct',
            'string',
            'punct',
            'string',
            'word',
            'word',
        ]);
        // ANSI_QUOTES: "…" is a name
        assert.deepEqual(types('SELECT "a;b"', { ansiQuotes: true, noBackslashEscapes: false }), ['word', 'quoted']);
        // NO_BACKSLASH_ESCAPES: the backslash does not hide the quote that ends the string
        const tokens = lexMysql("SELECT 'a\\', f()", { ansiQuotes: false, noBackslashEscapes: true });
        assert.deepEqual(
            tokens.map((token) => token.value),
            ['SELECT', "'a\\'", ',', 'F', '(', ')']
        );
        assert.throws(() => lexMysql("SELECT 'a\\', f()", plain), QueryRejectedError);
        // `--` is a comment only in front of white space
        assert.deepEqual(types('SELECT 1--1'), ['word', 'number', 'punct', 'punct', 'number']);
        assert.deepEqual(types('SELECT 1 -- 1'), ['word', 'number']);
        assert.deepEqual(types('SELECT @a, @@global.x, ?'), [
            'word',
            'variable',
            'punct',
            'variable',
            'punct',
            'param',
        ]);
        assert.equal(lexMysql('SELECT now /* c */ ()', plain).at(-2)?.afterComment, true);
        assert.equal(lexMysql('SELECT now \n ()', plain).at(-2)?.afterComment, false);
    });

    it('accepts reading statements, strips one terminator and splits at placeholders', () => {
        assert.deepEqual(check('SELECT 1;').parts, ['SELECT 1']);
        assert.deepEqual(check("SELECT a FROM t WHERE b = ? AND c = '?' AND d = ?;").parts, [
            'SELECT a FROM t WHERE b = ',
            " AND c = '?' AND d = ",
            '',
        ]);
        for (const sql of [
            'WITH a AS (SELECT 1 AS x) SELECT * FROM a',
            'WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT * FROM n',
            '(SELECT 1) UNION ALL (SELECT 2)',
            'SELECT COUNT(*), count (*), MAX(a) OVER (PARTITION BY b ORDER BY c) FROM app.t GROUP BY d',
            "SELECT INSERT('abc', 1, 1, 'x'), REPLACE(a, 'x', 'y'), CONVERT(a USING utf8mb4), CHAR(65 USING ascii)",
            'SELECT CAST(a AS CHAR CHARACTER SET utf8mb4), CAST(b AS DECIMAL(10, 2)), a IN (1, 2) FROM t',
            "SELECT DATE_ADD(d, INTERVAL 1 DAY), EXTRACT(YEAR FROM d), TRIM(BOTH 'x' FROM a) FROM t",
            "SELECT `update`, t.`delete`, 'INTO OUTFILE' FROM `lock` AS t WHERE a = 0x1F AND b = 1e5",
            'SELECT * FROM t AS x (a, b) JOIN u USING (id) WHERE EXISTS (SELECT 1 FROM v)',
            "SELECT * FROM t WHERE MATCH (a, b) AGAINST ('x' IN BOOLEAN MODE)",
            'SELECT a -- note\nFROM t # more\nWHERE b IN /* why */ (1, 2)',
            'SELECT `größe`, straße FROM t LIMIT 10 OFFSET 5',
        ]) {
            check(sql);
        }
        assert.deepEqual(
            [...check('SELECT a FROM app.`V_Open` x').identifiers],
            ['SELECT', 'A', 'FROM', 'APP', 'V_OPEN', 'X']
        );
    });

    it('rejects everything else', () => {
        for (const sql of [
            'SELECT 1; SELECT 2',
            'SELECT 1; DROP TABLE t',
            'UPDATE t SET a = 1',
            'WITH a AS (SELECT 1) DELETE FROM t',
            'WITH a AS (SELECT 1) UPDATE t SET b = 1',
            'INSERT INTO t VALUES (1)',
            'REPLACE INTO t VALUES (1)',
            'SELECT 1 FROM t WHERE a = 1 INSERT',
            "SELECT * FROM t INTO OUTFILE '/tmp/x'",
            "SELECT a INTO DUMPFILE '/tmp/x' FROM t",
            'SELECT a INTO @x FROM t',
            'SELECT @x := 1',
            'SELECT * FROM t FOR UPDATE',
            'SELECT * FROM t FOR SHARE',
            'SELECT * FROM t LOCK IN SHARE MODE',
            'SELECT HIGH_PRIORITY * FROM t',
            'SELECT * FROM t PROCEDURE ANALYSE()',
            'SELECT NEXT VALUE FOR s',
            'SELECT NEXTVAL(s)',
            'SELECT s.nextval',
            'SET @a = 1',
            'CALL p()',
            'DO SLEEP(1)',
            'HANDLER t OPEN',
            'SHOW TABLES',
            "LOAD DATA INFILE '/etc/hostname' INTO TABLE t",
            'SELECT /*! 1, */ 2',
            'SELECT /*!80000 1, */ 2',
            'SELECT /*M! 1, */ 2',
            'SELECT /*+ MAX_EXECUTION_TIME(0) */ 1',
            'SELECT 1 /* open',
            "SELECT 'open",
            'SELECT `open',
            'SELECT (1',
            'SELECT 1)',
            'SELECT 1 -- c\r; DROP TABLE t',
            'SELECT 1 # c\u2028FROM t',
            'SELECT 1\0',
            'SELECT 1f(2)',
            'SELECT app.1f(2)',
            'SELECT 1(2)',
            'SELECT {fn now()}',
            'SELECT a:b',
            'SELECT \\N',
            '',
            ';',
        ]) {
            assert.throws(() => check(sql), QueryRejectedError, JSON.stringify(sql));
        }
    });

    it("calls only the server's own functions that compute, and what the operator allowed", () => {
        for (const sql of [
            "SELECT GET_LOCK('a', 1)",
            "SELECT RELEASE_LOCK('a')",
            'SELECT SLEEP(1)',
            'SELECT BENCHMARK(1000, 1)',
            "SELECT LOAD_FILE('/etc/passwd')",
            'SELECT LAST_INSERT_ID(5)',
            'SELECT f(1)',
            'SELECT app.f(1)',
            'SELECT `f`(1)',
            'SELECT f (1)',
            'SELECT f /* c */ (1)',
            // quoted or qualified, a name of the server means a stored function
            'SELECT `now`()',
            'SELECT app.now()',
            'SELECT app . concat (1)',
            // behind a comment the server looks for a stored function, whatever the session mode
            'SELECT NOW /* c */ ()',
            'SELECT count -- c\n(*)',
            'SELECT TRIM # c\n(a)',
            // a column list only where no call can stand
            'SELECT f (a, b) FROM t',
            'SELECT 1 FROM t AS x (f(1))',
        ]) {
            assert.throws(() => check(sql), QueryRejectedError, sql);
        }
        check('SELECT now (), NOW\n(), count(*) FROM t WHERE a IN /* c */ (1)');
        check('SELECT f(1), app.f(2), `F`(3) FROM t', ['F']);
        check('SELECT app.f(1) FROM t', ['APP.F']);
        assert.throws(() => check('SELECT f(1)', ['APP.F']), QueryRejectedError);
        assert.throws(() => check('SELECT other.f(1)', ['APP.F']), QueryRejectedError);
        // a server that does not have the function itself would run a stored function of that name
        const without = (name: string) => new Set([...builtins].filter((other) => other !== name));
        const lacking = (sql: string, name: string) =>
            checkMysql(sql, { ...plain, builtins: without(name), allowRoutines: new Set() });
        assert.throws(() => lacking('SELECT NVL(a, 1) FROM t', 'NVL'), /no built-in function of this server/);
        assert.throws(() => lacking("SELECT AGAINST ('x')", 'AGAINST'), QueryRejectedError);
        assert.throws(() => lacking("SELECT (a) AGAINST ('x')", 'AGAINST'), QueryRejectedError);
        assert.throws(() => lacking("SELECT f (a) AGAINST ('x')", 'AGAINST'), QueryRejectedError);
        lacking("SELECT * FROM t WHERE MATCH (a, b) AGAINST ('x')", 'AGAINST');
    });

    it('writes parameters as literals of the session mode', () => {
        assert.equal(mysqlLiteral("it's a \\ path", plain), "'it''s a \\\\ path'");
        assert.equal(
            mysqlLiteral("it's a \\ path", { ansiQuotes: true, noBackslashEscapes: true }),
            "'it''s a \\ path'"
        );
        assert.equal(mysqlLiteral(-5, plain), '(-5)');
        assert.equal(mysqlLiteral(true, plain), 'TRUE');
        assert.equal(mysqlLiteral(null, plain), 'NULL');
        assert.throws(() => mysqlLiteral('a\0b', plain), QueryRejectedError);
        assert.throws(() => mysqlLiteral(Number.NaN, plain), QueryRejectedError);
        const { parts } = check('SELECT * FROM t WHERE a = ? AND b >-?');
        assert.equal(
            bindParameters(parts, ["x' OR '1'='1", 5], plain),
            "SELECT * FROM t WHERE a =  'x'' OR ''1''=''1'  AND b >- (5) "
        );
        assert.throws(() => bindParameters(parts, ['x'], plain), QueryRejectedError);
        // the bound statement reads as one statement with the same calls
        check(bindParameters(check('SELECT ?').parts, ["'; DROP TABLE t; -- \\"], plain));
    });

    it('blocks a view whose definition calls a function, in whatever mode it is read', () => {
        const names = { builtins, allowRoutines: new Set(['APP.F_OK']) };
        assert.deepEqual(
            [
                ...(namesOfPlainView(
                    'select `o`.`id` AS `id`,ucase(`o`.`name`) AS `n` from `app`.`orders` `o`',
                    names
                ) ?? []),
            ],
            ['SELECT', 'O', 'ID', 'AS', 'UCASE', 'NAME', 'N', 'FROM', 'APP', 'ORDERS']
        );
        assert.ok(namesOfPlainView('select `app`.`f_ok`() AS `x`', names));
        assert.equal(namesOfPlainView('select `app`.`f_write`() AS `x`', names), undefined);
        // a call that only one reading of the string shows
        assert.equal(namesOfPlainView("select 'a\\' AS `a`, f_write() AS `b`, '' AS `c`", names), undefined);
        assert.equal(namesOfPlainView('select "a" AS `a`, f_write() AS "b"', names), undefined);
        assert.equal(namesOfPlainView('select /*! f_write() */ 1', names), undefined);
        // a definition the account may not read
        assert.equal(namesOfPlainView(null, names), undefined);
        assert.equal(namesOfPlainView('', names), undefined);
    });

    it('reads what an account may do from its grants', () => {
        const state = (...grants: string[]) => credentialOf(grants).credential;
        assert.equal(
            state('GRANT USAGE ON *.* TO `r`@`%`', 'GRANT SELECT, SHOW VIEW ON `app`.* TO `r`@`%`'),
            'read-only verified'
        );
        assert.equal(state('GRANT SELECT (`a`, `b`) ON `app`.`t` TO `r`@`%`'), 'read-only verified');
        assert.equal(state('GRANT SELECT, INSERT ON `app`.* TO `r`@`%`'), 'write-capable');
        assert.equal(state('GRANT SELECT (`a`), UPDATE (`b`) ON `app`.`t` TO `r`@`%`'), 'write-capable');
        assert.equal(state('GRANT ALL PRIVILEGES ON *.* TO `w`@`%` WITH GRANT OPTION'), 'write-capable');
        assert.equal(state('GRANT EXECUTE ON FUNCTION `app`.`f` TO `r`@`%`'), 'write-capable');
        assert.equal(state('GRANT USAGE ON *.* TO `r`@`%`', 'GRANT `reporting`@`%` TO `r`@`%`'), 'unverified');
    });

    it("takes for the server's own only the names it answers to itself", async () => {
        const serverError = (errno: number) => Object.assign(new Error('refused'), { errno, sqlState: 'HY000' });
        const asked: string[] = [];
        const server =
            (version: string, mode: string, database: string | null = null): Run =>
            async (sql) => {
                asked.push(sql);
                if (sql.startsWith('SELECT VERSION() AS')) return [{ version, mode }];
                if (sql === 'SELECT DATABASE() AS name') return [{ name: database }];
                if (sql === 'SELECT NOW()') return [{ now: 'x' }];
                // too few arguments; a syntax of its own; no such function; no database to look in
                if (sql === 'SELECT CONCAT()') throw serverError(1582);
                if (sql === 'SELECT CAST()' || sql === 'SELECT IN()') throw serverError(1064);
                if (sql === 'SELECT NVL()') throw serverError(1305);
                throw serverError(1046);
            };
        const found = await readServer(server('8.4.3', 'ONLY_FULL_GROUP_BY,ANSI_QUOTES'));
        assert.deepEqual(
            {
                flavor: found.flavor,
                sqlMode: found.sqlMode,
                lexMode: found.lexMode,
                natives: [...found.natives].sort(),
            },
            {
                flavor: 'mysql',
                sqlMode: 'ONLY_FULL_GROUP_BY,ANSI_QUOTES,IGNORE_SPACE',
                lexMode: { ansiQuotes: true, noBackslashEscapes: false },
                natives: ['CAST', 'CONCAT', 'IN', 'NOW'],
            }
        );
        assert.ok(asked.includes('SELECT GROUP_CONCAT()') && !asked.includes('SELECT GET_LOCK()'));
        // the functions belong to the version: the same version is not asked again, another one is
        asked.length = 0;
        assert.equal((await readServer(server('8.4.3', ''), found)).natives, found.natives);
        assert.equal(asked.length, 1);
        assert.notEqual((await readServer(server('8.4.4', ''), found)).natives, found.natives);
        const maria = await readServer(server('5.5.5-10.6.28-MariaDB-ubu2004', 'NO_BACKSLASH_ESCAPES'));
        assert.deepEqual([maria.flavor, maria.lexMode.noBackslashEscapes], ['mariadb', true]);
        // with a default database a stored function without parameters would run
        await assert.rejects(readServer(server('8.4.3', '', 'app')), /without a default database/);
        // an error of the connection says nothing about a name
        const broken: Run = async (sql) => {
            if (sql.startsWith('SELECT VERSION() AS')) return [{ version: '8.4.3', mode: '' }];
            if (sql === 'SELECT DATABASE() AS name') return [{ name: null }];
            throw Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
        };
        await assert.rejects(readServer(broken), /Connection lost/);
        for (const [version, mode] of [
            ['5.6.51', ''],
            ['5.7.7', ''],
            ['10.0.38-MariaDB', ''],
            ['unknown', ''],
            ['10.6.28-MariaDB', 'ORACLE,PIPES_AS_CONCAT'],
            ['8.4.3', "x' OR '1"],
        ] as const) {
            await assert.rejects(readServer(server(version, mode)), Error, version);
        }
    });
});

describe('kim query check and wire allowlist', () => {
    const origin = 'https://kim.example.com';
    const check = (text: string, allowReveal = false) => analyzeKimQuery(text, { origin, stage: 's', allowReveal });

    it('lexes URLs, strings and comments', () => {
        assert.deepEqual(
            lexKim('from https://kim.example.com/s/a--b -- comment\nwhere $.x == "a -- b" first 5').map((t) => t.type),
            ['word', 'url', 'word', 'punct', 'punct', 'word', 'punct', 'string', 'word', 'number']
        );
    });

    it('takes constructor payloads verbatim and names in backticks', () => {
        const tokens = lexKim('where $.d == MonthDay(--06-15) and $.t == Text(a -- b \\) c) and `at` == 1');
        assert.deepEqual(
            tokens.filter((t) => t.type === 'string' || t.type === 'name').map((t) => t.value),
            ['--06-15', 'a -- b \\) c', '`at`']
        );
        check(`from ${origin}/s/o where $.x == Text(reveal) first 5`);
    });

    it('plans paging: record windows, node anchors, written windows as is', () => {
        const records = planKimQuery(check(`from ${origin}/s/o select n = $.n -- end`));
        assert.equal(records.mode, 'records');
        assert.equal(
            recordPage(records.mode === 'records' ? records.text : '', 500, 1000)
                .split('\n')
                .at(-1),
            'first 500 skip 1000'
        );
        const nodes = planKimQuery(
            check(`from ${origin}/s/o order by $.at desc, $::position pick $.n reveal $.m`, true)
        );
        assert.ok(nodes.mode === 'nodes');
        assert.equal(
            nodePage(nodes, 250, 'Instant(2026-01-01T00:00:00Z), "b8", "b8"'),
            `from ${origin}/s/o order by $.at desc, $::position\nfirst 250 after (Instant(2026-01-01T00:00:00Z), "b8", "b8")\npick $.n, $.at reveal $.m`
        );
        const unpicked = planKimQuery(check(`from ${origin}/s/o order by $.at`));
        assert.ok(unpicked.mode === 'nodes');
        assert.equal(nodePage(unpicked, 500, undefined), `from ${origin}/s/o order by $.at\nfirst 500 pick $.at`);
        assert.equal(planKimQuery(check(`from ${origin}/s/o first 10`)).mode, 'single');
        assert.equal(planKimQuery(check(`at ${origin}/s/o/x pick $*`)).mode, 'single');
        assert.throws(() => planKimQuery(check(`from ${origin}/s/o order by [$.c].name`)), QueryRejectedError);
    });

    it('spells anchor values in their own comparison domain', () => {
        assert.equal(literalOf('Instant', '2026-01-01T00:00:00Z'), 'Instant(2026-01-01T00:00:00Z)');
        assert.equal(literalOf('PreciseNumber', '1500.00'), 'PreciseNumber(1500.00)');
        assert.equal(literalOf('Text', 'a "b"'), '"a \\"b\\""');
        assert.equal(literalOf('Number', 2.5), '2.5');
        assert.equal(literalOf('Number', null), 'Number()');
        assert.equal(literalOf('Link', 'https://x/(a)'), 'Link(https://x/(a\\))');
        assert.equal(literalOf('MultiOption', ['a', 'b']), 'MultiOption(a, b)');
    });

    it('accepts node and record queries and tells them apart', () => {
        assert.equal(check(`from ${origin}/s/orders where $.status == "open" first 50 pick $*`).records, false);
        assert.equal(check(`at ${origin}/s/orders/a, ${origin}/s/orders/b pick $*`).head, 'at');
        assert.equal(check(`referrers of ${origin}/s/c/x order by $::position first 5`).head, 'referrers');
        assert.equal(
            check(`from ${origin}/s/orders summarize n = count() by $.region order by n desc first 5`).records,
            true
        );
        check(`from ${origin}/s/orders where $.a == Instant(2026-06-30T12:00:00Z) first 5 reveal $.mail`, true);
    });

    it('rejects everything else', () => {
        for (const text of [
            '',
            'select 1',
            'referrers x',
            `from ${origin}/s/orders first 5 reveal $.mail`,
            'from https://other.example.com/s/orders first 5',
            'from HTTPS://other.example.com/s/orders first 5',
            `from ${origin}/other-stage/orders first 5`,
            `from ${origin}/s/../other-stage/orders first 5`,
            `from ${origin}/s/%2e%2e/other-stage/orders first 5`,
            `from ${origin}/s/orders where $.r == Reference( https://other.example.com/s/x/y) first 5`,
            `from ${origin}/s/orders where $.r == Reference(${origin}/other-stage/x/y) first 5`,
            `from ${origin}/s/orders -- c\rreveal $.mail first 5`,
            `from ${origin}/s/orders where $.a == "open first 5`,
            `from ${origin}/s/orders where ($.a == 1 first 5`,
            `from ${origin}/s/orders; first 5`,
        ]) {
            assert.throws(() => check(text), QueryRejectedError, JSON.stringify(text));
        }
    });

    it('lets only the query, listing, capabilities, key exchange and byte reads through', () => {
        const config = { url: origin, identityUrl: 'https://id.example.com' };
        assert.equal(isAllowedKimRequest(config, 'POST', `${origin}/rpc/live/query`), true);
        assert.equal(isAllowedKimRequest(config, 'POST', `${origin}/rpc/collection/listCollections`), true);
        assert.equal(isAllowedKimRequest(config, 'POST', 'https://id.example.com/rpc/identity/exchangeApiKey'), true);
        assert.equal(isAllowedKimRequest(config, 'GET', `${origin}/bytes/s/c/o@3/content`), true);
        assert.equal(isAllowedKimRequest(config, 'GET', `${origin}/s/9zzzz-0000-0000v/20000-0000-00012@1`), true);
        for (const [method, url] of [
            ['POST', `${origin}/rpc/resource/createDraft`],
            ['POST', `${origin}/rpc/live/register`],
            ['POST', `${origin}/rpc/identity/exchangeToken`],
            ['POST', `${origin}/rpc/identity/exchangeApiKey`],
            ['POST', `${origin}/rpc/stage/backupStage`],
            ['POST', `${origin}/rpc/file/readFile`],
            ['POST', `${origin}/bytes/s/drafts/d/blobs`],
            ['PUT', `${origin}/s/c/o`],
            ['DELETE', `${origin}/s/c/o`],
            ['GET', `${origin}/interchange/s`],
            ['GET', 'https://other.example.com/bytes/s/c/o'],
            ['GET', `${origin}/s/c/o`],
            ['GET', `${origin}/s/9zzzz-0000-0000v/t?reveal=x`],
            ['GET', `${origin}/s/9zzzz-0000-0000v/t/content`],
        ] as const) {
            assert.equal(isAllowedKimRequest(config, method, url), false, `${method} ${url}`);
        }
    });
});

describe('redis command allowlist', () => {
    it('accepts read-only commands and rejects writes, scripts and blocking commands', () => {
        assert.equal(parseReadOnlyCommand('hgetall user:1').name, 'HGETALL');
        assert.equal(parseReadOnlyCommand('XINFO GROUPS events').name, 'XINFO GROUPS');
        for (const command of [
            'SET a 1',
            'EVAL "x" 0',
            'XINFO HELP',
            'CLIENT LIST',
            'KEYS *',
            'GEOSEARCH g FROMLONLAT 0 0 BYRADIUS 1 km STORE x',
        ]) {
            assert.throws(() => parseReadOnlyCommand(command), QueryRejectedError, command);
        }
    });

    it('lets the client handshake through on the wire, but not writes', () => {
        assert.equal(isAllowedOnWire(['HELLO', '3']), true);
        assert.equal(isAllowedOnWire(['CLIENT', 'SETNAME', 'x']), true);
        assert.equal(isAllowedOnWire(['CLUSTER', 'SLOTS']), true);
        assert.equal(isAllowedOnWire(['SET', 'a', '1']), false);
        assert.equal(isAllowedOnWire(['CLIENT', 'KILL', 'x']), false);
        assert.equal(isAllowedOnWire(['MULTI']), false);
    });
});

describe('cosmos wire guard', () => {
    const request = (method: string, headers: Record<string, string>) => ({
        method: method as 'GET',
        headers: { get: (name: string) => headers[name.toLowerCase()] } as never,
    });

    it('allows reads and queries only', () => {
        assert.equal(isAllowedCosmosRequest(request('GET', {})), true);
        assert.equal(
            isAllowedCosmosRequest(
                request('POST', { 'x-ms-documentdb-isquery': 'True', 'content-type': 'application/query+json' })
            ),
            true
        );
        assert.equal(isAllowedCosmosRequest(request('POST', { 'content-type': 'application/json' })), false);
        assert.equal(
            isAllowedCosmosRequest(
                request('POST', { 'x-ms-documentdb-isquery': 'true', 'content-type': 'application/json' })
            ),
            false
        );
        for (const method of ['PUT', 'PATCH', 'DELETE'])
            assert.equal(isAllowedCosmosRequest(request(method, {})), false);
    });
});

describe('rest request allowlist', () => {
    const base = 'https://api.example.com/v1';
    const rules = compileRules(base, [
        'GET /items/**',
        'GET /users/*/',
        'POST /search',
        'GET https://files.example.com/**',
    ]);
    const agent = new Set(DEFAULT_AGENT_HEADERS);
    const get = (url: string, headers: Record<string, string> = {}): RestRequest => ({
        method: 'GET',
        url,
        headers,
        body: undefined,
    });
    const allowed = (request: RestRequest, headers?: ReadonlySet<string>) =>
        rejectionOf(rules, request, headers) === undefined;

    it('parses a request text with headers and body', () => {
        assert.deepEqual(
            parseRequestText(base, '\nPOST /search HTTP/1.1\r\nContent-Type: application/json\r\n\r\n{"q":1}'),
            {
                method: 'POST',
                url: `${base}/search`,
                headers: { 'content-type': 'application/json' },
                body: '{"q":1}',
            }
        );
        assert.deepEqual(parseRequestText(base, 'get https://files.example.com/a'), get('https://files.example.com/a'));
        assert.throws(() => parseRequestText(base, 'GET items'), /starting with \//);
        assert.throws(() => parseRequestText(base, 'GET /a\nAccept: x\naccept: y'), /duplicate header/);
        assert.throws(() => parseRequestText(base, 'GET /a\nno colon'), /not a header line/);
        assert.throws(() => parseRequestText(base, 'GET'), /METHOD URL/);
    });

    it('allows the configured methods, origins and paths', () => {
        assert.ok(allowed(get(`${base}/items/`)));
        assert.ok(allowed(get(`${base}/items/7/parts?page=2`)));
        assert.ok(allowed({ ...get(`${base}/items/7`), method: 'HEAD' }));
        assert.ok(allowed(get(`${base}/users/7/`)));
        assert.ok(allowed({ method: 'POST', url: `${base}/search`, headers: {}, body: '{}' }));
        assert.ok(allowed(get('https://files.example.com/x/y.pdf')));
        assert.ok(allowed(get(`${base}/items/1`, { accept: 'application/json' }), agent));
    });

    it('rejects other methods, paths and origins', () => {
        assert.ok(!allowed({ method: 'DELETE', url: `${base}/items/7`, headers: {}, body: undefined }));
        assert.ok(!allowed({ method: 'POST', url: `${base}/items/7`, headers: {}, body: '{}' }));
        assert.ok(!allowed({ method: 'POST', url: `${base}/search/x`, headers: {}, body: '{}' }));
        assert.ok(!allowed(get(`${base}/users/7/delete/`)));
        assert.ok(!allowed(get(`${base}/users/7`)));
        assert.ok(!allowed(get(`${base}/admin`)));
        assert.ok(!allowed(get('https://api.example.com/admin')));
        assert.ok(!allowed(get('http://api.example.com/v1/items/1')));
        assert.ok(!allowed(get('https://api.example.com:8443/v1/items/1')));
        assert.ok(!allowed(get('https://evil.example.com/v1/items/1')));
        assert.ok(!allowed(get('ftp://api.example.com/v1/items/1')));
    });

    it('rejects ambiguous paths that servers may resolve differently', () => {
        for (const path of [
            '/items/../admin',
            '/items/./1',
            '/items/%2e%2e/admin',
            '/items/%2E%2e/admin',
            '/items/a%2fb',
            '/items/a%5Cb',
            '/items/a\\b',
            '/items//1',
            '/items/.\t./admin',
            '/items/a b',
            '/items/1#x',
        ]) {
            assert.ok(!allowed(get(`${base}${path}`)), path);
        }
        assert.ok(!allowed(get('https://user:pw@api.example.com/v1/items/1')));
        assert.ok(!allowed(get('https://api.example.com@evil.example.com/v1/items/1')));
    });

    it('rejects every way of overriding the method', () => {
        for (const header of ['x-http-method-override', 'x-http-method', 'x-method-override']) {
            assert.ok(!allowed(get(`${base}/items/1`, { [header]: 'DELETE' })), header);
        }
        assert.ok(!allowed(get(`${base}/items/1?_method=DELETE`)));
        assert.ok(!allowed(get(`${base}/items/1?X-HTTP-Method-Override=DELETE`)));
    });

    it('limits agent headers and bodies', () => {
        assert.ok(!allowed(get(`${base}/items/1`, { authorization: 'Bearer x' }), agent));
        assert.ok(!allowed(get(`${base}/items/1`, { cookie: 'a=b' }), agent));
        assert.ok(allowed(get(`${base}/items/1`, { authorization: 'Bearer x' })));
        assert.ok(!allowed(get(`${base}/items/1`, { accept: 'a\rb' })));
        assert.ok(!allowed({ ...get(`${base}/items/1`), body: 'x' }));
    });

    it('rejects malformed rules', () => {
        for (const rule of [
            'GET',
            'get /a',
            'GET a',
            'GET /a?x=1',
            'GET /a/../b',
            'GET /a/%2fb',
            'GET https://u@h/a',
        ]) {
            assert.throws(() => compileRules(base, [rule]), /ALLOW rule/, rule);
        }
    });
});

describe('sftp request allowlist', () => {
    const uint32 = (value: number): Buffer => {
        const bytes = Buffer.alloc(4);
        bytes.writeUInt32BE(value);
        return bytes;
    };
    const text = (value: string): Buffer => Buffer.concat([uint32(Buffer.byteLength(value)), Buffer.from(value)]);
    /** A packet as it goes over the wire: length, type, fields. */
    const packet = (type: number, ...fields: Buffer[]): Buffer => {
        const body = Buffer.concat([Buffer.from([type]), ...fields]);
        return Buffer.concat([uint32(body.length), body]);
    };
    const id = uint32(7);
    const offset = Buffer.alloc(8);
    const noAttributes = uint32(0);
    const READ_ONLY = uint32(0x01);

    it('lets the requests through that list, look and read', () => {
        for (const [name, request] of [
            ['INIT', packet(1, uint32(3))],
            ['OPEN for reading', packet(3, id, text('/srv/a.csv'), READ_ONLY, noAttributes)],
            ['CLOSE', packet(4, id, text('handle'))],
            ['READ', packet(5, id, text('handle'), offset, uint32(32768))],
            ['LSTAT', packet(7, id, text('/srv/a.csv'))],
            ['FSTAT', packet(8, id, text('handle'))],
            ['OPENDIR', packet(11, id, text('/srv'))],
            ['READDIR', packet(12, id, text('handle'))],
            ['REALPATH', packet(16, id, text('/srv/Aufträge März.csv'))],
        ] as const) {
            assert.equal(isAllowedSftpPacket(request), true, name);
        }
    });

    it('rejects every request that writes, and every form it does not know', () => {
        const path = text('/srv/a.csv');
        for (const [name, request] of [
            ['OPEN for writing', packet(3, id, path, uint32(0x02), noAttributes)],
            ['OPEN for reading and writing', packet(3, id, path, uint32(0x03), noAttributes)],
            ['OPEN that appends', packet(3, id, path, uint32(0x05), noAttributes)],
            ['OPEN that creates', packet(3, id, path, uint32(0x09), noAttributes)],
            ['OPEN that truncates', packet(3, id, path, uint32(0x11), noAttributes)],
            ['OPEN that sets a mode', packet(3, id, path, READ_ONLY, uint32(0x04), uint32(0o777))],
            ['OPEN without flags', packet(3, id, path)],
            ['WRITE', packet(6, id, text('handle'), offset, text('evil'))],
            ['SETSTAT', packet(9, id, path, uint32(0x04), uint32(0o777))],
            ['SETSTAT without attributes', packet(9, id, path)],
            ['FSETSTAT', packet(10, id, text('handle'), uint32(0x01), Buffer.alloc(8))],
            ['REMOVE', packet(13, id, path)],
            ['MKDIR', packet(14, id, text('/srv/evil'), noAttributes)],
            ['RMDIR', packet(15, id, text('/srv/inbound'))],
            ['STAT, which the client has no use for', packet(17, id, path)],
            ['RENAME', packet(18, id, path, text('/srv/b.csv'))],
            ['READLINK', packet(19, id, path)],
            ['SYMLINK', packet(20, id, path, text('/srv/link'))],
            ['posix-rename', packet(200, id, text('posix-rename@openssh.com'), path, text('/srv/b.csv'))],
            ['hardlink', packet(200, id, text('hardlink@openssh.com'), path, text('/srv/b.csv'))],
            ['fsync', packet(200, id, text('fsync@openssh.com'), text('handle'))],
            ['an extension that only reads', packet(200, id, text('statvfs@openssh.com'), path)],
            ['INIT for another version', packet(1, uint32(6))],
            ['INIT with extensions', packet(1, uint32(3), text('x'), text('1'))],
            ['a type that does not exist', packet(99, id, path)],
            ['LSTAT with a second field', packet(7, id, path, uint32(0))],
            ['READ without a length', packet(5, id, text('handle'), offset)],
            ['two requests in one', Buffer.concat([packet(7, id, path), packet(13, id, path)])],
            ['a string longer than its packet', packet(7, id, uint32(4096), Buffer.from('/srv'))],
            ['a wrong length', Buffer.concat([uint32(99), Buffer.from([7]), id, path])],
            ['half a request', packet(7, id, path).subarray(0, 9)],
            ['nothing', Buffer.alloc(0)],
            ['a request larger than any of its own', packet(7, id, text('a'.repeat(70_000)))],
        ] as const) {
            assert.equal(isAllowedSftpPacket(request), false, name);
        }
    });

    it('sends nothing that is not on the list', () => {
        const sent: Buffer[] = [];
        const stream = { write: (chunk: Buffer) => sent.push(chunk) } as unknown as import('node:stream').Duplex;
        writeSftpPacket('exchange', stream, packet(7, id, text('/srv/a.csv')));
        assert.throws(() => writeSftpPacket('exchange', stream, packet(13, id, text('/srv/a.csv'))), WireGuardError);
        assert.throws(() => writeSftpPacket('exchange', stream, Buffer.alloc(2)), WireGuardError);
        assert.equal(sent.length, 1);
    });
});

describe('ssh wire guard', () => {
    /** Stands in for the library's protocol object: every method records that its message was sent. */
    class Protocol {
        readonly sent: string[] = [];
        /** A callback the library keeps on the object: not a message, so not the guard's business. */
        onWrite = (): void => undefined;

        #send(name: string): void {
            this.sent.push(name);
        }
        session(): void {
            this.#send('session');
        }
        subsystem(_channel: number, _name: string, _wantReply: boolean): void {
            this.#send('subsystem');
        }
        directTcpip(_channel: number, _window: number, _packetSize: number, _target: object): void {
            this.#send('directTcpip');
        }
        channelData(_channel: number, _data: Buffer): void {
            this.#send('channelData');
        }
        channelClose(): void {
            this.#send('channelClose');
        }
        exec(): void {
            this.#send('exec');
        }
        somethingNew(): void {
            this.#send('somethingNew');
        }
    }
    const lstat = Buffer.from('0000000a070000000100000001 2e'.replaceAll(' ', ''), 'hex');
    const remove = Buffer.from('0000000a0d0000000100000001 2e'.replaceAll(' ', ''), 'hex');

    it('lets an sftp connection open the sftp subsystem, send reading requests, and nothing else', () => {
        const protocol = new Protocol();
        guardSshProtocol('exchange', protocol, { kind: 'sftp' });
        protocol.session();
        protocol.subsystem(0, 'sftp', true);
        protocol.channelData(0, lstat);
        protocol.channelClose();
        assert.deepEqual(protocol.sent, ['session', 'subsystem', 'channelData', 'channelClose']);
        for (const attempt of [
            () => protocol.subsystem(0, 'netconf', true),
            () => protocol.exec(),
            () => protocol.directTcpip(0, 1, 1, { dstIP: 'db.example.com', dstPort: 5432 }),
            () => protocol.channelData(0, remove),
            () => protocol.channelData(0, lstat.subarray(0, 8)),
            () => protocol.channelData(0, 'rm -rf /\n' as unknown as Buffer),
            () => protocol.somethingNew(),
        ]) {
            assert.throws(attempt, WireGuardError);
        }
        assert.equal(protocol.sent.length, 4);
        assert.equal(typeof protocol.onWrite, 'function');
        // the guard cannot be taken off again
        assert.throws(() => Object.assign(protocol, { exec: Protocol.prototype.exec }), TypeError);
    });

    it('lets a tunnel open one connection to its one target, and nothing else', () => {
        const protocol = new Protocol();
        guardSshProtocol('erp', protocol, { kind: 'forward', host: 'db.example.com', port: 3306 });
        const forward = (dstIP: string, dstPort: number) => () =>
            protocol.directTcpip(0, 1, 1, { srcIP: '127.0.0.1', srcPort: 0, dstIP, dstPort });
        for (const attempt of [
            forward('other.example.com', 3306),
            forward('db.example.com', 22),
            forward('DB.example.com', 3306),
            () => protocol.session(),
            () => protocol.subsystem(0, 'sftp', true),
            () => protocol.exec(),
        ]) {
            assert.throws(attempt, WireGuardError);
        }
        forward('db.example.com', 3306)();
        // what goes through the tunnel is the database's protocol, with its own guard
        protocol.channelData(0, remove);
        assert.throws(forward('db.example.com', 3306), WireGuardError, 'a second connection');
        assert.deepEqual(protocol.sent, ['directTcpip', 'channelData']);
    });

    it("blocks every message of the library's protocol that starts or changes something at the server", () => {
        const library: { prototype: object } = createRequire(import.meta.url)('ssh2/lib/protocol/Protocol.js');
        const guarded = (use: Parameters<typeof guardSshProtocol>[2]) => {
            const protocol = Object.create(library.prototype) as Record<string, (...args: unknown[]) => unknown>;
            guardSshProtocol('exchange', protocol, use);
            return protocol;
        };
        const sftp = guarded({ kind: 'sftp' });
        const tunnel = guarded({ kind: 'forward', host: 'db.example.com', port: 3306 });
        for (const name of [
            'exec',
            'shell',
            'pty',
            'env',
            'signal',
            'windowChange',
            'x11Forward',
            'openssh_agentForward',
            'tcpipForward',
            'cancelTcpipForward',
            'directTcpip',
            'forwardedTcpip',
            'openssh_streamLocalForward',
            'openssh_cancelStreamLocalForward',
            'openssh_directStreamLocal',
            'openssh_noMoreSessions',
            'channelExtData',
            'authHostbased',
        ]) {
            assert.equal(typeof Object.getPrototypeOf(sftp)[name], 'function', `the library has no ${name}`);
            assert.throws(() => sftp[name]?.(0, 'x', true), WireGuardError, name);
            // a tunnel's `directTcpip` is let through for its target only, and these arguments name none
            assert.throws(() => tunnel[name]?.(0, 'x', true), WireGuardError, name);
        }
        // nor does a tunnel open the channel that commands, shells and subsystems need
        for (const name of ['session', 'subsystem']) {
            assert.throws(() => tunnel[name]?.(0, 'sftp', true), WireGuardError, name);
        }
    });

    it('tells a fingerprint from other text', () => {
        const fingerprint = hostKeyFingerprint(Buffer.from('a host key'));
        assert.match(fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
        assert.equal(isHostKeyFingerprint(fingerprint), true);
        for (const other of [
            `${fingerprint}=`,
            fingerprint.slice(7),
            'MD5:aa:bb',
            `sha256:${fingerprint.slice(7)}`,
            '',
        ]) {
            assert.equal(isHostKeyFingerprint(other), false, other);
        }
    });
});

describe('log analytics check for queries that stay in their workspace', () => {
    it('reads strings, comments and bracketed names', () => {
        const values = (kql: string): string[] => lexKql(kql).map((token) => `${token.kind}:${token.value}`);
        assert.deepEqual(values('T | where a == "x\\"y" // workspace("b")\n| take 1'), [
            'name:T',
            'other:|',
            'name:where',
            'name:a',
            'other:=',
            'other:=',
            'text:x"y',
            'other:|',
            'name:take',
            'other:1',
        ]);
        assert.deepEqual(values(`print @"a""b", @'c:\\d', h"secret"`), [
            'name:print',
            'other:@',
            'text:a"b',
            'other:,',
            'other:@',
            'text:c:\\d',
            'other:,',
            'name:h',
            'text:secret',
        ]);
        assert.deepEqual(values('print ```a\n"b```, ~~~c```d~~~'), [
            'name:print',
            'text:a\n"b',
            'other:,',
            'text:c```d',
        ]);
    });

    it('lets queries through that only name what is in the workspace', () => {
        for (const kql of [
            'AppRequests | where TimeGenerated > ago(1h) | summarize count() by AppRoleName',
            'union AppTraces, AppExceptions | take 10',
            'union withsource=_Table * | summarize rows = count() by _Table',
            'search "workspace(" | take 5',
            'AppTraces | where Message has "app(\'x\')" or Message == @"resource(""y"")"',
            'AppTraces // workspace("other").AppTraces\n| take 1',
            'AppTraces | extend app = AppRoleName, resource = _ResourceId | project app, resource, workspace = TenantId',
            'AppTraces | where isnotempty(resource) and app in ("a", "b")',
            "let workspaceOf = (name: string) { strcat('ws-', name) }; print workspaceOf('a')",
            'print ```workspace("other").AppTraces```',
            "AppTraces | project ['app'], ['resource']",
            'AppRequests | summarize arg_max(TimeGenerated, *) by AppRoleName | extend database_name = "x"',
        ]) {
            assert.equal(crossResourceCall(kql), undefined, kql);
            checkOwnResourceOnly(kql);
        }
    });

    it('rejects every way of naming another workspace, resource or service', () => {
        const rejected: [string, string][] = [
            ['workspace("other").AppTraces | take 1', 'workspace'],
            ['union AppTraces, workspace("11111111-2222-3333-4444-555555555555").AppTraces', 'workspace'],
            ["app('billing').requests | take 1", 'app'],
            [
                'resource("/subscriptions/s/resourceGroups/g/providers/Microsoft.Compute/virtualMachines/v").Heartbeat',
                'resource',
            ],
            ['adx("https://help.kusto.windows.net/Samples").StormEvents', 'adx'],
            ['arg("").Resources | take 1', 'arg'],
            ['cluster("help").database("Samples").StormEvents', 'cluster'],
            ['database("Samples").StormEvents', 'database'],
            ['AppTraces | join (workspace("other").AppTraces) on OperationId', 'workspace'],
            ['let other = workspace("other").AppTraces; other | take 1', 'workspace'],
            ['let f = () { app("billing").requests }; f()', 'app'],
            ['WORKSPACE("other").AppTraces', 'workspace'],
            ['workspace ("other").AppTraces', 'workspace'],
            ['workspace\n// a comment\n("other").AppTraces', 'workspace'],
            ['workspace\t(@"other").AppTraces', 'workspace'],
            ["['workspace']('other').AppTraces", 'workspace'],
            ['["app"]("billing").requests', 'app'],
            ["[ 'resource' ] ('x').Heartbeat", 'resource'],
            ['print "a" | union (workspace("other").AppTraces)', 'workspace'],
            ['print x = "// not a comment" | union workspace("other").AppTraces', 'workspace'],
            ['print x = @"a\\" | union workspace("other").AppTraces // "', 'workspace'],
            ['print ```a``` | union workspace("other").AppTraces', 'workspace'],
        ];
        for (const [kql, name] of rejected) {
            assert.equal(crossResourceCall(kql), name, kql);
            assert.throws(() => checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });

    it('rejects what it cannot read to the end', () => {
        for (const kql of [
            'AppTraces | where Message == "unterminated',
            "AppTraces | where Message == 'line\nbreak'",
            'print ```never closed',
            'print ~~~never closed```',
            'print @"never closed""',
        ]) {
            assert.throws(() => checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });
});
