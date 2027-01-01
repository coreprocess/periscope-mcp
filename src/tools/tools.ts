import { type AuthInfo, McpServer, type Server } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { claimsOf } from '../auth/entra.ts';
import { RESULT_TOOLS } from '../config/sources.ts';
import type { RequestedConfiguration } from '../configuration/extension.ts';
import { coversResult, type ResolvedGroup, resolveGroups } from '../configuration/groups.ts';
import { parseConfiguration } from '../configuration/value.ts';
import { PeriscopeError } from '../core/errors.ts';
import { toJson } from '../core/values.ts';
import { VERSION } from '../core/version.ts';
import type { ExportState } from '../exports/state.ts';
import { readFileWindow } from '../results/file-window.ts';
import { decodeFileReference } from '../results/files.ts';
import { type Caller, MAX_WAIT_MS, type ResultSnapshot } from '../results/service.ts';
import type { FileProvider, FileReference } from '../sources/adapter.ts';
import { DESCRIBE_TIMEOUT_MS } from '../sources/common.ts';
import { configurationCapabilities, createRefusingServer, registerConfigurationTools } from './configuration.ts';
import { LOCAL_CALLER, mayUse, type ToolContext } from './context.ts';
import { describeExport, describeExports, exportDescription, exportInputSchema, exportTargetOf } from './export.ts';
import { registerGroupTool } from './groups.ts';
import { audit, failure, json, READ_ONLY } from './respond.ts';
import { canExport, registerSourceTool } from './sources.ts';

const SCHEMA_INLINE_COLUMNS = 200;

/**
 * How many columns a call of `read_result` names at most, and how long one of them is: every row of the window is
 * projected to each of them on the thread that serves requests, and a path into a document is read anew for every
 * row. No source has identifiers that long, and a window that names so many columns does not fit its bytes.
 */
export const MAX_READ_COLUMNS = 500;
export const MAX_READ_COLUMN_CHARS = 256;

/** Who a request comes from; the server of that request is built for them. */
export const callerOf = (context: ToolContext, authInfo: AuthInfo | undefined): Caller => {
    if (context.config.auth.mode === 'none') return LOCAL_CALLER;
    const claims = claimsOf(authInfo);
    if (!claims) return { oid: 'anonymous', roles: new Set() };
    return { oid: claims.oid, name: claims.name, roles: new Set(claims.roles) };
};

/**
 * A result, for a caller who may use its source. To anyone else it does not exist: results are shared among those
 * who could have run the query (concept §7.3). With a configuration, the result has to be one that a group of the
 * request covers as well; `groups` is undefined for a request without a configuration.
 */
const resultFor = async (
    context: ToolContext,
    caller: Caller,
    groups: ResolvedGroup[] | undefined,
    resultId: string
): Promise<ResultSnapshot> => {
    const snapshot = await context.service.snapshot(resultId);
    const source = context.registry.configs().find((config) => config.name === snapshot.manifest.source);
    const unknown = new PeriscopeError('not_found', `Unknown or deleted result '${resultId}'`);
    if (!source || !mayUse(caller, source)) throw unknown;
    if (!groups) return snapshot;
    const limit = AbortSignal.timeout(DESCRIBE_TIMEOUT_MS);
    if (!(await coversResult(context.registry, groups, snapshot.manifest, limit))) throw unknown;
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
        ...(manifest.limitReached ? { limitReached: true } : {}),
        error: manifest.error ?? null,
    };
};

const registerExport = (
    server: McpServer,
    context: ToolContext,
    caller: Caller,
    groups: ResolvedGroup[] | undefined
): void => {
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
                const snapshot = await resultFor(context, caller, groups, resultId);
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

/** The tools for results. With a configuration they answer only for results a group of the request covers. */
const registerResultTools = (
    server: McpServer,
    context: ToolContext,
    caller: Caller,
    groups: ResolvedGroup[] | undefined
): void => {
    const exportable = canExport(context);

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
                await resultFor(context, caller, groups, resultId);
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
                columns: z
                    .array(z.string().max(MAX_READ_COLUMN_CHARS))
                    .max(MAX_READ_COLUMNS)
                    .optional()
                    .describe(
                        `Columns or JSON paths (documents) to return: at most ${MAX_READ_COLUMNS}, of at most ${MAX_READ_COLUMN_CHARS} characters each`
                    ),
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
                const snapshot = await resultFor(context, caller, groups, resultId);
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

    if (exportable) registerExport(server, context, caller, groups);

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
                await resultFor(context, caller, groups, resultId);
                const snapshot = await context.service.cancel(resultId);
                const exports = await context.exports.cancel(resultId);
                audit(context, caller, RESULT_TOOLS.cancel, { resultId, status: snapshot.manifest.status });
                return json(describeResult(context, snapshot, exports));
            } catch (error) {
                return failure(context, error);
            }
        }
    );
};

const SERVER_INFO = { name: 'periscope-mcp', version: VERSION };

const instructions = (context: ToolContext, grouped: boolean): string =>
    'Read-only access to data sources. ' +
    (grouped
        ? 'Each tool is a group of sources. Call it without arguments to list its sources, with source to learn how to query ' +
          'that source and to see its top level, with source and path to drill down, and with source and query to start a query, '
        : 'Each source is a tool of its own, named as the source. Call it without arguments to ' +
          'learn how to query the source and to see its top level, with path to drill down, and with query to start a query, ') +
    'which returns a resultId; get_result reports status, schema and size of the result. ' +
    (canExport(context)
        ? 'Read a small result with read_result, which pages through it in context. Export a large one with export_result ' +
          'and evaluate the files with your own tools (DuckDB, jq) instead of paging them into context.'
        : 'read_result pages through it in context; let the query filter and aggregate what would be too large to read.');

/**
 * The MCP server for one caller and one request. What it offers depends on the configuration the request carries
 * and on nothing a client declared or sent before (`docs/configuration-extension.md`):
 *
 * - without one, a tool for each source the caller may use, named as the source, and the tools for results; or
 *   nothing at all, if the server requires a configuration;
 * - with one, a tool for each of its source groups, and the tools for results;
 * - for a host that is configuring, the two tools of the extension and the page;
 * - with one that cannot be read, nothing.
 *
 * A source the caller may not use is no tool and in no group, so it does not exist for them (concept §7.3).
 */
export const createMcpServer = (
    context: ToolContext,
    caller: Caller,
    requested: RequestedConfiguration
): McpServer | Server => {
    const capabilities = configurationCapabilities(context);
    const usable = context.registry.configs().filter((config) => mayUse(caller, config));

    if (requested.kind === 'invalid' || requested.kind === 'batch') {
        const reason = requested.kind === 'invalid' ? requested.reason : 'A batch must not carry a configuration';
        return createRefusingServer(SERVER_INFO, capabilities, 'invalid', reason);
    }
    if (requested.kind === 'configuring') {
        const server = new McpServer(SERVER_INFO, { capabilities });
        registerConfigurationTools(server, context, caller, usable);
        return server;
    }
    if (requested.kind === 'none') {
        if (context.config.configuration === 'required') {
            const reason = 'This server offers its sources only to a request that carries a configuration';
            return createRefusingServer(SERVER_INFO, capabilities, 'required', reason);
        }
        const server = new McpServer(SERVER_INFO, { capabilities, instructions: instructions(context, false) });
        for (const source of usable) registerSourceTool(server, context, caller, source);
        registerResultTools(server, context, caller, undefined);
        return server;
    }

    const parsed = parseConfiguration(requested.value);
    if (!parsed.ok) {
        const reason = `The configuration cannot be read: ${parsed.problems.join('; ')}`;
        return createRefusingServer(SERVER_INFO, capabilities, 'invalid', reason);
    }
    const groups = resolveGroups(parsed.configuration, context.registry, usable);
    const server = new McpServer(SERVER_INFO, { capabilities, instructions: instructions(context, true) });
    for (const group of groups) registerGroupTool(server, context, caller, group);
    registerResultTools(server, context, caller, groups);
    return server;
};
