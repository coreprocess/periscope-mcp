import type { Readable } from 'node:stream';
import mysql from 'mysql2';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { MysqlSourceConfig } from '../../config/sources.ts';
import { PeriscopeError, QueryRejectedError } from '../../core/errors.ts';
import type {
    ExecutionContext,
    PreparedQuery,
    ResultStream,
    SourceAdapter,
    SourceInfo,
    TabularStream,
} from '../adapter.ts';
import { AzureToken, serverIdentityTokens, type TokenRequest } from '../azure-token.ts';
import { likePattern, parseOptions, remaining, SQL_LISTING_LIMIT, splitPath, upTo } from '../common.ts';
import { openSshTunnel } from '../ssh/tunnel.ts';
import { loadMysqlInventory, type MysqlInventory, type MysqlServer, type Run, readServer } from './inventory.ts';
import { bindParameters, checkReadOnlyStatement, literal } from './lexer.ts';
import { type MappedColumn, type MysqlField, mapMysqlField } from './types.ts';

const BATCH_ROWS = 5000;
const INVENTORY_TTL_MS = 10 * 60_000;
const CONNECT_TIMEOUT_MS = 15_000;
/** Connections of one source at a time: every query and every `describe` has one of its own. */
const MAX_CONNECTIONS = 6;
const ENTRA_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';
const SYSTEM_SCHEMAS = "'information_schema', 'performance_schema', 'mysql', 'sys'";

const optionsSchema = z.object({ explain: z.boolean().optional() }).strict();
const paramsSchema = z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]));

interface Plan {
    sql: string;
}

const sourceError = (error: unknown): PeriscopeError =>
    error instanceof PeriscopeError
        ? error
        : new PeriscopeError('source_error', error instanceof Error ? error.message : String(error));

/** Hands out a fixed number of slots; a caller that is aborted while it waits leaves the queue. */
class Slots {
    #free: number;
    readonly #waiting: (() => void)[] = [];

    constructor(count: number) {
        this.#free = count;
    }

    async acquire(signal?: AbortSignal): Promise<() => void> {
        signal?.throwIfAborted();
        if (this.#free > 0) {
            this.#free--;
        } else {
            await new Promise<void>((resolve, reject) => {
                const onAbort = (): void => {
                    this.#waiting.splice(this.#waiting.indexOf(granted), 1);
                    reject(signal?.reason);
                };
                const granted = (): void => {
                    signal?.removeEventListener('abort', onAbort);
                    resolve();
                };
                this.#waiting.push(granted);
                signal?.addEventListener('abort', onAbort, { once: true });
            });
        }
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const next = this.#waiting.shift();
            if (next) next();
            else this.#free++;
        };
    }
}

const run =
    (connection: mysql.Connection): Run =>
    (sql) =>
        new Promise((resolve, reject) => {
            connection.query(sql, (error, rows) => {
                if (error) reject(error);
                else resolve(Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []);
            });
        });

export interface MysqlAdapterOptions {
    /** Replaces the request for Entra tokens (tests). */
    tokenRequest?: TokenRequest;
}

/**
 * MySQL and MariaDB: a session that the server itself holds to reading, a strict lexer with an allowlist of
 * functions, and a connection of its own for every query, closed when the query ends (concept §7.1 B).
 */
export class MysqlAdapter implements SourceAdapter {
    readonly config: MysqlSourceConfig;
    readonly #token: AzureToken | undefined;
    readonly #slots = new Slots(MAX_CONNECTIONS);
    readonly #allowRoutines: ReadonlySet<string>;
    /** What closes the SSH tunnel of a connection that goes through one. */
    readonly #tunnels = new WeakMap<mysql.Connection, () => void>();
    #server: MysqlServer | undefined;
    #inventory: MysqlInventory | undefined;
    #inventoryAt = 0;
    #log: Logger | undefined;

    constructor(config: MysqlSourceConfig, options: MysqlAdapterOptions = {}) {
        this.config = config;
        this.#allowRoutines = new Set(config.allowRoutines);
        this.#token = config.azureAuth
            ? new AzureToken(ENTRA_SCOPE, options.tokenRequest ?? serverIdentityTokens())
            : undefined;
    }

    /** A connection as the server opens it: signed in, nothing set. */
    async #open(withDatabase = true): Promise<mysql.Connection> {
        const c = this.config;
        const password = this.#token ? await this.#token.get() : c.password;
        // host and port are the database's as the SSH server sees them; the certificate is checked against that host
        const tunnel = c.ssh ? await openSshTunnel(c.name, c.ssh, { host: c.host, port: c.port }) : undefined;
        const connection = mysql.createConnection({
            ...(tunnel ? { stream: tunnel.stream } : {}),
            host: c.host,
            port: c.port,
            user: c.user,
            ...(password === undefined ? {} : { password }),
            ...(withDatabase && c.database !== undefined ? { database: c.database } : {}),
            // `require` verifies certificate and host name like `verify-full`; skipping the check takes `no-verify`
            ...(c.ssl === 'disable'
                ? {}
                : { ssl: { rejectUnauthorized: c.ssl !== 'no-verify', verifyIdentity: c.ssl !== 'no-verify' } }),
            // the server cannot ask this client for a local file: LOAD DATA LOCAL is not part of the session
            flags: ['-LOCAL_FILES'],
            multipleStatements: false,
            // an Entra token is the password, sent as it is: only inside verified TLS (the configuration sees to it)
            enableCleartextPlugin: c.azureAuth,
            charset: 'utf8mb4',
            supportBigNumbers: true,
            dateStrings: true,
            connectTimeout: CONNECT_TIMEOUT_MS,
        });
        if (tunnel) this.#tunnels.set(connection, tunnel.close);
        // an error of a connection nobody waits on (a reset while idle) would otherwise end the process
        connection.on('error', (error) => {
            this.#log?.warn({ error: error.message, source: c.name }, 'mysql connection error');
        });
        await new Promise<void>((resolve, reject) => {
            connection.connect((error) => (error ? reject(error) : resolve()));
        }).catch((error: unknown) => {
            this.#close(connection);
            throw error;
        });
        return connection;
    }

    /** Closes a connection, and the SSH tunnel it went through. */
    #close(connection: mysql.Connection): void {
        connection.destroy();
        this.#tunnels.get(connection)?.();
    }

    /** A connection whose session reads only, with the server's own limit on the run time of a statement. */
    async #session(server: MysqlServer, timeoutMs: number): Promise<mysql.Connection> {
        const connection = await this.#open();
        const limit =
            server.flavor === 'mariadb'
                ? `max_statement_time = ${Math.max(timeoutMs / 1000, 0.001).toFixed(3)}`
                : `max_execution_time = ${Math.min(Math.max(Math.ceil(timeoutMs), 1), 4_294_967_295)}`;
        try {
            const query = run(connection);
            await query(`SET SESSION sql_mode = '${server.sqlMode}', time_zone = '+00:00', ${limit}`);
            // every transaction of the session from here on, also the one that follows an implicit commit
            await query('SET SESSION TRANSACTION READ ONLY');
            await query('START TRANSACTION READ ONLY');
            return connection;
        } catch (error) {
            this.#close(connection);
            throw error;
        }
    }

    /** Runs `fn` on a reading session of its own. */
    async #reading<T>(server: MysqlServer, fn: (query: Run) => Promise<T>, timeoutMs = 60_000): Promise<T> {
        const release = await this.#slots.acquire();
        try {
            const connection = await this.#session(server, timeoutMs);
            try {
                return await fn(run(connection));
            } finally {
                this.#close(connection);
            }
        } finally {
            release();
        }
    }

    /** Reads the server over a connection without a default database, where no stored function is in reach. */
    async #readServer(): Promise<MysqlServer> {
        const connection = await this.#open(false);
        try {
            return await readServer(run(connection), this.#server);
        } finally {
            this.#close(connection);
        }
    }

    async init(log: Logger): Promise<void> {
        this.#log = log;
        await this.#refreshInventory();
    }

    #requireServer(): MysqlServer {
        if (!this.#server) throw new PeriscopeError('internal', `Source '${this.config.name}' is not initialized`);
        return this.#server;
    }

    async #refreshInventory(): Promise<MysqlInventory> {
        if (this.#inventory && Date.now() - this.#inventoryAt < INVENTORY_TTL_MS) return this.#inventory;
        // a server that was replaced by another version has other functions of its own
        const server = await this.#readServer();
        const inventory = await this.#reading(server, (query) =>
            loadMysqlInventory(query, server, this.#allowRoutines)
        );
        this.#server = server;
        this.#inventory = inventory;
        this.#inventoryAt = Date.now();
        this.#log?.info(
            {
                source: this.config.name,
                version: server.version,
                blockedViews: inventory.blockedViews.size,
                loadableFunctionsListed: inventory.loadableFunctionsListed,
            },
            'mysql inventory loaded'
        );
        return inventory;
    }

    info(): SourceInfo {
        const server = this.#server;
        const inventory = this.#inventory;
        return {
            name: this.config.name,
            type: 'mysql',
            description: this.config.description,
            queryLanguage: 'MySQL or MariaDB SQL (a single SELECT)',
            dialectHints: [
                ...(server ? [`Server: ${server.flavor === 'mariadb' ? 'MariaDB' : 'MySQL'} ${server.version}.`] : []),
                'Exactly one SELECT or WITH … SELECT; a trailing ";" is removed, no other ";" allowed.',
                'Parameters as ? with params: [value, …] (text, number, boolean or null).',
                'Use LIMIT/OFFSET for paging inside SQL; large results are fine, they are exported to files.',
                'Quote names with `backticks`. A column named like a function (count, max, position) needs them.',
                'Built-in functions that compute are available. Stored and loadable functions, and views that use them, are blocked unless allowlisted (ALLOW_ROUTINES); so are GET_LOCK, SLEEP, BENCHMARK, LOAD_FILE and sequences.',
                'Not available: SELECT … INTO, locking reads (FOR UPDATE, FOR SHARE), user variable assignment, optimizer hints and /*! … */ comments.',
                'The session runs in UTC: TIMESTAMP values and NOW() are UTC. A date the calendar does not have (0000-00-00) fails the query; select it with CAST(col AS CHAR).',
                ...(server?.lexMode.ansiQuotes ? ['sql_mode has ANSI_QUOTES: "…" is a name, not a string.'] : []),
                ...(server?.lexMode.noBackslashEscapes
                    ? ['sql_mode has NO_BACKSLASH_ESCAPES: a backslash in a string is a plain character.']
                    : []),
            ],
            options: { explain: 'boolean: return the execution plan (EXPLAIN) instead of rows' },
            params: 'array of positional values for ? placeholders',
            readOnlyLayers: [
                'read-only session and transaction (SET SESSION TRANSACTION READ ONLY, START TRANSACTION READ ONLY); the connection is closed after the query',
                'strict lexer: single SELECT, no INTO, no locking reads, no hints or executable comments, only built-in functions that compute',
                `function and view inventory: ${inventory ? `${inventory.blockedViews.size} view(s) blocked` : 'pending'}${
                    inventory && !inventory.loadableFunctionsListed
                        ? '; the account cannot list loadable functions (mysql.func)'
                        : ''
                }`,
                'no LOAD DATA LOCAL (not negotiated), one statement per request',
                ...(this.config.ssh
                    ? [
                          `SSH tunnel: each connection has an SSH connection that can forward to the database and do nothing else; ${
                              this.config.ssh.trustAnyHostKey
                                  ? 'WARNING: the host key is not checked (SSH_TRUST_ANY_HOST_KEY)'
                                  : 'host key pinned'
                          }`,
                      ]
                    : []),
            ],
            credential: inventory?.credential ?? 'unverified',
            ...(inventory ? { credentialNote: inventory.credentialNote } : {}),
        };
    }

    async validate(query: string, params: unknown, options: Record<string, unknown>): Promise<PreparedQuery> {
        const opts = parseOptions(optionsSchema, options);
        const values = paramsSchema.safeParse(params ?? []);
        if (!values.success) {
            throw new PeriscopeError(
                'invalid_argument',
                'params must be an array of values for ? placeholders (string, number, boolean or null)'
            );
        }
        const inventory = await this.#refreshInventory();
        const server = this.#requireServer();
        const checked = checkReadOnlyStatement(query, {
            ...server.lexMode,
            builtins: inventory.builtins,
            allowRoutines: this.#allowRoutines,
        });
        for (const identifier of checked.identifiers) {
            if (inventory.blockedViews.has(identifier)) {
                throw new QueryRejectedError(
                    `'${identifier}' is a view that uses a function this source does not let a query call, or one whose definition the account cannot read; allowlist it with ALLOW_ROUTINES after review`
                );
            }
        }
        const sql = bindParameters(checked.parts, values.data, server.lexMode);
        return {
            query,
            params: values.data,
            options: opts,
            plan: { sql: opts.explain ? `EXPLAIN ${sql}` : sql } satisfies Plan,
        };
    }

    /**
     * Has the server end that connection and its statement, over a connection of its own. KILL QUERY would not do:
     * the server forgets it when it arrives before the statement has started.
     */
    async #kill(threadId: number): Promise<void> {
        const connection = await this.#open();
        try {
            await run(connection)(`KILL CONNECTION ${threadId}`);
        } finally {
            this.#close(connection);
        }
    }

    async execute(prepared: PreparedQuery, context: ExecutionContext): Promise<ResultStream> {
        const plan = prepared.plan as Plan;
        const server = this.#requireServer();
        const release = await this.#slots.acquire(context.signal);
        let connection: mysql.Connection | undefined;
        let running = false;
        let rows: Readable | undefined;
        const stop = (): void => {
            const threadId = connection?.threadId;
            // closing the connection does not stop a statement that is still computing or sending; KILL does
            if (running && threadId) {
                running = false;
                this.#kill(threadId).catch((error: unknown) => {
                    context.log.warn({ error: sourceError(error).message }, 'mysql statement could not be stopped');
                });
            }
            if (connection) this.#close(connection);
        };
        const onAbort = (): void => {
            stop();
            // a connection that is closed reports nothing any more, so whoever waits for it is told here
            rows?.destroy(context.signal.reason);
        };
        const cleanup = (): void => {
            context.signal.removeEventListener('abort', onAbort);
            stop();
            release();
        };
        try {
            connection = await this.#session(server, remaining(context.deadline));
            context.signal.addEventListener('abort', onAbort, { once: true });
            // an abort before this point found no listener
            context.signal.throwIfAborted();
            running = true;
            const statement = connection.query({ sql: plan.sql, rowsAsArray: true, typeCast: false });
            const ended = (): void => {
                running = false;
            };
            // the listener for errors stays: one that arrives after an abort would otherwise end the process
            statement.on('error', ended).on('end', ended);
            const reading = statement.stream({ highWaterMark: BATCH_ROWS });
            rows = reading;
            const fields = await new Promise<MysqlField[]>((resolve, reject) => {
                reading.once('fields', (found: MysqlField[]) => resolve(found));
                reading.once('error', reject);
                reading.once('end', () => {
                    reject(new PeriscopeError('source_error', 'The statement returned no result set'));
                });
            });
            const mapped = fields.map(mapMysqlField);
            // nobody reads the stream of an aborted query, so it would never give its connection back
            context.signal.throwIfAborted();
            const batches = async function* (): AsyncGenerator<unknown[][]> {
                try {
                    let batch: unknown[][] = [];
                    for await (const row of reading as AsyncIterable<(Buffer | null)[]>) {
                        batch.push(row.map((value, i) => (mapped[i] as MappedColumn).convert(value)));
                        if (batch.length < BATCH_ROWS) continue;
                        yield batch;
                        batch = [];
                    }
                    if (batch.length > 0) yield batch;
                } catch (error) {
                    if (context.signal.aborted) throw context.signal.reason;
                    throw sourceError(error);
                } finally {
                    cleanup();
                }
            };
            return {
                format: 'parquet',
                columns: mapped.map((m) => m.column),
                batches: batches(),
            } satisfies TabularStream;
        } catch (error) {
            cleanup();
            if (context.signal.aborted) throw context.signal.reason;
            throw sourceError(error);
        }
    }

    async describe(path: string | undefined, filter: string | undefined): Promise<Record<string, unknown>> {
        const server = this.#requireServer();
        const parts = splitPath(path);
        const text = (value: string): string => literal(value, server.lexMode);
        const like = `LIKE ${text(likePattern(filter))} ESCAPE ${text('\\')}`;
        return this.#reading(server, async (query) => {
            if (parts.length === 0) {
                const schemas = await query(
                    `SELECT s.SCHEMA_NAME AS name, COUNT(t.TABLE_NAME) AS objects
                     FROM information_schema.SCHEMATA s
                     LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME
                     WHERE s.SCHEMA_NAME NOT IN (${SYSTEM_SCHEMAS}) AND s.SCHEMA_NAME ${like}
                     GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME`
                );
                const [current] = await query('SELECT DATABASE() AS name');
                return { level: 'schemas', database: current?.name ?? null, schemas };
            }
            if (parts.length === 1) {
                const schema = parts[0] as string;
                const objects = await query(
                    `SELECT TABLE_NAME AS name, CASE TABLE_TYPE WHEN 'VIEW' THEN 'VIEW' ELSE 'TABLE' END AS kind,
                            TABLE_ROWS AS estimated_rows, NULLIF(TABLE_COMMENT, '') AS comment
                     FROM information_schema.TABLES
                     WHERE TABLE_SCHEMA = ${text(schema)} AND TABLE_NAME ${like}
                     ORDER BY TABLE_NAME LIMIT ${SQL_LISTING_LIMIT + 1}`
                );
                const { listed, truncated } = upTo(SQL_LISTING_LIMIT, objects);
                return { level: 'objects', schema, objects: listed, truncated };
            }
            const [schema, name] = parts.slice(-2) as [string, string];
            const target = `TABLE_SCHEMA = ${text(schema)} AND TABLE_NAME = ${text(name)}`;
            const columns = await query(
                `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS \`key\`,
                        COLUMN_DEFAULT AS \`default\`, EXTRA AS extra, NULLIF(COLUMN_COMMENT, '') AS comment
                 FROM information_schema.COLUMNS
                 WHERE ${target} AND COLUMN_NAME ${like}
                 ORDER BY ORDINAL_POSITION`
            );
            if (columns.length === 0) throw new PeriscopeError('not_found', `Object '${schema}.${name}' not found`);
            const indexes = await query(
                `SELECT INDEX_NAME AS name, NON_UNIQUE = 0 AS \`unique\`,
                        GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ', ') AS columns
                 FROM information_schema.STATISTICS
                 WHERE ${target}
                 GROUP BY INDEX_NAME, NON_UNIQUE ORDER BY INDEX_NAME`
            );
            const foreignKeys = await query(
                `SELECT CONSTRAINT_NAME AS name,
                        GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ', ') AS columns,
                        CONCAT(REFERENCED_TABLE_SCHEMA, '.', REFERENCED_TABLE_NAME) AS references_table,
                        GROUP_CONCAT(REFERENCED_COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ', ') AS references_columns
                 FROM information_schema.KEY_COLUMN_USAGE
                 WHERE ${target} AND REFERENCED_TABLE_NAME IS NOT NULL
                 GROUP BY CONSTRAINT_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME ORDER BY CONSTRAINT_NAME`
            );
            const [view] = await query(
                `SELECT VIEW_DEFINITION AS definition FROM information_schema.VIEWS WHERE ${target}`
            );
            return {
                level: 'object',
                schema,
                name,
                columns: columns.map((column) => ({ ...column, nullable: column.nullable === 'YES' })),
                indexes: indexes.map((index) => ({ ...index, unique: Number(index.unique) === 1 })),
                foreignKeys,
                ...(view?.definition ? { viewDefinition: view.definition } : {}),
            };
        });
    }

    async close(): Promise<void> {
        // every connection belongs to a query or a describe and is closed with it
    }
}
