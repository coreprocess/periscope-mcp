import { DefaultAzureCredential } from '@azure/identity';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { LogAnalyticsSourceConfig } from '../../config/sources.ts';
import { parseIsoDuration } from '../../core/duration.ts';
import { PeriscopeError, QueryRejectedError, WireGuardError } from '../../core/errors.ts';
import { compileFilter } from '../../core/glob.ts';
import { filterInTurns } from '../../core/turns.ts';
import { type ParquetColumn, scalarColumn, timestampColumn } from '../../results/parquet/columns.ts';
import type {
    ExecutionContext,
    PreparedQuery,
    QueryTarget,
    ResultStream,
    SourceAdapter,
    SourceInfo,
    SourceMember,
    TabularStream,
} from '../adapter.ts';
import { DESCRIBE_TIMEOUT_MS, parseOptions, remaining } from '../common.ts';
import { createSourceHttp, type SourceHttp } from '../http.ts';
import { isWorkspaceResourceId, WorkspaceDiscovery } from './discovery.ts';
import { checkOwnResourceOnly, checkWithinReach, namedWorkspaces } from './guard.ts';
import { CheckUnavailableError } from './parser.ts';

/**
 * Log Analytics (and workspace-based Application Insights) through the query REST API.
 * The API has no write operations; Periscope only ever POSTs to the query endpoint and
 * requests tokens for it only for the query API audience (concept §7.1 A).
 *
 * A source with `DISCOVER=true` stands for every workspace the server's identity may read (`discovery.ts`): each
 * call names the member it is for, and the query goes to that workspace.
 */

const BATCH_ROWS = 5000;
const MAX_SPLIT_DEPTH = 8;

const optionsSchema = z.object({ timespan: z.string().min(1).optional() }).strict();

export type TokenProvider = () => Promise<string>;

interface KqlColumn {
    name: string;
    type: string;
}
interface KqlTable {
    name: string;
    columns: KqlColumn[];
    rows: unknown[][];
}
interface KqlResponse {
    tables?: KqlTable[];
    /** What went wrong often stands in a detail or in an inner error of it, some levels down. */
    error?: unknown;
}

const MAX_ERROR_LEVELS = 6;
const MAX_ERROR_CHARS = 2000;

/** The messages of an error of the query API and of everything inside it, the outermost first, none twice. */
const messagesOf = (error: unknown, level = 0): string[] => {
    if (typeof error !== 'object' || error === null || level >= MAX_ERROR_LEVELS) return [];
    const { message, details, innererror }: Record<string, unknown> = { ...error };
    return [
        ...(typeof message === 'string' && message.trim() ? [message.trim()] : []),
        ...(Array.isArray(details) ? details.flatMap((detail) => messagesOf(detail, level + 1)) : []),
        ...messagesOf(innererror, level + 1),
    ];
};

/** What the query API says went wrong, as one text: the general line first, the reason last. */
export const errorTextOf = (error: unknown): string =>
    [...new Set(messagesOf(error))].join(' ').slice(0, MAX_ERROR_CHARS);

class ResultTooLargeError extends Error {}

/**
 * Words with which the rows of a time window are not the rows the whole span has for that window: operators that
 * aggregate, order, limit or number rows or compare a row with its neighbours, operators and functions that bring in
 * the rows of another query or of a stored function, and those that make rows which no time window narrows.
 */
const NON_SPLITTABLE =
    /\b(?:summarize|count|dcount|top|top-nested|take|limit|sample|sort|order|distinct|reduce|join|lookup|make-series|make-graph|graph-match|graph-shortest-paths|graph-mark-components|graph-to-table|evaluate|invoke|toscalar|serialize|row_number|row_cumsum|row_rank_dense|row_rank_min|row_window_session|prev|next|scan|partition|render|as|fork|facet|getschema|range|print|datatable|externaldata)\b/i;

/** With one of these a text is not read for where its strings end: strings over several lines, line ends of other kinds. */
const NOT_READ_FOR_STRINGS = /```|~~~|[\v\f\u0085\u2028\u2029]/;

const isLineEnd = (char: string | undefined): boolean => char === '\n' || char === '\r';

/**
 * Where the string ends that opens at `open`, or `undefined` if it does not end in its line. A string behind `@`
 * takes a backslash as it is and its own quote twice for one; any other takes the character behind a backslash.
 */
const endOfString = (kql: string, open: number): number | undefined => {
    const quote = kql[open];
    const verbatim = kql[open - 1] === '@';
    for (let at = open + 1; at < kql.length; at++) {
        const char = kql[at];
        if (isLineEnd(char)) return undefined;
        if (char === '\\' && !verbatim) at++;
        else if (char === quote && verbatim && kql[at + 1] === quote) at++;
        else if (char === quote) return at;
    }
    return undefined;
};

/**
 * Whether a pipe stands inside parentheses: a query within the query (`in (U | project Id)`, `toscalar(U | …)`,
 * `union (T | …)`), whose rows are those of the window and not of the whole span.
 *
 * One pass over the text. Parentheses and pipes in strings and comments do not count, so the strings and comments
 * are read as Kusto reads them; a text of which that cannot be said for certain (a string that does not end in its
 * line, a string over several lines) counts as having such a pipe. A closing parenthesis that is taken for one
 * while it stands in a string would hide the pipe behind it, which is the one mistake that must not happen.
 */
const hasPipeInParentheses = (kql: string): boolean => {
    if (NOT_READ_FOR_STRINGS.test(kql)) return true;
    let depth = 0;
    for (let at = 0; at < kql.length; at++) {
        const char = kql[at];
        if (char === '(') depth++;
        else if (char === ')') depth = Math.max(depth - 1, 0);
        else if (char === '|' && depth > 0) return true;
        else if (char === '/' && kql[at + 1] === '/') {
            while (at + 1 < kql.length && !isLineEnd(kql[at + 1])) at++;
        } else if (char === '"' || char === "'") {
            const end = endOfString(kql, at);
            if (end === undefined) return true;
            at = end;
        }
    }
    return false;
};

/**
 * Whether a query whose result is too large may be run again over two halves of its time window, and the rows put
 * together: only if it holds none of the words above and no query in parentheses.
 *
 * The words are looked for in the whole text, strings and comments included: a word that is taken for part of a
 * string while it is none would have a query aggregated per window and joined, which is a wrong result. A word that
 * only stands in a string or a comment costs the split, and never a row. Only the parentheses are counted outside
 * strings and comments, where the other way round would be the mistake.
 *
 * What cannot be told from the text is not told: a stored function that is called by its name like a table, a
 * table named where a list of values could stand (`in (OtherTable)`) and the value of a `let` that is a query
 * are split like any table (`docs/CONCEPT.md`, known limits).
 *
 * It runs on the thread that serves requests, and passes over the text once for the words and once for the
 * parentheses: the words are a fixed list, tried where a word starts.
 */
export const isSplittable = (kql: string): boolean => !NON_SPLITTABLE.test(kql) && !hasPipeInParentheses(kql);

/** Resolves a timespan option (duration or `start/end` interval) to absolute bounds. */
export const resolveTimespan = (timespan: string, now = Date.now()): { start: number; end: number } => {
    if (timespan.includes('/')) {
        const [a, b] = timespan.split('/') as [string, string];
        const start = a.startsWith('P') ? Date.parse(b) - parseIsoDuration(a) : Date.parse(a);
        const end = b.startsWith('P') ? Date.parse(a) + parseIsoDuration(b) : Date.parse(b);
        if (Number.isNaN(start) || Number.isNaN(end) || end <= start) {
            throw new PeriscopeError('invalid_argument', `Invalid timespan interval '${timespan}'`);
        }
        return { start, end };
    }
    return { start: now - parseIsoDuration(timespan), end: now };
};

const toInterval = ({ start, end }: { start: number; end: number }): string =>
    `${new Date(start).toISOString()}/${new Date(end).toISOString()}`;

const datetimeToMicros = (value: string): bigint => {
    const match = /^(.*?)(?:\.(\d+))?Z?$/.exec(value);
    const millis = Date.parse(`${match?.[1] ?? value}Z`);
    const fraction = (match?.[2] ?? '').padEnd(6, '0').slice(0, 6);
    return BigInt(millis) * 1000n + BigInt(fraction);
};

interface MappedKql {
    column: ParquetColumn;
    convert: (value: unknown) => unknown;
}

const passString = (value: unknown): unknown =>
    value === null || value === undefined ? null : typeof value === 'string' ? value : JSON.stringify(value);

export const mapKqlColumn = (column: KqlColumn): MappedKql => {
    const extra = { sourceType: column.type };
    switch (column.type) {
        case 'bool':
        case 'boolean':
            return {
                column: scalarColumn(column.name, 'boolean', extra),
                convert: (v) => (v === null || v === undefined ? null : v === true || v === 1 || v === 'true'),
            };
        case 'int':
            return {
                column: scalarColumn(column.name, 'int32', extra),
                convert: (v) => (v === null ? null : Number(v)),
            };
        case 'long':
            return {
                column: scalarColumn(column.name, 'int64', extra),
                convert: (v) => (v === null || v === undefined ? null : BigInt(v as number | string)),
            };
        case 'real':
            return {
                column: scalarColumn(column.name, 'double', extra),
                convert: (v) => (v === null ? null : Number(v)),
            };
        case 'datetime':
            return {
                column: timestampColumn(column.name, true, extra),
                convert: (v) => (v === null || v === undefined || v === '' ? null : datetimeToMicros(String(v))),
            };
        case 'dynamic':
            return { column: scalarColumn(column.name, 'json', extra), convert: passString };
        case 'decimal':
            return {
                column: scalarColumn(column.name, 'string', { ...extra, note: 'KQL decimal stored as exact text' }),
                convert: passString,
            };
        default:
            return { column: scalarColumn(column.name, 'string', extra), convert: passString };
    }
};

export class LogAnalyticsAdapter implements SourceAdapter {
    readonly config: LogAnalyticsSourceConfig;
    readonly #tokenProvider: TokenProvider | undefined;
    readonly #discoveryTokenProvider: TokenProvider | undefined;
    readonly #http: SourceHttp;
    readonly #discovery: WorkspaceDiscovery | undefined;
    #credential: DefaultAzureCredential | undefined;
    #token: TokenProvider | undefined;
    #log: Logger | undefined;

    constructor(
        config: LogAnalyticsSourceConfig,
        options: { tokenProvider?: TokenProvider; discoveryTokenProvider?: TokenProvider } = {}
    ) {
        this.config = config;
        this.#tokenProvider = options.tokenProvider;
        this.#discoveryTokenProvider = options.discoveryTokenProvider;
        this.#http = createSourceHttp(config.maxQueryDurationMs);
        if (config.discovery) {
            this.#discovery = new WorkspaceDiscovery({
                source: config.name,
                endpoint: config.discovery.endpoint,
                http: this.#http,
                token: () => this.#tokenFor(config.discovery?.endpoint ?? '', this.#discoveryTokenProvider),
            });
        }
    }

    /** A token of the server's identity for one audience; tests hand in their own. */
    async #tokenFor(audience: string, provider: TokenProvider | undefined): Promise<string> {
        if (provider) return provider();
        this.#credential ??= new DefaultAzureCredential();
        return (await this.#credential.getToken(`${audience}/.default`)).token;
    }

    async init(log: Logger): Promise<void> {
        this.#log = log;
        this.#token = () => this.#tokenFor(this.config.endpoint, this.#tokenProvider);
    }

    /** The members of a source that discovers them; any other source has none. */
    get members(): WorkspaceDiscovery | undefined {
        return this.#discovery;
    }

    /** How a query of another Log Analytics source names the workspace of this one. */
    aliases(): string[] {
        const { workspaceId, resourceId } = this.config;
        const resource = resourceId?.toLowerCase().replace(/\/+$/, '');
        return [workspaceId?.toLowerCase(), resource && isWorkspaceResourceId(resource) ? resource : undefined].filter(
            (alias) => alias !== undefined
        );
    }

    /** Where the queries of a call go: the source's own workspace or resource, or the member the call names. */
    async #queryUrl(member: string | undefined, signal: AbortSignal): Promise<string> {
        const c = this.config;
        if (this.#discovery) {
            if (member === undefined) {
                throw new PeriscopeError('invalid_argument', `Source '${c.name}' stands for many workspaces; name one`);
            }
            // the workspace as the discovery lists it now, never as a caller describes it
            const workspace = await this.#discovery.get(member, signal);
            return `${c.endpoint}/v1/workspaces/${encodeURIComponent(workspace.workspaceId)}/query`;
        }
        if (member !== undefined) {
            throw new PeriscopeError('invalid_argument', `Source '${c.name}' is one workspace and has no members`);
        }
        return c.workspaceId
            ? `${c.endpoint}/v1/workspaces/${encodeURIComponent(c.workspaceId)}/query`
            : `${c.endpoint}/v1${c.resourceId}/query`;
    }

    /** The only network call this source makes for a query. */
    async #query(
        kql: string,
        timespan: string,
        signal: AbortSignal,
        timeoutMs: number,
        member: string | undefined
    ): Promise<KqlTable> {
        const url = await this.#queryUrl(member, signal);
        if (!url.startsWith(`${this.config.endpoint}/v1/`) || !url.endsWith('/query')) {
            throw new WireGuardError(this.config.name, `POST ${url}`);
        }
        if (!this.#token) throw new PeriscopeError('internal', `Source '${this.config.name}' is not initialized`);
        const waitSeconds = Math.max(Math.min(Math.floor(timeoutMs / 1000), 600), 1);
        const response = await this.#http.fetch(url, {
            method: 'POST',
            headers: {
                authorization: `Bearer ${await this.#token()}`,
                'content-type': 'application/json',
                prefer: `wait=${waitSeconds}`,
            },
            body: JSON.stringify({ query: kql, timespan }),
            signal,
            // the token and the query go to the configured address and nowhere it points to
            redirect: 'error',
        });
        const body = (await response.json().catch(() => ({}))) as KqlResponse;
        const message = errorTextOf(body.error);
        // a result over the limits of the service comes as a part of the rows with this error beside them
        if (/exceed|too large|limit/i.test(message) && /record|size|result/i.test(message)) {
            throw new ResultTooLargeError(message);
        }
        if (!response.ok || body.error) {
            throw new PeriscopeError('source_error', message || `Log Analytics returned ${response.status}`);
        }
        const table = body.tables?.[0];
        if (!table) throw new PeriscopeError('source_error', 'Log Analytics returned no table');
        return table;
    }

    info(): SourceInfo {
        return {
            name: this.config.name,
            type: 'loganalytics',
            description: this.config.description,
            queryLanguage: 'KQL (Kusto Query Language)',
            dialectHints: [
                `Time range comes from options.timespan (default ${this.config.defaultTimespan}); no need to filter TimeGenerated for it.`,
                ...(this.#discovery
                    ? [
                          'This source stands for many workspaces, its members: each call names the member it is for, and the query runs in that workspace.',
                      ]
                    : []),
                this.config.resourceId
                    ? 'Scoped to one Application Insights resource: classic table names work (requests, dependencies, traces, exceptions).'
                    : 'Workspace tables for Application Insights: AppRequests, AppDependencies, AppTraces, AppExceptions, AppEvents, AppMetrics.',
                'A single query returns at most 500,000 rows and 64 MB. Row-level queries larger than that are split into time windows automatically; aggregate or project fewer columns otherwise.',
                'Control commands (starting with ".") are not available.',
                "A name that is also a KQL keyword (first, last, latest, earliest, time, sql, …) needs brackets wherever it is used: ['latest'].",
                ...(this.config.allowCrossResource
                    ? []
                    : [
                          'Queries stay in this workspace or resource: workspace(), app(), resource(), adx(), arg(), cluster() and database() are rejected, ' +
                              'and so are externaldata, external tables, stored query results, entity groups and every evaluate plugin that does more than compute on its rows. ' +
                              'table() takes one plain name in quotes, not a name that is computed or handed in. ' +
                              'Such text is rejected also where it only stands in a string or a comment.',
                      ]),
            ],
            options: {
                timespan: 'ISO 8601 duration (P7D, PT6H) or interval (2026-01-01T00:00:00Z/2026-01-02T00:00:00Z)',
            },
            params: 'not used',
            readOnlyLayers: [
                'query API only (it has no write operations)',
                'single hard-coded endpoint; tokens for it only for the query API audience',
                ...(this.#discovery
                    ? [
                          'members are listed and looked up with fixed Resource Graph queries; their token goes to that endpoint only',
                      ]
                    : []),
                'control commands rejected',
            ],
            credential: 'read-only verified',
            credentialNote: 'the Log Analytics query API cannot modify data',
        };
    }

    /**
     * What a query names besides its own workspace, after the check that applies to the call: the source's own
     * setting, and the reach of the group the call came through, if it came through one that sets a reach.
     */
    async #namedBy(kql: string, target: QueryTarget | undefined): Promise<string[] | 'unrestricted'> {
        const caller = target?.caller ?? '';
        if (!this.config.allowCrossResource) {
            await checkOwnResourceOnly(kql, caller);
            return [];
        }
        if (target?.uncovered) return checkWithinReach(kql, target.uncovered, caller);
        // Nothing limits the query, so it runs whatever the check says: one the check rejects, and one that could not
        // be checked at all because the parser did not load or too many queries wait for it. What such a query reaches
        // is not known then: it is recorded as unrestricted, so that no group with a reach of its own lets its result
        // be read.
        try {
            return await namedWorkspaces(kql, caller);
        } catch (error) {
            if (error instanceof QueryRejectedError) return 'unrestricted';
            if (!(error instanceof CheckUnavailableError)) throw error;
            this.#log?.warn({ reason: error.code }, 'a query was not checked for the places it names');
            return 'unrestricted';
        }
    }

    async validate(
        query: string,
        _params: unknown,
        options: Record<string, unknown>,
        target?: QueryTarget
    ): Promise<PreparedQuery> {
        const opts = parseOptions(optionsSchema, options);
        const trimmed = query.trim();
        if (!trimmed) throw new PeriscopeError('invalid_argument', 'query must not be empty');
        if (trimmed.startsWith('.')) throw new QueryRejectedError('Control commands are not allowed');
        const member = target?.member?.id;
        if (Boolean(this.#discovery) !== (member !== undefined)) {
            throw new PeriscopeError(
                'invalid_argument',
                this.#discovery
                    ? `Source '${this.config.name}' stands for many workspaces; name one`
                    : `Source '${this.config.name}' is one workspace and has no members`
            );
        }
        const named = await this.#namedBy(trimmed, target);
        const timespan = opts.timespan ?? this.config.defaultTimespan;
        resolveTimespan(timespan);
        return {
            query: trimmed,
            params: null,
            options: { ...opts, timespan },
            ...(member !== undefined ? { member } : {}),
            named,
        };
    }

    async execute(prepared: PreparedQuery, context: ExecutionContext): Promise<ResultStream> {
        const timespan = prepared.options.timespan as string;
        const tables: KqlTable[] = [];
        // read once for the query, not for every window that turns out too large
        let splittable: boolean | undefined;
        const run = async (window: string, depth: number): Promise<void> => {
            try {
                tables.push(
                    await this.#query(
                        prepared.query,
                        window,
                        context.signal,
                        remaining(context.deadline),
                        prepared.member
                    )
                );
            } catch (error) {
                if (!(error instanceof ResultTooLargeError)) throw error;
                splittable ??= isSplittable(prepared.query);
                if (!splittable || depth >= MAX_SPLIT_DEPTH) {
                    throw new PeriscopeError(
                        'too_large',
                        `${error.message.replace(/\.+$/, '')}. The query cannot be split into time windows: it aggregates, sorts or limits, holds a query in parentheses, or its text holds the word of such an operator (summarize, top, join, take, …), be it in a string or a comment. Aggregate further or narrow the timespan`
                    );
                }
                const { start, end } = resolveTimespan(window);
                const middle = start + Math.floor((end - start) / 2);
                context.log.info({ window, depth }, 'splitting log analytics query into two time windows');
                await run(toInterval({ start, end: middle }), depth + 1);
                await run(toInterval({ start: middle, end }), depth + 1);
            }
        };
        await run(toInterval(resolveTimespan(timespan)), 0);
        const first = tables[0] as KqlTable;
        const mapped = first.columns.map(mapKqlColumn);
        for (const table of tables) {
            if (table.columns.map((c) => c.name).join('\u0000') !== first.columns.map((c) => c.name).join('\u0000')) {
                throw new PeriscopeError('source_error', 'Time windows returned different columns; narrow the query');
            }
        }
        const batches = async function* (): AsyncGenerator<unknown[][]> {
            for (const table of tables) {
                for (let i = 0; i < table.rows.length; i += BATCH_ROWS) {
                    yield table.rows
                        .slice(i, i + BATCH_ROWS)
                        .map((row) => row.map((value, c) => (mapped[c] as MappedKql).convert(value)));
                }
            }
        };
        return { format: 'parquet', columns: mapped.map((m) => m.column), batches: batches() } satisfies TabularStream;
    }

    async describe(
        path: string | undefined,
        filter: string | undefined,
        signal: AbortSignal,
        member?: SourceMember
    ): Promise<Record<string, unknown>> {
        const timespan = toInterval(resolveTimespan(this.config.defaultTimespan));
        const matches = compileFilter(filter);
        if (!path) {
            const table = await this.#query(
                'union withsource=_Table * | summarize rows = count() by _Table | order by _Table asc',
                timespan,
                signal,
                DESCRIBE_TIMEOUT_MS,
                member?.id
            );
            return {
                level: 'tables',
                timespan: this.config.defaultTimespan,
                tables: (await filterInTurns(table.rows, (row) => matches(String(row[0])), signal)).map((row) => ({
                    table: row[0],
                    rows: row[1],
                })),
            };
        }
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(path))
            throw new PeriscopeError('invalid_argument', `Invalid table name '${path}'`);
        const schema = await this.#query(`${path} | getschema`, timespan, signal, DESCRIBE_TIMEOUT_MS, member?.id);
        const index = (name: string): number => schema.columns.findIndex((c) => c.name === name);
        const nameAt = index('ColumnName');
        const typeAt = index('ColumnType');
        return {
            level: 'table',
            table: path,
            columns: (await filterInTurns(schema.rows, (row) => matches(String(row[nameAt])), signal)).map((row) => ({
                name: row[nameAt],
                type: row[typeAt],
            })),
        };
    }

    async close(): Promise<void> {
        await this.#http.close();
    }
}
