import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { membersOf, type ResolvedEntry, type ResolvedGroup, uncoveredBy } from '../configuration/groups.ts';
import { PeriscopeError } from '../core/errors.ts';
import { compileFilter } from '../core/glob.ts';
import { filterInTurns } from '../core/turns.ts';
import type { Caller } from '../results/service.ts';
import { DESCRIBE_TIMEOUT_MS } from '../sources/common.ts';
import type { ToolContext } from './context.ts';
import { audit, failure, isGiven, json, READ_ONLY } from './respond.ts';
import {
    callSource,
    findMember,
    findMemberOfAll,
    HOW_TO_USE_A_SOURCE,
    listMembers,
    type SourceArguments,
    sourceArguments,
} from './sources.ts';

/**
 * The tool of a source group: with a configuration, each group is one tool and no source is a tool of its own
 * (`docs/configuration-extension.md`).
 */

const membersWording = (entry: ResolvedEntry): string =>
    entry.members === undefined ? '' : entry.members === 'all' ? ', all its members' : ', chosen members';

/**
 * What an agent reads before it uses the tool. It comes from the configuration and the server's own settings
 * alone: no names or numbers of members, which change by themselves.
 */
const groupToolDescription = (group: ResolvedGroup): string => {
    const sources = group.entries.map((entry) => `${entry.source.name} (${entry.source.type}${membersWording(entry)})`);
    return [
        group.description,
        sources.length > 0 ? `A group of sources: ${sources.join(', ')}.` : 'A group that holds no source.',
        'Without arguments, lists the sources of the group with how each is queried. With source, the other arguments are for ' +
            'that source; a source that stands for many members lists them, and one of them is named as "<source>/<member>".',
        HOW_TO_USE_A_SOURCE,
    ]
        .filter((part) => part !== '')
        .join(' ');
};

const listSources = async (
    context: ToolContext,
    caller: Caller,
    group: ResolvedGroup,
    filter: string | undefined
): Promise<CallToolResult> => {
    audit(context, caller, 'describe', { group: group.name });
    const matches = compileFilter(filter);
    const listed = await filterInTurns(group.entries, ({ source }) => matches(source.name));
    return json({
        group: group.name,
        level: 'sources',
        sources: listed.map((entry) => {
            const { name, type, description } = entry.source;
            const info = context.registry.peek(name)?.info();
            return {
                source: name,
                type,
                ...(description ? { description } : {}),
                ...(info ? { queryLanguage: info.queryLanguage } : {}),
                ...(entry.members === undefined
                    ? { next: `Call with source "${name}" to learn how to query it and to see its top level` }
                    : {
                          members: entry.members === 'all' ? 'all' : 'chosen',
                          next: `Call with source "${name}" to list its members, then with source "${name}/<member>"`,
                      }),
            };
        }),
    });
};

const callGroup = async (
    context: ToolContext,
    caller: Caller,
    group: ResolvedGroup,
    selected: string | undefined,
    args: SourceArguments
): Promise<CallToolResult> => {
    if (!selected) {
        if ([args.query, args.params, args.options, args.path].some(isGiven)) {
            const message =
                'Name the source the call is for; without arguments this tool lists the sources of the group';
            throw new PeriscopeError('invalid_argument', message);
        }
        return listSources(context, caller, group, args.filter);
    }
    const separator = selected.indexOf('/');
    const sourceName = separator === -1 ? selected : selected.slice(0, separator);
    const memberName = separator === -1 ? '' : selected.slice(separator + 1);
    const entry = group.entries.find(({ source }) => source.name === sourceName);
    if (!entry) {
        throw new PeriscopeError(
            'not_found',
            `Group '${group.name}' has no source '${sourceName.slice(0, 100)}'; call without arguments to list its sources`
        );
    }
    const { source } = entry;
    const limit = AbortSignal.timeout(DESCRIBE_TIMEOUT_MS);
    // asked by the check of a query, after the query was read: its time starts then, not while the query waits
    const uncovered = (names: string[]): Promise<string | undefined> =>
        uncoveredBy(context.registry, group, source.type, AbortSignal.timeout(DESCRIBE_TIMEOUT_MS))(names);
    if (entry.members === undefined) {
        if (memberName) {
            throw new PeriscopeError('invalid_argument', `'${source.name}' is one source and has no members`);
        }
        return callSource(context, caller, { source, group: group.name, uncovered }, args);
    }
    if (!memberName) {
        if ([args.query, args.params, args.options, args.path].some(isGiven)) {
            const message = `'${source.name}' stands for many members; name one as "${source.name}/<member>"`;
            throw new PeriscopeError('invalid_argument', message);
        }
        const next = `Call again with source "${source.name}/<member>" to describe a member, and with query to query it`;
        const list = (signal: AbortSignal) => membersOf(context.registry, entry, signal);
        return listMembers(context, caller, { source, group: group.name }, list, args.filter, next);
    }
    if (entry.members === 'all') {
        // a source held as a whole is used as without a configuration: its own settings decide what a query may name
        const discovery = (await context.registry.get(source.name)).members;
        if (!discovery) throw new PeriscopeError('internal', `Source '${source.name}' no longer finds its members`);
        const member = await findMemberOfAll(discovery, source.name, memberName, limit);
        return callSource(context, caller, { source, member, group: group.name }, args);
    }
    const member = findMember(await membersOf(context.registry, entry, limit), source.name, memberName);
    return callSource(context, caller, { source, member, group: group.name, uncovered }, args);
};

export const registerGroupTool = (
    server: McpServer,
    context: ToolContext,
    caller: Caller,
    group: ResolvedGroup
): void => {
    const source = z
        .string()
        .optional()
        .describe(
            'A source of the group, or a member of one as "<source>/<member>". Leave out to list the sources of the group'
        );
    server.registerTool(
        group.name,
        {
            title: `${group.name} (source group)`,
            description: groupToolDescription(group),
            inputSchema: z.object({ source, ...sourceArguments }),
            annotations: { ...READ_ONLY, idempotentHint: false },
        },
        ({ source: selected, ...args }) =>
            callGroup(context, caller, group, selected, args).catch((error: unknown) => failure(context, error))
    );
};
