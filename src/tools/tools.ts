import { type AuthInfo, type CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { claimsOf } from '../auth/entra.ts';
import { RESULT_TOOLS, type SourceConfig } from '../config/sources.ts';
import { unlessAborted } from '../core/abort.ts';
import { type ErrorCode, PeriscopeError, toPeriscopeError } from '../core/errors.ts';
import { toJson } from '../core/values.ts';
import { VERSION } from '../core/version.ts';
import type { ExportState } from '../exports/state.ts';
import { readFileWindow } from '../results/file-window.ts';
import { decodeFileReference } from '../results/files.ts';
import { type Caller, MAX_WAIT_MS, type ResultSnapshot } from '../results/service.ts';
import type { FileProvider, FileReference, SourceAdapter } from '../sources/adapter.ts';
import { DESCRIBE_TIMEOUT_MS } from '../sources/common.ts';
import { LOCAL_CALLER, mayUse, type ToolContext } from './context.ts';
import {
    describeExport,
    describeExports,
    exportDescription,
    exportInputSchema,
    exportTargetOf,
    exportTargets,
} from './export.ts';

const SCHEMA_INLINE_COLUMNS = 200;
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }] });

/** An error as a caller sees it; what it hides of a foreign one goes to the log. */
const reported = (context: ToolContext, error: unknown): { code: ErrorCode; message: string } => {
    const e = toPeriscopeError(error);
    if (e.cause !== undefined) context.loggers.log.warn({ err: e }, 'tool failed');
    return { code: e.code, message: e.message };
};

const failure = (context: ToolContext, error: unknown): CallToolResult => ({
    isError: true,
    content: [{ type: 'text', text: toJson({ error: reported(context, error) }) }],
});

/** Clients fill in arguments they do not use with empty values, which count as left out. */
const isGiven = (value: unknown): boolean =>
    value !== undefined &&
    value !== null &&
    value !== '' &&
    (typeof value !== 'object' || Object.keys(value).length > 0);

/** Who a request comes from; the server of that request is built for them. */
export const callerOf = (context: ToolContext, authInfo: AuthInfo | undefined): Caller => {
    if (context.config.auth.mode === 'none') return LOCAL_CALLER;
    const claims = claimsOf(authInfo);
    if (!claims) return { oid: 'anonymous', roles: new Set() };
    return { oid: claims.oid, name: claims.name, roles: new Set(claims.roles) };
};

/**
 * A result, for a caller who may use its source. To anyone else it does not exist: results are shared among those
 * who could have run the query (concept §7.3).
 */
const sourceOfResult = async (context: ToolContext, caller: Caller, resultId: string): Promise<ResultSnapshot> => {
    const snapshot = await context.service.snapshot(resultId);
    const source = context.registry.configs().find((config) => config.name === snapshot.manifest.source);
    if (!source || !mayUse(caller, source)) {
        throw new PeriscopeError('not_found', `Unknown or deleted result '${resultId}'`);
    }
    return snapshot;
};

/** The original files behind the `file` values of rows; one that does not belong to the result is unknown. */
const filesOfResult = async (
    context: ToolContext,
    { manifest }: ResultSnapshot,
    files: string[]
): Promise<{ provider: FileProvider; references: FileReference[] }> => {
    const adapter = await context.registry.get(manifest.source);
    const references = files.map((file) => decodeFileReference(context.signer, manifest.resultId, file));
    const known = references.filter((reference) => reference !== undefined);
    if (!adapter.files || known.length < files.length) {
        const unknown = files.find((_, i) => !adapter.files || !references[i]) ?? '';
        throw new PeriscopeError(
            'not_found',
            `Unknown file for this result: '${unknown.slice(0, 200)}'. Pass the \`file\` value of a row verbatim`
        );
    }
    return { provider: adapter.files, references: known };
};

/** Shapes a snapshot and the exports of the result into the `get_result` response (concept §5.3). */
const describeResult = (context: ToolContext, { manifest, state }: ResultSnapshot, exports: ExportState[]) => {
    const availableRows = manifest.files.reduce((sum, part) => sum + part.rowCount, 0);
    const columns = manifest.schema.columns;
    const active = manifest.status === 'running' || manifest.status === 'queued';
    return {
        resultId: manifest.resultId,
        status: manifest.status,
        source: manifest.source,
        createdAt: manifest.createdAt,
        ...(manifest.completedAt ? { completedAt: manifest.completedAt } : {}),
        expiresAt: manifest.expiresAt,
        rowCount: manifest.rowCount,
        availableRows,
        schema: { columns: columns.slice(0, SCHEMA_INLINE_COLUMNS) },
        ...(columns.length > SCHEMA_INLINE_COLUMNS ? { schemaTruncated: true } : {}),
        window: context.config.read,
        content: {
            format: manifest.format,
            ...(manifest.compression ? { compression: manifest.compression } : {}),
            fileCount: manifest.files.length,
            bytes: manifest.bytes,
            ...(manifest.blobCount !== undefined
                ? { blobCount: manifest.blobCount, blobBytes: manifest.blobBytes }
                : {}),
        },
        ...describeExports(exports),
        ...(active && state ? { progress: { ...state.progress, elapsedMs: state.stats.elapsedMs } } : {}),
        stats: state?.stats ?? null,
        ...(manifest.mayContainDuplicates ? { mayContainDuplicates: true } : {}),
        error: manifest.error ?? null,
    };
};

const audit = (context: ToolContext, caller: Caller, tool: string, details: Record<string, unknown>): void => {
    context.loggers.audit.info({ tool, user: caller.oid, userName: caller.name, ...details }, 'tool');
};

/** How to query a source, as its tool tells it without a path. */
const sourceGuide = (source: SourceConfig, adapter: SourceAdapter) => ({
    ...adapter.info(),
    limits: {
        maxQueryDuration: `${source.maxQueryDurationMs / 1000}s`,
        maxResultBytes: source.maxResultBytes,
    },
});

const describeSource = async (
    context: ToolContext,
    caller: Caller,
    source: SourceConfig,
    path: string | undefined,
    filter: string | undefined
): Promise<CallToolResult> => {
    // no result job bounds this call, so it has a limit of its own, from getting the source ready to its answer
    const limit = new AbortController();
    const timer = setTimeout(() => {
        const seconds = DESCRIBE_TIMEOUT_MS / 1000;
        limit.abort(new PeriscopeError('timeout', `Source '${source.name}' did not answer within ${seconds}s`));
    }, DESCRIBE_TIMEOUT_MS);
    try {
        const adapter = await unlessAborted(context.registry.get(source.name), limit.signal);
        audit(context, caller, 'describe', { source: source.name, path });
        const describing = unlessAborted(adapter.describe(path, filter, limit.signal), limit.signal);
        if (path) return json(await describing);
        // how to query the source does not depend on what it lists: a listing that fails takes only its own part away
        const described = await describing.catch((error: unknown) => ({ error: reported(context, error) }));
        return json({ source: sourceGuide(source, adapter), ...described });
    } catch (error) {
        return failure(context, error);
    } finally {
        clearTimeout(timer);
    }
};

const startQuery = async (
    context: ToolContext,
    caller: Caller,
    source: SourceConfig,
    query: string,
    params: unknown,
    options: Record<string, unknown>
): Promise<CallToolResult> => {
    try {
        const adapter = await context.registry.get(source.name);
        // guards reject with their own errors; anything else (e.g. a connection timeout) is the source's
        const prepared = await adapter.validate(query, params, options).catch((error: unknown) => {
            throw toPeriscopeError(error, 'source_error');
        });
        const resultId = await context.service.start(adapter, prepared, caller);
        audit(context, caller, 'query', { source: source.name, resultId, query });
        return json({
            resultId,
            status: 'queued',
            next:
                'Call get_result (optionally with wait) for status, schema and size; read_result for rows' +
                (canExport(context) ? '; export_result to work on a large result with your own tools.' : '.'),
        });
    } catch (error) {
        audit(context, caller, 'query', { source: source.name, query, rejected: toPeriscopeError(error).message });
        return failure(context, error);
    }
};

const canExport = ({ config }: ToolContext): boolean => {
    const targets = exportTargets(config);
    return targets.link || targets.directory;
};

/** What an agent reads before it uses a source's tool; fixed for a configuration, so that tool lists stay the same. */
const sourceToolDescription = (context: ToolContext, source: SourceConfig): string => {
    const info = context.registry.peek(source.name)?.info();
    return [
        source.description,
        `A ${source.type} source${info ? `, queried in: ${info.queryLanguage}` : ''}.`,
        'Without query, describes the source: without path how to query it (dialect hints, options, bind parameters, limits) and its ' +
            'top level, with path one level below (schemas/tables/columns, databases/containers with sampled schemas, blob prefixes, ' +
            'Log Analytics tables, Resource Graph tables and types, Redis key prefixes).',
        'With query, starts a read-only query and returns a resultId immediately; invalid or non-read-only queries are rejected ' +
            'right away with a reason. Then call get_result / read_result.',
    ]
        .filter((part) => part !== undefined)
        .join(' ');
};

const registerExport = (server: McpServer, context: ToolContext, caller: Caller): void => {
    server.registerTool(
        RESULT_TOOLS.export,
        {
            title: 'Export a result as files',
            description: exportDescription(context.config),
            inputSchema: exportInputSchema(context.config),
            // it reads the source and never changes it, but it does write files elsewhere
            annotations: { ...READ_ONLY, readOnlyHint: false, idempotentHint: false },
        },
        async ({ resultId, link, directory, files }) => {
            try {
                const snapshot = await sourceOfResult(context, caller, resultId);
                const target = exportTargetOf(context.config, { link, directory });
                const exportId = await context.exports.start({
                    manifest: snapshot.manifest,
                    target,
                    ...(files?.length ? { originals: await filesOfResult(context, snapshot, files) } : {}),
                    caller,
                });
                audit(context, caller, RESULT_TOOLS.export, { resultId, exportId });
                const state = await context.exports.get(resultId, exportId, MAX_WAIT_MS);
                const described = { resultId, ...describeExport(state) };
                if (state.error) return { isError: true, content: [{ type: 'text', text: toJson(described) }] };
                if (state.status !== 'running') return json(described);
                return json({
                    ...described,
                    next: 'The export goes on in the background. Call get_result with wait to see when it is done.',
                });
            } catch (error) {
                return failure(context, error);
            }
        }
    );
};

/**
 * The MCP server for one caller: a tool for each source the caller may use, named as the source, and the tools for
 * results. A source the caller may not use is no tool, so it does not exist for them (concept §7.3).
 */
export const createMcpServer = (context: ToolContext, caller: Caller): McpServer => {
    const exportable = canExport(context);
    const server = new McpServer(
        { name: 'periscope-mcp', version: VERSION },
        {
            instructions:
                'Read-only access to data sources. Each source is a tool of its own, named as the source. Call it without arguments to ' +
                'learn how to query the source and to see its top level, with path to drill down, and with query to start a query, ' +
                'which returns a resultId; get_result reports status, schema and size of the result. ' +
                (exportable
                    ? 'Read a small result with read_result, which pages through it in context. Export a large one with export_result ' +
                      'and evaluate the files with your own tools (DuckDB, jq) instead of paging them into context.'
                    : 'read_result pages through it in context; let the query filter and aggregate what would be too large to read.'),
        }
    );

    for (const source of context.registry.configs().filter((config) => mayUse(caller, config))) {
        server.registerTool(
            source.name,
            {
                title: `${source.name} (${source.type})`,
                description: sourceToolDescription(context, source),
                inputSchema: z.object({
                    query: z
                        .string()
                        .optional()
                        .describe(
                            'SQL, Cosmos SQL, KQL, a blob glob or a Redis command, as the source takes it. Leave out to describe the source'
                        ),
                    params: z
                        .unknown()
                        .optional()
                        .describe('Bind parameters of the query (format depends on the source)'),
                    options: z
                        .record(z.string(), z.unknown())
                        .optional()
                        .describe('Options of the query, as the description without path lists them'),
                    path: z
                        .string()
                        .optional()
                        .describe('Level to describe, e.g. "public.orders", "main/claims", "invoices/2026/"'),
                    filter: z.string().optional().describe('Name pattern for describing, * and ? wildcards'),
                }),
                annotations: { ...READ_ONLY, idempotentHint: false },
            },
            async ({ query, params, options, path, filter }) => {
                const [others, message] = query
                    ? [[path, filter], 'Give either query or path and filter, not both']
                    : [[params, options], 'params and options belong to a query; give the query, too'];
                if (others.some(isGiven)) {
                    return failure(context, new PeriscopeError('invalid_argument', message));
                }
                if (!query) return describeSource(context, caller, source, path, filter);
                return startQuery(context, caller, source, query, params, options ?? {});
            }
        );
    }

    server.registerTool(
        RESULT_TOOLS.get,
        {
            title: 'Get result status and metadata',
            description:
                'Status, progress, schema, row counts, window limits and the size of the result (content)' +
                (exportable
                    ? ', and the state of its exports: running with files and bytes so far, succeeded with artifact (id, version, address) ' +
                      'or directory, or failed, cancelled or unconfirmed with the reason; the running or latest one first and in detail. '
                    : '. ') +
                `Use wait (seconds, max ${MAX_WAIT_MS / 1000}) to wait until the query${exportable ? ', or a running export,' : ''} ends.`,
            inputSchema: z.object({
                resultId: z.string(),
                wait: z
                    .number()
                    .min(0)
                    .max(MAX_WAIT_MS / 1000)
                    .optional()
                    .describe('Seconds to wait for a change of status'),
            }),
            annotations: READ_ONLY,
        },
        async ({ resultId, wait }) => {
            try {
                await sourceOfResult(context, caller, resultId);
                const until = Date.now() + (wait ?? 0) * 1000;
                const snapshot = await context.service.snapshot(resultId, until - Date.now());
                // exports start only when the query has ended, so there is never a wait for both
                const exports = await context.exports.list(resultId, Math.max(until - Date.now(), 0));
                audit(context, caller, RESULT_TOOLS.get, { resultId, status: snapshot.manifest.status });
                return json(describeResult(context, snapshot, exports));
            } catch (error) {
                return failure(context, error);
            }
        }
    );

    server.registerTool(
        RESULT_TOOLS.read,
        {
            title: 'Read a window of a result',
            description:
                'Returns one window of a result inline: rows (offset, limit, optional columns), or for results that reference files the content of a ' +
                'referenced text file by line range (file, lineOffset, lineLimit) or an image (file). Long values are truncated' +
                (exportable ? '; export_result writes full values, and referenced files of any type.' : '.'),
            inputSchema: z.object({
                resultId: z.string(),
                offset: z.number().int().min(0).optional(),
                limit: z.number().int().min(1).optional(),
                columns: z.array(z.string()).optional().describe('Columns or JSON paths (documents) to return'),
                file: z
                    .string()
                    .optional()
                    .describe('The `file` value of a row (files/…), verbatim: it is already URL-encoded'),
                lineOffset: z.number().int().min(0).optional(),
                lineLimit: z.number().int().min(1).optional(),
            }),
            annotations: READ_ONLY,
        },
        async ({ resultId, offset, limit, columns, file, lineOffset, lineLimit }) => {
            try {
                const snapshot = await sourceOfResult(context, caller, resultId);
                if (!file) {
                    const window = await context.service.readRows(resultId, offset ?? 0, limit ?? 100, columns);
                    audit(context, caller, RESULT_TOOLS.read, {
                        resultId,
                        offset: window.offset,
                        rows: window.rows.length,
                    });
                    return json(window);
                }
                const { provider, references } = await filesOfResult(context, snapshot, [file]);
                const [reference] = references as [FileReference];
                const window = await readFileWindow({
                    store: context.service.store,
                    resultId,
                    file,
                    reference,
                    provider,
                    lineOffset: lineOffset ?? 0,
                    lineLimit: Math.min(lineLimit ?? 200, 5000),
                    maxBytes: context.config.read.maxBytes,
                });
                audit(context, caller, RESULT_TOOLS.read, { resultId, file: reference.name });
                if (window.kind === 'image') {
                    return {
                        content: [
                            { type: 'image', data: window.data, mimeType: window.mimeType },
                            { type: 'text', text: toJson({ file: window.file, bytes: window.bytes }) },
                        ],
                    };
                }
                return json(window);
            } catch (error) {
                return failure(context, error);
            }
        }
    );

    if (exportable) registerExport(server, context, caller);

    server.registerTool(
        RESULT_TOOLS.cancel,
        {
            title: exportable ? 'Cancel a running query or export' : 'Cancel a running query',
            description:
                'Stops a running query; parts already written stay readable until the result expires.' +
                (exportable ? ' If the query has ended, stops the exports of its result that are still running.' : ''),
            inputSchema: z.object({ resultId: z.string() }),
            annotations: { ...READ_ONLY, idempotentHint: true },
        },
        async ({ resultId }) => {
            try {
                await sourceOfResult(context, caller, resultId);
                const snapshot = await context.service.cancel(resultId);
                const exports = await context.exports.cancel(resultId);
                audit(context, caller, RESULT_TOOLS.cancel, { resultId, status: snapshot.manifest.status });
                return json(describeResult(context, snapshot, exports));
            } catch (error) {
                return failure(context, error);
            }
        }
    );

    return server;
};
