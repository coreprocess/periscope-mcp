import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { SourceConfig } from '../config/sources.ts';
import { unlessAborted } from '../core/abort.ts';
import { PeriscopeError, QueryRejectedError, toPeriscopeError } from '../core/errors.ts';
import { compileFilter } from '../core/glob.ts';
import { filterInTurns } from '../core/turns.ts';
import type { Caller } from '../results/service.ts';
import type {
    MemberDiscovery,
    MemberList,
    PreparedQuery,
    QueryTarget,
    SourceAdapter,
    SourceMember,
} from '../sources/adapter.ts';
import { DESCRIBE_TIMEOUT_MS, MAX_QUERY_CHARS } from '../sources/common.ts';
import type { ToolContext } from './context.ts';
import { exportTargets } from './export.ts';
import { audit, failure, isGiven, json, READ_ONLY, reported } from './respond.ts';

/**
 * Describing and querying one source, for the tool of a source and for the tool of a source group alike.
 */

/** One call to a source: for which member, if the source discovers its members, and through which group. */
export interface SourceCall extends QueryTarget {
    source: SourceConfig;
    /** The source group the call came through, for the audit log. */
    group?: string;
}

/** The arguments every tool passes on to a source. */
export const sourceArguments = {
    query: z
        .string()
        .optional()
        .describe(
            'SQL, Cosmos SQL, KQL, a blob glob or a Redis command, as the source takes it. Leave out to describe the source'
        ),
    params: z.unknown().optional().describe('Bind parameters of the query (format depends on the source)'),
    options: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Options of the query, as the description without path lists them'),
    path: z.string().optional().describe('Level to describe, e.g. "public.orders", "main/claims", "invoices/2026/"'),
    filter: z.string().optional().describe('Name pattern for describing, * and ? wildcards'),
};

export interface SourceArguments {
    query?: string | undefined;
    params?: unknown;
    options?: Record<string, unknown> | undefined;
    path?: string | undefined;
    filter?: string | undefined;
}

export const canExport = ({ config }: ToolContext): boolean => {
    const targets = exportTargets(config);
    return targets.link || targets.directory;
};

/** How to query a source, as its tool tells it without a path. */
const sourceGuide = (source: SourceConfig, adapter: SourceAdapter) => ({
    ...adapter.info(),
    limits: {
        maxQueryDuration: `${source.maxQueryDurationMs / 1000}s`,
        maxResultBytes: source.maxResultBytes,
    },
});

const auditTarget = ({ source, member, group }: SourceCall) => ({
    source: source.name,
    ...(member ? { member: member.id } : {}),
    ...(group ? { group } : {}),
});

/**
 * Runs what describes a source under one time limit: no result job bounds such a call, so it has a limit of its
 * own, from getting the source ready to its answer.
 */
const withinTimeLimit = async (
    context: ToolContext,
    source: SourceConfig,
    describe: (adapter: SourceAdapter, signal: AbortSignal) => Promise<CallToolResult>
): Promise<CallToolResult> => {
    const limit = new AbortController();
    const timer = setTimeout(() => {
        const seconds = DESCRIBE_TIMEOUT_MS / 1000;
        limit.abort(new PeriscopeError('timeout', `Source '${source.name}' did not answer within ${seconds}s`));
    }, DESCRIBE_TIMEOUT_MS);
    try {
        const adapter = await unlessAborted(context.registry.get(source.name), limit.signal);
        return await describe(adapter, limit.signal);
    } catch (error) {
        return failure(context, error);
    } finally {
        clearTimeout(timer);
    }
};

const describeSource = (
    context: ToolContext,
    caller: Caller,
    call: SourceCall,
    path: string | undefined,
    filter: string | undefined
): Promise<CallToolResult> =>
    withinTimeLimit(context, call.source, async (adapter, signal) => {
        audit(context, caller, 'describe', { ...auditTarget(call), path });
        const describing = unlessAborted(adapter.describe(path, filter, signal, call.member), signal);
        if (path) return json(await describing);
        // how to query the source does not depend on what it lists: a listing that fails takes only its own part away
        const described = await describing.catch((error: unknown) => ({ error: reported(context, error) }));
        return json({
            source: sourceGuide(call.source, adapter),
            ...(call.member ? { member: call.member.name } : {}),
            ...described,
        });
    });

const startQuery = async (
    context: ToolContext,
    caller: Caller,
    call: SourceCall,
    query: string,
    params: unknown,
    options: Record<string, unknown>
): Promise<CallToolResult> => {
    try {
        const adapter = await context.registry.get(call.source.name);
        // guards reject with their own errors; anything else (e.g. a connection timeout) is the source's
        const check = (): Promise<PreparedQuery> =>
            adapter
                .validate(query, params, options, {
                    member: call.member,
                    uncovered: call.uncovered,
                    caller: caller.oid,
                })
                .catch((error: unknown) => {
                    throw toPeriscopeError(error, 'source_error');
                });
        const resultId = await context.service.checkAndStart(adapter, caller, check);
        audit(context, caller, 'query', { ...auditTarget(call), resultId, query });
        return json({
            resultId,
            status: 'queued',
            next:
                'Call get_result (optionally with wait) for status, schema and size; read_result for rows' +
                (canExport(context) ? '; export_result to work on a large result with your own tools.' : '.'),
        });
    } catch (error) {
        audit(context, caller, 'query', { ...auditTarget(call), query, rejected: toPeriscopeError(error).message });
        return failure(context, error);
    }
};

/**
 * Refuses a query whose text is longer than any source reads, before a parser, a lexer or a check sees it. The
 * audit log gets its length, not the text.
 */
const refuseTooLong = (context: ToolContext, caller: Caller, call: SourceCall, query: string): CallToolResult => {
    const error = new QueryRejectedError(
        `The query is ${query.length} characters long; a query may have at most ${MAX_QUERY_CHARS} characters`
    );
    audit(context, caller, 'query', { ...auditTarget(call), queryChars: query.length, rejected: error.message });
    return failure(context, error);
};

/** Describes a source or starts a query in it, as the arguments say; they exclude each other in part. */
export const callSource = (
    context: ToolContext,
    caller: Caller,
    call: SourceCall,
    { query, params, options, path, filter }: SourceArguments
): Promise<CallToolResult> | CallToolResult => {
    if (query && query.length > MAX_QUERY_CHARS) return refuseTooLong(context, caller, call, query);
    const [others, message] = query
        ? [[path, filter], 'Give either query or path and filter, not both']
        : [[params, options], 'params and options belong to a query; give the query, too'];
    if (others.some(isGiven)) return failure(context, new PeriscopeError('invalid_argument', message));
    if (!query) return describeSource(context, caller, call, path, filter);
    return startQuery(context, caller, call, query, params, options ?? {});
};

/** The member a caller named: by its name, whatever its case, or by its id. */
export const findMember = ({ members }: MemberList, source: string, wanted: string): SourceMember => {
    const lower = wanted.toLowerCase();
    const matching = members.filter((member) => member.id === lower || member.name.toLowerCase() === lower);
    if (matching.length !== 1) {
        throw new PeriscopeError(
            'not_found',
            `Source '${source}' has no member '${wanted.slice(0, 200)}' here; list its members to see their names`
        );
    }
    return matching[0] as SourceMember;
};

/**
 * The member a caller named of a source that is used as a whole. Where the source stands for more members than it
 * lists, one beyond the list is found by its id.
 */
export const findMemberOfAll = async (
    discovery: MemberDiscovery,
    source: string,
    wanted: string,
    signal: AbortSignal
): Promise<SourceMember> => {
    const list = await discovery.list(signal);
    const beyondList = list.truncated ? await discovery.find([wanted.toLowerCase()], signal) : [];
    return findMember({ members: [...new Set([...list.members, ...beyondList])], truncated: false }, source, wanted);
};

/** What a list that was cut off says about the rest. */
const BEYOND_THE_LIST =
    'The source has more members than this list shows. filter narrows only what is shown; a member beyond it is named by its id';

/**
 * Lists the members a call may name, with how to query them. `list` reads them; like the top level of any source, a
 * list that fails takes only its own part of the answer away.
 */
export const listMembers = (
    context: ToolContext,
    caller: Caller,
    call: SourceCall,
    list: (signal: AbortSignal) => Promise<MemberList>,
    filter: string | undefined,
    next: string
): Promise<CallToolResult> =>
    withinTimeLimit(context, call.source, async (adapter, signal) => {
        audit(context, caller, 'describe', { ...auditTarget(call), level: 'members' });
        const matches = compileFilter(filter);
        const listed = await unlessAborted(list(signal), signal)
            .then(async ({ members, truncated }) => ({
                members: (await filterInTurns(members, (member) => matches(member.name), signal)).map(
                    ({ id, name, description }) => ({ member: name, id, description })
                ),
                ...(truncated ? { truncated: true, more: BEYOND_THE_LIST } : {}),
                next,
            }))
            .catch((error: unknown) => ({ error: reported(context, error) }));
        return json({ source: sourceGuide(call.source, adapter), level: 'members', ...listed });
    });

/** What a call does with a source, for the description of the tool of a source and of a group. */
export const HOW_TO_USE_A_SOURCE =
    'Without query, describes the source: without path how to query it (dialect hints, options, bind parameters, limits) and its ' +
    'top level, with path one level below (schemas/tables/columns, databases/containers with sampled schemas, blob prefixes, ' +
    'Log Analytics tables, Resource Graph tables and types, Redis key prefixes). ' +
    'With query, starts a read-only query and returns a resultId immediately; invalid or non-read-only queries are rejected ' +
    'right away with a reason. Then call get_result / read_result.';

/** What an agent reads before it uses a source's tool; fixed for a configuration, so that tool lists stay the same. */
const sourceToolDescription = (context: ToolContext, source: SourceConfig, discovering: boolean): string => {
    const info = context.registry.peek(source.name)?.info();
    return [
        source.description,
        `A ${source.type} source${info ? `, queried in: ${info.queryLanguage}` : ''}.`,
        ...(discovering
            ? [
                  'It stands for many members, which it finds itself. Without arguments, lists them (filter narrows the list by name); ' +
                      'every other call names the member it is for.',
              ]
            : []),
        HOW_TO_USE_A_SOURCE,
    ]
        .filter((part) => part !== undefined)
        .join(' ');
};

/**
 * The tool of one source, named as the source. A source that discovers its members is one tool, too: the member
 * is an argument, and without it the tool lists the members.
 */
export const registerSourceTool = (
    server: McpServer,
    context: ToolContext,
    caller: Caller,
    source: SourceConfig
): void => {
    const discovery = context.registry.peek(source.name)?.members;
    const annotations = { ...READ_ONLY, idempotentHint: false };
    const title = `${source.name} (${source.type})`;
    const description = sourceToolDescription(context, source, discovery !== undefined);
    if (!discovery) {
        server.registerTool(
            source.name,
            { title, description, inputSchema: z.object(sourceArguments), annotations },
            (args) => callSource(context, caller, { source }, args)
        );
        return;
    }
    const member = z
        .string()
        .optional()
        .describe('The member the call is for: its name or its id, as the call without arguments lists them');
    server.registerTool(
        source.name,
        { title, description, inputSchema: z.object({ member, ...sourceArguments }), annotations },
        async ({ member: wanted, ...args }) => {
            if (!wanted) {
                if ([args.query, args.params, args.options, args.path].some(isGiven)) {
                    const message = 'Name the member the call is for; without arguments this tool lists the members';
                    return failure(context, new PeriscopeError('invalid_argument', message));
                }
                const next = 'Call again with member to describe it, and with member and query to query it';
                return listMembers(context, caller, { source }, (signal) => discovery.list(signal), args.filter, next);
            }
            try {
                const limit = AbortSignal.timeout(DESCRIBE_TIMEOUT_MS);
                const member = await findMemberOfAll(discovery, source.name, wanted, limit);
                return await callSource(context, caller, { source, member }, args);
            } catch (error) {
                return failure(context, error);
            }
        }
    );
};
