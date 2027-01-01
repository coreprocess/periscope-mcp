import type { SourceConfig, SourceType } from '../config/sources.ts';
import type { Manifest } from '../results/types.ts';
import type { MemberList } from '../sources/adapter.ts';
import type { SourceRegistry } from '../sources/registry.ts';
import { takenByRule } from './rule.ts';
import type { Configuration, GroupEntry } from './types.ts';

/**
 * A configuration applied to what a caller may use (`docs/configuration-extension.md`). A configuration selects
 * among the sources a caller could use anyway and never adds to them: an entry that names a source the caller may
 * not use, or one that is gone, is left out.
 */

/** An entry whose source exists, may be used by the caller and is of the kind the entry takes it for. */
export interface ResolvedEntry {
    source: SourceConfig;
    /** As in {@link GroupEntry}: set for a source that discovers its members, and only for one. */
    members: GroupEntry['members'];
}

export interface ResolvedGroup {
    name: string;
    description: string;
    entries: ResolvedEntry[];
}

/** Whether a source stands for many, which it finds itself. */
export const discovers = (registry: SourceRegistry, source: string): boolean =>
    registry.peek(source)?.members !== undefined;

/**
 * The groups of a configuration with the entries a caller can use: the ones a group names, then the ones it takes
 * by its rule, each discovering source of those as a whole. It asks no source anything, so the same configuration
 * gives the same groups for as long as the server's own settings stay.
 */
export const resolveGroups = (
    configuration: Configuration,
    registry: SourceRegistry,
    usable: SourceConfig[]
): ResolvedGroup[] =>
    configuration.groups.map((group) => ({
        name: group.name,
        description: group.description,
        entries: [
            ...group.entries.flatMap(({ source: sourceName, members }): ResolvedEntry[] => {
                const source = usable.find((config) => config.name === sourceName);
                if (!source || discovers(registry, sourceName) !== (members !== undefined)) return [];
                return [{ source, members }];
            }),
            ...takenByRule(group, usable).map(
                (source): ResolvedEntry => ({ source, members: discovers(registry, source.name) ? 'all' : undefined })
            ),
        ],
    }));

/**
 * The members of a discovering source that an entry covers, as they are now. Members an entry names are looked up
 * by their ids, so that one is found also where its source stands for more members than it lists.
 */
export const membersOf = async (
    registry: SourceRegistry,
    entry: ResolvedEntry,
    signal: AbortSignal
): Promise<MemberList> => {
    const discovery = (await registry.get(entry.source.name)).members;
    if (!discovery || entry.members === undefined) return { members: [], truncated: false };
    if (entry.members === 'all') return discovery.list(signal);
    return { members: await discovery.find(entry.members, signal), truncated: false };
};

/**
 * Tells which of the names a query uses is outside of what a group covers of one type of source: its fixed
 * sources, the members it names, and every member of a source it holds as a whole. Answers with the first name
 * outside, or with nothing when the group covers them all.
 *
 * What needs no asking comes first: the names of the fixed sources. Only for a name that is still open are the
 * discovering sources asked, the ones with named members before the ones held as a whole. A source that cannot be
 * asked does not stand in the way of what the others cover; its error is thrown when a name stays open that it
 * might have covered, because nothing is covered by a guess.
 */
export const uncoveredBy =
    (registry: SourceRegistry, group: ResolvedGroup, type: SourceType, signal: AbortSignal) =>
    async (names: string[]): Promise<string | undefined> => {
        const entries = group.entries.filter(({ source }) => source.type === type);
        const open = new Set(names);
        for (const entry of entries.filter(({ members }) => members === undefined)) {
            for (const alias of registry.peek(entry.source.name)?.aliases?.() ?? []) open.delete(alias);
        }
        const discovering = [
            ...entries.filter(({ members }) => Array.isArray(members)),
            ...entries.filter(({ members }) => members === 'all'),
        ];
        let failure: { error: unknown } | undefined;
        for (const entry of discovering) {
            if (open.size === 0) break;
            try {
                for (const member of (await membersOf(registry, entry, signal)).members) {
                    open.delete(member.id);
                    for (const alias of member.aliases) open.delete(alias);
                }
            } catch (error) {
                failure ??= { error };
            }
        }
        if (open.size > 0 && failure) throw failure.error;
        return names.find((name) => open.has(name));
    };

/** Whether a group covers a result: its query could have run through the group as it is now. */
const groupCovers = async (
    registry: SourceRegistry,
    group: ResolvedGroup,
    manifest: Manifest,
    signal: AbortSignal
): Promise<boolean> => {
    const { scope } = manifest;
    const entry = group.entries.find(({ source }) => source.name === manifest.source);
    if (!entry || !scope) return false;
    if (entry.members === undefined) {
        if (scope.member !== undefined) return false;
    } else if (scope.member === undefined || (entry.members !== 'all' && !entry.members.includes(scope.member))) {
        return false;
    }
    // through a source held as a whole, the source's own settings decided what the query might name
    if (entry.members === 'all') return true;
    if (scope.named === 'unrestricted') return false;
    if (scope.named.length === 0) return true;
    return (await uncoveredBy(registry, group, entry.source.type, signal)(scope.named)) === undefined;
};

/**
 * Whether the groups of a request cover a result (concept §7.3). A result that does not say where its query ran
 * and what it named is covered by none. A group that cannot tell, because a source of it cannot be asked, does not
 * hide what another group covers; its error is thrown when no group covers the result.
 */
export const coversResult = async (
    registry: SourceRegistry,
    groups: ResolvedGroup[],
    manifest: Manifest,
    signal: AbortSignal
): Promise<boolean> => {
    let failure: { error: unknown } | undefined;
    for (const group of groups) {
        try {
            if (await groupCovers(registry, group, manifest, signal)) return true;
        } catch (error) {
            failure ??= { error };
        }
    }
    if (failure) throw failure.error;
    return false;
};
