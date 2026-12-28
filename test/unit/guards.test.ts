import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { before, describe, it } from 'node:test';
import { isPeriscopeError, QueryRejectedError, WireGuardError } from '../../src/core/errors.ts';
import { isAllowedCosmosRequest } from '../../src/sources/cosmos/guard.ts';
import { isAllowedKimRequest } from '../../src/sources/kim/client.ts';
import { analyzeKimQuery, lexKim } from '../../src/sources/kim/guard.ts';
import { literalOf, nodePage, planKimQuery, recordPage } from '../../src/sources/kim/query.ts';
import {
    checkOwnResourceOnly,
    checkWithinReach,
    crossResourceCalls,
    namedWorkspaces,
} from '../../src/sources/loganalytics/guard.ts';
import { PARSER_LAYER_LISTS } from '../../src/sources/loganalytics/guard-parser.ts';
import { TEXT_LAYER_LISTS, writtenCrossResourceCalls } from '../../src/sources/loganalytics/guard-text.ts';
import {
    CheckUnavailableError,
    MAX_NESTING,
    MAX_WAITING,
    nestingOf,
    ParserQueue,
    readInWorker,
} from '../../src/sources/loganalytics/parser.ts';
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
import {
    savedFunctionQueries,
    spellingsReadDifferently,
    textsReadAgainAndAgain,
    waysOutOnlyTheParserSees,
    waysOutWithoutSuchACall,
} from '../helpers/kql-attacks.ts';
import { parserLayerReads } from '../helpers/parser-layer.ts';

/**
 * Fails where a text sixteen times as long takes a reader far more than sixteen times as long: 256 times where it
 * starts anew from many places of the text. Measured between 5,000 and 80,000 characters, where a reader that
 * passes over the text once came to 17 times at most on a busy machine and the ones this replaced to 230 and more.
 * Of several runs the shortest counts, which is the one least disturbed by what else the machine does; below half
 * a millisecond the clock says little, and a run of a second says enough.
 */
const assertReadOnce = (what: string, read: (text: string) => unknown, textOf: (chars: number) => string): void => {
    const timeOf = (text: string): number => {
        let shortest = Number.POSITIVE_INFINITY;
        for (let run = 0; run < 5; run++) {
            const started = performance.now();
            read(text);
            const took = performance.now() - started;
            shortest = Math.min(shortest, took);
            if (took > 1000) break;
        }
        return shortest;
    };
    const short = timeOf(textOf(5000));
    const long = timeOf(textOf(80_000));
    assert.ok(
        long / Math.max(short, 0.5) < 64,
        `${what}: ${long.toFixed(1)} ms for 80,000 characters, ${short.toFixed(1)} ms for 5,000`
    );
};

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
            check('SELECT d.id AS total, x "Alias", pkg.f, CAST(1 AS t_num) FROM sales . invoices d, "Own"."Tab"')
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
                ['SALES', 'INVOICES'],
                ['D'],
                ['Own', 'Tab'],
            ]
        );
        // an alias without AS, or an AS before anything but "," or FROM, still counts as a name
        assert.deepEqual(check('SELECT 1 total FROM dual').references, [['SELECT'], ['TOTAL'], ['FROM'], ['DUAL']]);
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

    it('drops the slash line that ends a statement in SQL*Plus, and only that', () => {
        const statement = 'SELECT 4 / 2 FROM dual';
        for (const end of ['\n/', '\n/  \n', ' \r\n \t/', '\n\n\u00a0\n /', ' \t\n\r/', ';\n/']) {
            assert.equal(check(`${statement}${end}`).sql, statement, JSON.stringify(end));
        }
        // a slash that has no line of its own stays what it is in the statement
        for (const sql of [`${statement} /`, `${statement}\r/`, `${statement}\n1 /`, `${statement}\n/ /`]) {
            assert.equal(check(sql).sql, sql, JSON.stringify(sql));
        }
        // of two slash lines only the last one goes
        assert.equal(check(`${statement}\n/\n/`).sql, `${statement}\n/`);
    });

    it('reads the blanks before a last slash once: the time grows with the text and no faster', () => {
        assertReadOnce(
            'line breaks before a word and a slash',
            check,
            (chars) => `SELECT 1 FROM dual${'\n'.repeat(chars)}x/`
        );
        assertReadOnce(
            'blank lines before a slash line',
            check,
            (chars) => `SELECT 1 FROM dual${' \n'.repeat(chars / 2)}/`
        );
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

    it('takes any scheme:// for a URL, from the letter it starts at to the next blank, bracket, comma or quote', () => {
        const urls = (text: string): string[] =>
            lexKim(text)
                .filter((t) => t.type === 'url')
                .map((t) => t.value);
        assert.deepEqual(urls('from HTTPS://Kim.Example.com/s/a, (x+y.z-1://b)'), [
            'HTTPS://Kim.Example.com/s/a',
            'x+y.z-1://b',
        ]);
        // a scheme starts at a letter: the digit, the dot and the dash before it are tokens of their own
        assert.deepEqual(urls('from 1a://b'), ['a://b']);
        assert.deepEqual(urls('where $.a.b://c == 1'), ['a.b://c']);
        assert.deepEqual(urls('from -a-b://c'), ['a-b://c']);
        // a path of names without `://` behind it holds no URL, and neither does a scheme with nothing behind it
        for (const text of [
            'where $.a.b.c == 1',
            'from a:/b',
            'from a:// b',
            'from a://',
            'from (a://)',
            'from ://b',
        ]) {
            assert.deepEqual(urls(text), [], text);
        }
        // after a URL the next one is found as well
        assert.deepEqual(urls('at a://b c.d://e\nf-g://h'), ['a://b', 'c.d://e', 'f-g://h']);
    });

    it('notes a clause word that stands many times once each, and plans such a query', () => {
        const analysis = check(`from ${origin}/s/o where $.a == 1 ${'first 5 '.repeat(3)}`);
        assert.deepEqual(analysis.clauses.get('first'), [8, 10, 12]);
        assert.deepEqual(analysis.clauses.get('where'), [2]);
        assertReadOnce('one clause word again and again', check, (chars) => 'from '.repeat(chars / 5));
        // more often than a call takes arguments
        assert.equal(planKimQuery(check(`from ${origin}/s/o ${'first '.repeat(200_000)}`)).mode, 'single');
        assert.equal(planKimQuery(check(`from ${origin}/s/o ${'pick $.a '.repeat(200_000)}`)).mode, 'nodes');
    });

    it('looks for a URL once in a path of names: the time grows with the text and no faster', () => {
        assertReadOnce('a path of many names', lexKim, (chars) => `select a${'.a'.repeat(chars / 2)}`);
        assertReadOnce(
            'a path of many names with a URL at its end',
            lexKim,
            (chars) => `at a${'.a'.repeat(chars / 2)}://b`
        );
        assertReadOnce('schemes without a letter', lexKim, (chars) => `at ${'-://'.repeat(chars / 4)}`);
        assertReadOnce('dashes and names before a URL', lexKim, (chars) => `at ${'-a'.repeat(chars / 2)}://b`);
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
    const OTHER = '00000000-0000-0000-0000-000000000002';

    it('lets queries through that only name what is in the workspace', async () => {
        for (const kql of [
            'AppRequests | where TimeGenerated > ago(1h) | summarize count() by AppRoleName',
            'union AppTraces, AppExceptions | take 10',
            'union withsource=_Table * | summarize rows = count() by _Table',
            'AppTraces | where Message has "workspace" or Message == @"c:\\resource" | take 5',
            'AppTraces // the workspace of the app\n| take 1',
            'AppTraces | extend app = AppRoleName, resource = _ResourceId | project app, resource, workspace = TenantId',
            'AppTraces | where isnotempty(resource) and app in ("a", "b")',
            'AzureDiagnostics | where Resource == "VAULT" and ResourceId has "x" | summarize count() by Resource',
            'AppTraces | where Properties.app == "shop" and tostring(Properties["resource"]) != ""',
            "let workspaceOf = (name: string) { strcat('ws-', name) }; print workspaceOf('a')",
            "AppTraces | project ['app'], ['resource'], [\"Message\"]",
            "['saved function']('a') | take 1",
            'AppRequests | summarize arg_max(TimeGenerated, *) by AppRoleName | extend database_name = "x"',
            "AppTraces | where Message == \"a\\tb\\\"c\" and Message !contains 'x\\'y' | project ['Message']",
            'let total = toscalar(AppRequests | count); AppRequests | summarize share = count() * 1.0 / total',
            'datatable(a: string, b: dynamic) ["x", dynamic({"k": [1, 2]})] | mv-expand b.k',
            'print ```a multi-line\nstring```, ~~~another~~~',
            'AppTraces\r\n| where Message has "ä 日本 😀"\r\n\t| take 1',
            'print datetime(2026-01-01), time(1h), guid(00000000-0000-0000-0000-000000000000), long(1), int(2)',
            'AppTraces | where Message =~ "x" and Message !~ "y" and AppRoleName in~ ("a")',
        ]) {
            assert.deepEqual(await crossResourceCalls(kql), [], kql);
            await checkOwnResourceOnly(kql);
            // the queries people write are nested a few levels deep, far from the limit
            assert.ok(nestingOf(kql) < MAX_NESTING / 20, kql);
        }
    });

    it('rejects every way of naming another workspace, resource or service', async () => {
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
            ['let f = (name: string) { workspace(name).AppTraces }; f("other")', 'workspace'],
            ['workspace ("other").AppTraces', 'workspace'],
            ['workspace\n// a comment\n("other").AppTraces', 'workspace'],
            ['workspace // a comment (with a parenthesis)\n("other").AppTraces', 'workspace'],
            ['workspace\t(@"other").AppTraces', 'workspace'],
            ['workspace(name="other").AppTraces', 'workspace'],
            ["['workspace']('other').AppTraces", 'workspace'],
            ['["app"]("billing").requests', 'app'],
            ['print "a" | union (workspace("other").AppTraces)', 'workspace'],
            ['print x = "// not a comment" | union workspace("other").AppTraces', 'workspace'],
            ['print x = @"a\\" | union workspace("other").AppTraces // "', 'workspace'],
            ['print ```a``` | union workspace("other").AppTraces', 'workspace'],
            ['find in (workspace("other").AppTraces) where true', 'workspace'],
            ['let other = materialize(workspace("other").AppTraces); other', 'workspace'],
            ['restrict access to (workspace("other").*); AppTraces', 'workspace'],
            ['AppTraces | invoke workspace("other")', 'workspace'],
        ];
        for (const [kql, name] of rejected) {
            assert.equal((await crossResourceCalls(kql))[0]?.name, name, kql);
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });

    it('rejects one of the names with a capital letter before a parenthesis, which only a reader other than Kusto calls', async () => {
        // Kusto reads a function of another name, the text reads a call: the two do not agree
        for (const kql of ['WORKSPACE("other").AppTraces', 'Workspace("other").T', 'union App("billing").requests']) {
            assert.deepEqual(await parserLayerReads(kql), { calls: [] }, kql);
            assert.equal(writtenCrossResourceCalls(kql).length, 1, kql);
            await assert.rejects(
                checkOwnResourceOnly(kql),
                (error: unknown) => error instanceof QueryRejectedError && error.message.includes('capital letter'),
                kql
            );
            await assert.rejects(
                checkWithinReach(kql, async () => undefined),
                QueryRejectedError,
                kql
            );
        }
    });

    it('rejects the spellings that Kusto and another reader split differently', async () => {
        for (const [what, kql] of spellingsReadDifferently(OTHER)) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, what);
        }
    });

    it('rejects them by the text alone, whatever the parser reads', () => {
        // a parser that read no call here would be contradicted by a place the text shows, or the text is rejected
        for (const [what, kql] of spellingsReadDifferently(OTHER)) {
            let places: number[] | 'rejected' = 'rejected';
            try {
                places = writtenCrossResourceCalls(kql);
            } catch (error) {
                assert.ok(error instanceof QueryRejectedError, what);
            }
            assert.ok(places === 'rejected' || places.length > 0, what);
        }
    });

    it('rejects a function called by a name that is not written plainly, whatever it calls', async () => {
        for (const kql of [
            "[ 'resource' ] ('x').Heartbeat",
            "[@'saved function']('a')",
            "['saved' 'function']('a')",
            "['saved\\x20function']('a')",
            '{saved}("a")',
            "[' workspace']('other').AppTraces",
            "['workspace ']('other').AppTraces",
            "[' saved function ']('a')",
            "['gespeicherte Größe']('a')",
            "['work\u017fpace']('other').AppTraces",
            '["w\u043erkspace"]("other").AppTraces',
        ]) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });

    it('rejects what is not valid KQL, and what is no query', async () => {
        for (const kql of [
            'AppTraces | where Message == "unterminated',
            "AppTraces | where Message == 'line\nbreak'",
            'print ```never closed',
            'print ~~~never closed```',
            'print @"never closed""',
            'AppTraces | where',
            'AppTraces | take 1)',
            'union (workspace)("other").AppTraces',
            'union workspace "other"',
            '.show tables',
            '// a comment first\n.show tables',
            `// a comment first\n.set-or-append T <| workspace("${OTHER}").T`,
            'workſpace("other").AppTraces',
        ]) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });

    it('rejects characters that cannot be seen or that only some readers take for a blank', async () => {
        for (const character of ['\r', '\u0000', '\u000b', '\u000c', '\u0085', '\u00a0', '\u00ad', '\u1680']) {
            await assert.rejects(checkOwnResourceOnly(`AppTraces |${character} take 1`), QueryRejectedError);
        }
        for (const character of ['\u180e', '\u2003', '\u200b', '\u200d', '\u2028', '\u2029', '\u2060', '\u3000']) {
            await assert.rejects(
                checkOwnResourceOnly(`AppTraces | where Message == "${character}"`),
                QueryRejectedError
            );
        }
        await assert.rejects(checkOwnResourceOnly('AppTraces | where Message == "\ud83d"'), QueryRejectedError);
        await assert.rejects(
            checkOwnResourceOnly('AppTraces |\u200b take 1'),
            (error: unknown) => error instanceof QueryRejectedError && error.message.includes('U+200B')
        );
    });

    it('turns down text that only looks like such a call: in a string, in a comment, after a column of that name', async () => {
        // the price of the second layer, which does not know what a string or a comment is
        for (const kql of [
            'search "workspace(" | take 5',
            'AppTraces | where Message has "app(\'x\')" or Message == @"resource(""y"")"',
            'AppTraces // workspace("other").AppTraces\n| take 1',
            'print ```workspace("other").AppTraces```',
            'AppTraces | where Message has "\'](" or Message has "[x]("',
            'AppTraces | where Message matches regex @"[^""](a)"',
            'AppTraces | where Message has "}("',
            'AppTraces | extend app = (AppRoleName)',
            'AzureDiagnostics | where Resource == ("VAULT")',
            'AzureDiagnostics | summarize count() by Resource, (bin(TimeGenerated, 1h))',
            // and text that only looks like one of the other constructs
            'AppTraces | where Message has "externaldata ("',
            'AppTraces // we evaluate the python output\n| take 1',
            'AppTraces | where Message has "macro-expand"',
            'AppTraces | where Message has "graph("',
            'AppTraces | where Message has "__init__("',
            'AppTraces | where Message has "alias database"',
            'AppTraces // the identity (managed) of the app\n| take 1',
            // a column named like one of the functions cannot be indexed, nor be a value on its own
            'AppTraces | extend name = app["name"]',
            'AppTraces | extend head = resource[0]',
            'AzureDiagnostics | extend head = Resource[0]',
            'let app = "shop"; let name = app; AppTraces | where AppRoleName == name',
            // a value named like one of the functions is accepted behind a pipe only
            'let app = "shop"; print strcat(app, "-a")',
            'let scale = (resource: string) { strcat(resource, "-a") }; print scale("x")',
            // a hint between evaluate and its plugin is a word the text layer does not know
            'AppTraces | evaluate hint.distribution=per_node bag_unpack(Properties)',
        ]) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
    });

    it('rejects every way out that calls none of the seven functions, in each layer by itself', async () => {
        for (const [what, kql] of waysOutWithoutSuchACall(OTHER)) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, what);
            assert.throws(() => writtenCrossResourceCalls(kql), QueryRejectedError, `${what}: the text layer`);
            assert.ok('rejected' in (await parserLayerReads(kql)), `${what}: the parser layer`);
        }
    });

    it('rejects what only the parser layer sees, because the text does not tell it from a harmless query', async () => {
        for (const [what, kql] of waysOutOnlyTheParserSees(OTHER)) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, what);
            await assert.rejects(
                checkWithinReach(kql, async () => undefined),
                QueryRejectedError,
                what
            );
            assert.ok('rejected' in (await parserLayerReads(kql)), `${what}: the parser layer`);
            assert.deepEqual(writtenCrossResourceCalls(kql), [], `${what}: the text layer sees nothing`);
        }
    });

    it('accepts a column named like one of the seven functions where a column can be meant', async () => {
        for (const kql of [
            'AzureDiagnostics | extend r = tostring(Resource) | summarize count() by Resource',
            'AppTraces | where isnotempty(app) and resource != "" | project app, cluster, database',
            'AuditLogs | extend name = InitiatedBy.app["displayName"], id = tostring(InitiatedBy.app.appId)',
            'AuditLogs | extend name = tostring(InitiatedBy["app"]["displayName"])',
            'AppTraces | extend head = Properties.resource[0], name = parse_json(Message).app["name"]',
            'AppTraces | join kind=inner (AppRequests | where isnotempty(app)) on app',
            'let app = "shop"; AppTraces | where AppRoleName == app',
            'let named = (resource: string) { AppTraces | where _ResourceId has resource }; named("x")',
            'AppTraces | where Message matches regex @"\\d{3}(-\\d{2,})?[a-z](x)" and Message matches regex "a{2,5}(b)"',
            'AppTraces | where Message has "[0-9](a)" or Message has @"[a-f\\d](b)"',
        ]) {
            assert.deepEqual(await crossResourceCalls(kql), [], kql);
            assert.deepEqual(await parserLayerReads(kql), { calls: [] }, kql);
        }
    });

    it('accepts table() and materialized_view() with a plain name only', async () => {
        for (const kql of [
            'table("AppTraces") | take 1',
            "union table('AppTraces'), table(\"App_Requests_CL\", 'all')",
            'table ( "AppTraces" , "hotcache" ) | take 1',
            'materialized_view("Daily") | union materialized_view(\'Daily\', 10m)',
            "['table']('AppTraces') | take 1",
            // prose in a comment is no call
            'AppTraces // join with the lookup table (optional)\n| take 1',
        ]) {
            assert.deepEqual(await crossResourceCalls(kql), [], kql);
        }
        for (const kql of [
            `table("workspace('${OTHER}').T")`,
            `table("workspace\\u0028'${OTHER}').T")`,
            `table(@"workspace(""${OTHER}"").T")`,
            `table(strcat("work", "space('${OTHER}').T"))`,
            'let f = (name: string) { table(name) }; f("AppTraces")',
            'table("AppTraces", "all", "x")',
            'table("AppTraces", strcat("a", "ll"))',
            'table("App Traces")',
            'table()',
            `materialized_view("cluster('${OTHER}').database('d').V")`,
            'materialized_view("Daily", "all")',
            `['table']("workspace('${OTHER}').T")`,
            `table // a name\n("workspace('${OTHER}').T")`,
            `table ("workspace('${OTHER}').T")`,
        ]) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
            assert.throws(() => writtenCrossResourceCalls(kql), QueryRejectedError, `${kql}: the text layer`);
            assert.ok('rejected' in (await parserLayerReads(kql)), `${kql}: the parser layer`);
        }
    });

    it('accepts the plugins that only compute on the rows they are given', async () => {
        for (const kql of [
            'AppTraces | evaluate bag_unpack(Properties)',
            'AppTraces | evaluate bag_unpack(Properties) : (Message: string, app: string)',
            'AppTraces | evaluate pivot(AppRoleName, count(), SeverityLevel)',
            'AppTraces | project AppRoleName, SeverityLevel | evaluate autocluster()',
            'AppTraces\n| evaluate\n    narrow()',
            'AppRequests | evaluate activity_counts_metrics(UserId, TimeGenerated, ago(7d), now(), 1d)',
            'AppTraces | evaluate ipv4_lookup(datatable(network: string) ["10.0.0.0/8"], ClientIP, network)',
        ]) {
            assert.deepEqual(await crossResourceCalls(kql), [], kql);
        }
    });

    it('accepts a function that is saved in the workspace, into which it does not see', async () => {
        for (const kql of savedFunctionQueries) assert.deepEqual(await crossResourceCalls(kql), [], kql);
    });

    it('rejects a word with two underscores in front wherever the parser reads one', async () => {
        for (const kql of ['union __crossCluster=true AppTraces', 'AppTraces | project __secret', 'print __x = 1']) {
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
        }
        // in a string it is text like any other
        await checkOwnResourceOnly('AppTraces | where Message has "__init__" | take 1');
    });

    it('holds the same lists in both layers, which share none', () => {
        const sorted = (names: string[]): string[] => [...names].sort();
        assert.deepEqual(
            sorted(TEXT_LAYER_LISTS.crossResourceFunctions),
            sorted(PARSER_LAYER_LISTS.crossResourceFunctions)
        );
        assert.deepEqual(sorted(TEXT_LAYER_LISTS.allowedPlugins), sorted(PARSER_LAYER_LISTS.allowedPlugins));
        assert.deepEqual(sorted(TEXT_LAYER_LISTS.rejectedPlugins), sorted(PARSER_LAYER_LISTS.rejectedPlugins));
        assert.deepEqual(sorted(TEXT_LAYER_LISTS.functionsOfAName), sorted(PARSER_LAYER_LISTS.functionsOfAName));
        const rejectedInText = [...TEXT_LAYER_LISTS.rejectedBeforeParenthesis, ...TEXT_LAYER_LISTS.rejectedWords];
        for (const name of [...PARSER_LAYER_LISTS.rejectedFunctions, ...PARSER_LAYER_LISTS.rejectedNames]) {
            assert.ok(rejectedInText.includes(name), name);
        }
        // no plugin is both accepted behind evaluate and rejected as a call
        for (const name of TEXT_LAYER_LISTS.rejectedPlugins) {
            assert.equal(TEXT_LAYER_LISTS.allowedPlugins.includes(name), false, name);
        }
        assert.deepEqual(TEXT_LAYER_LISTS.rejectedStatements, ['alias database', 'declare pattern']);
    });

    it('reads a text once, however it is made: twice the text takes the text layer twice the time', () => {
        /** The shortest of several runs, which is the one least disturbed by what else the machine does. */
        const timeOf = (kql: string): number => {
            let shortest = Number.POSITIVE_INFINITY;
            for (let run = 0; run < 7; run++) {
                const started = performance.now();
                assert.deepEqual(writtenCrossResourceCalls(kql), []);
                shortest = Math.min(shortest, performance.now() - started);
            }
            return shortest;
        };
        const sizes = [25_000, 50_000, 100_000];
        const shapes = sizes.map((chars) => textsReadAgainAndAgain(chars));
        for (const [index, [what]] of (shapes[0] ?? []).entries()) {
            const [small, middle, large] = shapes.map((ofSize) => timeOf(ofSize[index]?.[1] ?? ''));
            assert.ok(small !== undefined && middle !== undefined && large !== undefined);
            const times = `${what}: ${[small, middle, large].map((ms) => ms.toFixed(1)).join(', ')} ms for ${sizes.join(', ')} characters`;
            // four times the text: four times the time where each place is read once, sixteen times where the
            // reading starts anew at every word. Below half a millisecond the clock says little.
            assert.ok(large / Math.max(small, 0.5) < 8, times);
            // twice the text: twice the time, or four times
            assert.ok(large / Math.max(middle, 0.5) < 3, times);
        }
    });

    it('rejects a query that is too long or too deeply nested without parsing it', async () => {
        await assert.rejects(
            checkOwnResourceOnly(`AppTraces | where Message in (${'"a", '.repeat(20_000)}"a")`),
            (error: unknown) => error instanceof QueryRejectedError && error.message.includes('longer than')
        );
        const brackets: [string, string][] = [
            ['(', ')'],
            ['[', ']'],
            ['{', '}'],
        ];
        for (const [open, close] of brackets) {
            const deep = `print dynamic(${open.repeat(MAX_NESTING)}${close.repeat(MAX_NESTING)})`;
            const started = Date.now();
            await assert.rejects(
                readInWorker(deep),
                (error: unknown) => error instanceof QueryRejectedError && error.message.includes('levels deep')
            );
            assert.ok(Date.now() - started < 50, 'rejected before the parser saw it');
        }
        // nesting as deep as the limit is parsed
        const allowed = `print ${'('.repeat(MAX_NESTING - 1)}1${')'.repeat(MAX_NESTING - 1)}`;
        assert.deepEqual(await crossResourceCalls(allowed), []);
    });
});

describe('log analytics parser in its worker thread', () => {
    /** Passes the size checks and takes the parser seconds. */
    const SLOW = `AppTraces | where ${'a == 1 and '.repeat(8000)}a == 1`;

    it('does not load the parser into the thread that serves requests', async () => {
        const { loadKusto } = await import('../../src/sources/loganalytics/kusto.ts');
        assert.throws(() => loadKusto(), /worker thread only/);
        await crossResourceCalls('AppTraces | take 1');
        assert.equal(Object.hasOwn(globalThis, 'Kusto'), false);
        assert.equal(Object.hasOwn(globalThis, 'Bridge'), false);
    });

    it('rejects a query the parser does not finish in time, and reads the next one with a new worker', async () => {
        await crossResourceCalls('AppTraces | take 1');
        const started = Date.now();
        await assert.rejects(
            readInWorker(SLOW, '', 100),
            (error: unknown) => error instanceof QueryRejectedError && error.message.includes('too long to check')
        );
        assert.ok(Date.now() - started < 1000, 'the query was given up at its limit');
        assert.deepEqual(await crossResourceCalls('AppTraces | take 1'), []);
        await assert.rejects(checkOwnResourceOnly(`union workspace("${'0'.repeat(8)}").T`), QueryRejectedError);
    });

    it('rejects the texts the parser itself fails on', async () => {
        // two texts the library throws on, found by the long differential run (seed 20261228)
        const faults = [
            'wo{rkspace }// c\n("00000000-0000-0000-0000-000000000002").T',
            'T | evaluate hint.distribution={\np}er_node pivot(a, count())',
        ];
        for (const kql of faults) {
            assert.ok('rejected' in (await parserLayerReads(kql)), kql);
            await assert.rejects(checkOwnResourceOnly(kql), QueryRejectedError, kql);
            await assert.rejects(
                checkWithinReach(kql, async () => undefined),
                QueryRejectedError,
                kql
            );
            assert.deepEqual(await crossResourceCalls('AppTraces | take 1'), []);
        }
    });

    it('keeps the thread that serves requests free while the parser works', async () => {
        await crossResourceCalls('AppTraces | take 1');
        let longestPause = 0;
        let last = performance.now();
        const ticking = setInterval(() => {
            const now = performance.now();
            longestPause = Math.max(longestPause, now - last);
            last = now;
        }, 5);
        const slow = await Promise.allSettled([SLOW, SLOW, SLOW].map((kql) => readInWorker(kql, '', 300)));
        clearInterval(ticking);
        assert.deepEqual(
            slow.map((outcome) => outcome.status),
            ['rejected', 'rejected', 'rejected']
        );
        assert.ok(longestPause < 200, `the thread stood still for ${Math.round(longestPause)} ms`);
    });

    it('reads a text that is made to be read again and again in the worker, and leaves this thread free', async () => {
        await crossResourceCalls('AppTraces | take 1');
        let longestPause = 0;
        let last = performance.now();
        const ticking = setInterval(() => {
            const now = performance.now();
            longestPause = Math.max(longestPause, now - last);
            last = now;
        }, 5);
        const outcomes = await Promise.allSettled(
            textsReadAgainAndAgain(98_000).map(([, kql]) => crossResourceCalls(kql))
        ).finally(() => clearInterval(ticking));
        for (const [index, outcome] of outcomes.entries()) {
            // each is harmless; on a machine that is busy the parser may not get through one in its time
            const givenUp =
                outcome.status === 'rejected' &&
                outcome.reason instanceof QueryRejectedError &&
                outcome.reason.message.includes('too long to check');
            assert.ok(givenUp || (outcome.status === 'fulfilled' && outcome.value.length === 0), `text ${index}`);
        }
        assert.ok(longestPause < 200, `the thread stood still for ${Math.round(longestPause)} ms`);
    });

    it('lets only so many queries wait for the parser', async () => {
        const asked = MAX_WAITING + 8;
        const outcomes = await Promise.allSettled(
            Array.from({ length: asked }, (_, index) => readInWorker(`AppTraces | take ${index + 1}`))
        );
        const turnedAway = outcomes.filter(
            (outcome) =>
                outcome.status === 'rejected' &&
                isPeriscopeError(outcome.reason) &&
                outcome.reason.code === 'limit_exceeded'
        );
        const read = outcomes.filter((outcome) => outcome.status === 'fulfilled');
        assert.equal(read.length + turnedAway.length, asked);
        // one may be with the parser already, the others wait
        assert.ok(turnedAway.length === 7 || turnedAway.length === 8, `${turnedAway.length} were turned away`);
        assert.deepEqual(await crossResourceCalls('AppTraces | take 1'), []);
    });
});

describe('log analytics queue before the parser', () => {
    const helper = (name: string): URL => new URL(`../helpers/${name}`, import.meta.url);
    const standIn = (): ParserQueue => new ParserQueue(helper('reader-worker.ts'));
    const turnedAway = (outcome: PromiseSettledResult<unknown>): boolean =>
        outcome.status === 'rejected' &&
        outcome.reason instanceof CheckUnavailableError &&
        outcome.reason.code === 'limit_exceeded';

    it('lets the callers take turns, however many queries one of them has waiting', async () => {
        const queue = standIn();
        const served: string[] = [];
        const ask = (caller: string, name: string): Promise<void> =>
            queue.read('wait 5', caller, 1000).then(() => {
                served.push(name);
            });
        await Promise.all([
            ...['a1', 'a2', 'a3', 'a4', 'a5'].map((name) => ask('a', name)),
            ask('b', 'b1'),
            ask('c', 'c1'),
            ask('b', 'b2'),
        ]);
        assert.deepEqual(served, ['a1', 'b1', 'c1', 'a2', 'b2', 'a3', 'a4', 'a5']);
    });

    it('reads the query of a caller who comes to wait before the next one of the caller it is reading for', async () => {
        const queue = standIn();
        await queue.read('ok', 'a', 1000);
        const served: string[] = [];
        const ask = (caller: string, name: string, kql: string): Promise<void> =>
            queue.read(kql, caller, 1000).then(() => {
                served.push(name);
            });
        // the worker reads a1 while the others come to wait
        await Promise.all([
            ask('a', 'a1', 'wait 100'),
            ask('a', 'a2', 'ok'),
            ask('a', 'a3', 'ok'),
            ask('b', 'b1', 'ok'),
            ask('c', 'c1', 'ok'),
            ask('b', 'b2', 'ok'),
        ]);
        assert.deepEqual(served, ['a1', 'b1', 'c1', 'a2', 'b2', 'a3']);
    });

    it('makes the caller with the most waiting give way in a full queue', async () => {
        const queue = standIn();
        const own = Array.from({ length: MAX_WAITING }, () => queue.read('wait 1', 'many', 1000));
        const others = [queue.read('ok', 'one', 1000), queue.read('ok', 'two', 1000)];
        // the one with the most waiting cannot add to them
        const more = queue.read('ok', 'many', 1000);
        const outcomes = await Promise.allSettled([...own, ...others, more]);
        assert.deepEqual(outcomes.map(turnedAway), [
            ...Array.from({ length: MAX_WAITING - 2 }, () => false),
            true,
            true,
            false,
            false,
            true,
        ]);
    });

    it('turns a caller away where every caller that waits has as few waiting', async () => {
        const queue = standIn();
        const waiting = Array.from({ length: MAX_WAITING }, (_, index) => queue.read('ok', `caller ${index}`, 1000));
        const late = await Promise.allSettled([queue.read('ok', 'late', 1000)]);
        assert.deepEqual(late.map(turnedAway), [true]);
        assert.equal((await Promise.all(waiting)).length, MAX_WAITING);
    });

    it('answers a query the parser failed on and one that takes too long, and reads the next with a new worker', async () => {
        const queue = standIn();
        await assert.rejects(
            queue.read('fail', 'a', 1000),
            (error: unknown) => error instanceof QueryRejectedError && error.message.includes('parser failed')
        );
        assert.deepEqual(await queue.read('ok', 'a', 1000), { calls: [] });
        await assert.rejects(
            queue.read('wait 2000', 'a', 50),
            (error: unknown) => error instanceof QueryRejectedError && error.message.includes('too long to check')
        );
        assert.deepEqual(await queue.read('ok', 'a', 1000), { calls: [] });
    });

    it('answers every query that waits when the parser cannot be loaded', async () => {
        const queue = new ParserQueue(helper('unloadable-worker.ts'));
        const outcomes = await Promise.allSettled(['a', 'a', 'b'].map((caller) => queue.read('ok', caller, 1000)));
        for (const outcome of outcomes) {
            assert.ok(
                outcome.status === 'rejected' &&
                    outcome.reason instanceof CheckUnavailableError &&
                    outcome.reason.code === 'internal' &&
                    outcome.reason.message === 'The KQL parser could not be loaded'
            );
        }
    });
});

describe('log analytics guard for a query that came through a source group', () => {
    const ONE = '00000000-0000-0000-0000-000000000001';
    const TWO = '00000000-0000-0000-0000-000000000002';
    const RESOURCE =
        '/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/rg/providers/microsoft.operationalinsights/workspaces/one';
    /** What a group covers, as the guard asks for it: the first of the names that is outside. */
    const covering =
        (...covered: string[]) =>
        async (names: string[]): Promise<string | undefined> =>
            names.find((name) => !covered.includes(name));
    const reach = covering(ONE, RESOURCE);

    it('reads which workspaces a query names', async () => {
        assert.deepEqual(await namedWorkspaces('AppTraces | take 1'), []);
        assert.deepEqual(
            await namedWorkspaces(
                `union workspace("${ONE}").T, workspace('${TWO.toUpperCase()}').T, workspace("${ONE}").U`
            ),
            [ONE, TWO]
        );
        for (const kql of [
            'app("billing").requests',
            `workspace("${ONE}").T | union adx("https://example.com/db").T`,
            'let w = "x"; workspace(w).T',
            `workspace(strcat("${ONE}")).T`,
            `workspace("${ONE}", "x").T`,
            'workspace().T',
        ]) {
            assert.equal(await namedWorkspaces(kql), 'unrestricted', kql);
        }
        // a literal with an escape is not taken by its looks
        assert.equal(await namedWorkspaces(`workspace("${ONE.replace('0', '\\0')}").T`), 'unrestricted');
    });

    it('never says that a query names nothing when it could not tell', async () => {
        // whoever asks takes a query that was rejected here for one that may name anything
        for (const kql of ['print "never closed', 'print x = "workspace(\'other\')"', '.show tables']) {
            await assert.rejects(namedWorkspaces(kql), QueryRejectedError, kql);
        }
        // nor for a query that goes out without one of the seven functions
        for (const [what, kql] of waysOutWithoutSuchACall(TWO)) {
            await assert.rejects(namedWorkspaces(kql), QueryRejectedError, what);
        }
        for (const [what, kql] of spellingsReadDifferently(TWO)) {
            let named: string[] | 'unrestricted' = 'unrestricted';
            try {
                named = await namedWorkspaces(kql);
            } catch (error) {
                assert.ok(error instanceof QueryRejectedError, what);
            }
            assert.ok(named === 'unrestricted' || named.includes(TWO), what);
        }
    });

    it('passes a query that stays in its workspace without asking what the group covers', async () => {
        const never = async (): Promise<string | undefined> => {
            throw new Error('not asked');
        };
        assert.deepEqual(await checkWithinReach('AppTraces | where Message has "workspace" | take 1', never), []);
        assert.deepEqual(await checkWithinReach('AppTraces | extend workspace = "x", app = 1', never), []);
    });

    it('passes workspace() with the ID or resource ID of a workspace the group covers, however it is written', async () => {
        for (const kql of [
            `workspace("${ONE}").AppTraces | take 1`,
            `workspace('${ONE.toUpperCase()}').AppTraces`,
            `workspace ( "${ONE}" ) . AppTraces`,
            `['workspace']("${ONE}").AppTraces`,
            `["workspace"] ("${ONE}").AppTraces`,
            `workspace // the other one\n("${ONE}").AppTraces`,
            `union AppTraces, workspace("${ONE}").AppTraces, workspace("${ONE}").AppRequests`,
            `let other = workspace("${ONE}").AppTraces; other | take 1`,
        ]) {
            assert.deepEqual(await checkWithinReach(kql, reach), [ONE], kql);
        }
        assert.deepEqual(
            await checkWithinReach(
                `workspace("${RESOURCE.toUpperCase()}").T | join (workspace("${ONE}").U) on Id`,
                reach
            ),
            [RESOURCE, ONE]
        );
    });

    it('rejects every workspace the group does not cover and every other way out', async () => {
        for (const kql of [
            // another workspace, and one by a name: a name does not say which workspace is meant
            `workspace("${TWO}").AppTraces`,
            'workspace("one").AppTraces',
            `union workspace("${ONE}").T, workspace("${TWO}").T`,
            `workspace("${ONE}").T | join (workspace('${TWO}').T) on Id`,
            `workspace("${RESOURCE}/tables/x").T`,
            `workspace(" ${ONE}").T`,
            `workspace("${ONE} ").T`,
            `workspace("${ONE}\n").T`,
            `workspace("${ONE.replace('-', '\\u002d')}").T`,
            'workspace("*").T',
            'workspace("").T',
            // an argument that is not one string literal
            `let w = "${TWO}"; workspace(w).T`,
            `workspace(strcat("${ONE}", "")).T`,
            `workspace("${ONE.slice(0, 10)}" "${ONE.slice(10)}").T`,
            `workspace(h"${ONE}").T`,
            `workspace(@"${ONE}").T`,
            `workspace(\`\`\`${ONE}\`\`\`).T`,
            `workspace(name="${ONE}").T`,
            // a literal with an escape may say something else to Kusto than it seems to say here
            `workspace("${ONE.replace('0', '\\0')}").T`,
            `workspace("${RESOURCE.replace('/one', '/\\x6fne')}").T`,
            `['work\\x73pace']("${TWO}").T`,
            `['work\u017fpace']("${ONE}").T`,
            `workspace("${ONE}", "${TWO}").T`,
            `workspace(("${ONE}")).T`,
            'workspace().T',
            `workspace("${ONE}"`,
            // every other function that reads from another place, also beside an allowed workspace
            'app("billing").requests',
            `workspace("${ONE}").T | union app("billing").requests`,
            `resource("${RESOURCE}").Heartbeat`,
            'adx("https://example.com/Samples").StormEvents',
            'arg("").Resources',
            `cluster("${ONE}").database("x").T`,
            `database("${ONE}").T`,
            `["app"]("${ONE}").requests`,
            `workspace\n// workspace("${ONE}")\n("${TWO}").T`,
            // a workspace the group covers beside text that only looks like a call
            `workspace("${ONE}").T | where Message has "workspace("`,
            // what is not valid KQL
            `workspace("${ONE}").T | where Message == "unterminated`,
        ]) {
            await assert.rejects(checkWithinReach(kql, reach), QueryRejectedError, kql);
        }
    });

    it('rejects the spellings that Kusto and another reader split differently', async () => {
        // each of them names a workspace the group does not cover; none may pass as a query that names nothing
        for (const [what, kql] of spellingsReadDifferently(TWO)) {
            await assert.rejects(checkWithinReach(kql, reach), QueryRejectedError, what);
        }
        // with a workspace the group covers, each is rejected for its spelling or passes with that workspace
        for (const [what, kql] of spellingsReadDifferently(ONE)) {
            const named = await checkWithinReach(kql, reach).catch((error: unknown) => {
                assert.ok(error instanceof QueryRejectedError, what);
                return undefined;
            });
            assert.ok(named === undefined || named.join() === ONE, what);
        }
    });

    it('rejects every way out that calls none of the seven functions, also beside a workspace the group covers', async () => {
        for (const [what, kql] of waysOutWithoutSuchACall(TWO)) {
            await assert.rejects(checkWithinReach(kql, reach), QueryRejectedError, what);
        }
        for (const [what, kql] of waysOutWithoutSuchACall(ONE)) {
            await assert.rejects(checkWithinReach(kql, reach), QueryRejectedError, what);
            await assert.rejects(
                checkWithinReach(`workspace("${ONE}").T | union (${kql})`, reach),
                QueryRejectedError,
                what
            );
        }
        for (const kql of savedFunctionQueries) assert.deepEqual(await checkWithinReach(kql, reach), [], kql);
    });

    it('rejects everything that names a workspace when the group covers none', async () => {
        const nothing = covering();
        await assert.rejects(checkWithinReach(`workspace("${ONE}").T`, nothing), QueryRejectedError);
        assert.deepEqual(await checkWithinReach('AppTraces', nothing), []);
    });

    it('says of a resource ID that reads like a call that the workspace ID names the workspace as well', async () => {
        // a resource group's name may hold parentheses and letters outside ASCII
        const idOf = (group: string): string =>
            `/subscriptions/00000000-0000-0000-0000-000000000000/resourcegroups/${group}/providers/microsoft.operationalinsights/workspaces/logs`;
        const everything = async (): Promise<string | undefined> => undefined;
        for (const group of [
            'rg-büro(1)',
            'rg-app(1)',
            'rg-app (1)',
            'rg-workspace(1)',
            'rg-externaldata(1)',
            'rg-http_request(1)',
            'rg-table(1)',
        ]) {
            await assert.rejects(
                checkWithinReach(`workspace("${idOf(group)}").Heartbeat`, everything),
                (error: unknown) =>
                    error instanceof QueryRejectedError &&
                    error.message.endsWith(
                        'Where this text is part of the resource ID of a workspace, name the workspace by its workspace ID (the GUID) instead'
                    ),
                group
            );
        }
        // parentheses alone refuse nothing, and a workspace ID holds nothing that could
        for (const group of ['rg-logs(1)', 'rg-(app)', 'rg-büro']) {
            assert.deepEqual(await checkWithinReach(`workspace("${idOf(group)}").Heartbeat`, everything), [
                idOf(group),
            ]);
        }
        assert.deepEqual(await checkWithinReach(`workspace("${ONE}").Heartbeat`, reach), [ONE]);
        // and where a name is not covered or not plain, the answer names the workspace ID as the form that always works
        for (const kql of ['workspace("logs-by-name").Heartbeat', 'workspace(strcat("a", "b")).Heartbeat']) {
            await assert.rejects(
                checkWithinReach(kql, reach),
                (error: unknown) =>
                    error instanceof QueryRejectedError &&
                    error.message.includes('workspace ID (the GUID, the form that always works)'),
                kql
            );
        }
    });

    it('does not repeat a long name in its answer', async () => {
        const long = 'x'.repeat(5000);
        await assert.rejects(
            checkWithinReach(`workspace("${long}").T`, reach),
            (error: unknown) => error instanceof QueryRejectedError && error.message.length < 400
        );
    });
});
