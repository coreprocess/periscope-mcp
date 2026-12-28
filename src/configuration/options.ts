import type { SourceConfig } from '../config/sources.ts';
import { summaryOf } from '../core/errors.ts';
import type { SourceRegistry } from '../sources/registry.ts';
import { MAX_SUMMARY_CHARS } from './extension.ts';
import { discovers } from './groups.ts';
import type { Configuration, ConfigurationOptions, MissingEntry, SourceOption } from './types.ts';
import { parseConfiguration } from './value.ts';

/**
 * What the two tools of the extension answer: what can be chosen, and whether a configuration is one. Both read
 * the server's settings and the members its sources find now; neither stores anything.
 */

/** The ids of single members that a configuration names, by the name of their source. */
type NamedMembers = Map<string, string[]>;

/** Of the members a configuration names, the ids that were found, by source; a source that could not be asked is not in it. */
type FoundMembers = Map<string, Set<string>>;

const namedMembersOf = (configuration: Configuration): NamedMembers => {
    const named: NamedMembers = new Map();
    for (const entry of configuration.groups.flatMap((group) => group.entries)) {
        if (Array.isArray(entry.members))
            named.set(entry.source, [...(named.get(entry.source) ?? []), ...entry.members]);
    }
    return named;
};

/**
 * The sources that can be chosen. A discovering source comes with the members it lists, and with the members the
 * configuration names that it holds beyond its list: those are asked for by their ids, so that it is known for each
 * named member whether it is there.
 */
const sourceOptions = async (
    registry: SourceRegistry,
    usable: SourceConfig[],
    named: NamedMembers,
    signal: AbortSignal
): Promise<{ sources: SourceOption[]; found: FoundMembers }> => {
    const found: FoundMembers = new Map();
    const sources = await Promise.all(
        usable.map(async (source): Promise<SourceOption> => {
            const option = {
                name: source.name,
                type: source.type,
                description: source.description ?? '',
                discovers: discovers(registry, source.name),
            };
            const discovery = registry.peek(source.name)?.members;
            if (!discovery) return option;
            try {
                const { members: listed, truncated } = await discovery.list(signal);
                const there = await discovery.find(named.get(source.name) ?? [], signal);
                found.set(source.name, new Set(there.map((member) => member.id)));
                const beyondList = there.filter((member) => !listed.some(({ id }) => id === member.id));
                return {
                    ...option,
                    members: [...listed, ...beyondList].map(({ id, name, description }) => ({ id, name, description })),
                    truncated,
                };
            } catch (error) {
                return { ...option, members: [], error: summaryOf(error) };
            }
        })
    );
    return { sources, found };
};

/** What a configuration names that cannot be chosen now. Where a source could not be asked, no member of it is missed. */
const missingIn = (configuration: Configuration, sources: SourceOption[], found: FoundMembers): MissingEntry[] =>
    configuration.groups.flatMap((group) =>
        group.entries.flatMap((entry): MissingEntry[] => {
            const source = sources.find((option) => option.name === entry.source);
            if (!source || source.discovers !== (entry.members !== undefined)) {
                return [{ group: group.name, source: entry.source }];
            }
            const members = found.get(entry.source);
            if (!members || !Array.isArray(entry.members)) return [];
            return entry.members
                .filter((member) => !members.has(member))
                .map((member) => ({ group: group.name, source: entry.source, member }));
        })
    );

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * How large the answer of `get_configuration_options` is at most, serialised. A host takes a result of up to 5 MB;
 * the rest is room for what wraps the answer.
 */
export const MAX_OPTIONS_BYTES = 4_000_000;

const sizeOf = (options: ConfigurationOptions): number => Buffer.byteLength(JSON.stringify(options));

/**
 * Options that stay within a size: where they are larger, every list of members is cut to the same length, the
 * longest with which they fit, and says that it was cut. The members the stored configuration names stay, so that
 * the page can show them by their names. A source can always be chosen as a whole.
 */
export const fitted = (options: ConfigurationOptions, maxBytes = MAX_OPTIONS_BYTES): ConfigurationOptions => {
    if (sizeOf(options) <= maxBytes) return options;
    const stored = options.stored.state === 'readable' ? options.stored.configuration : undefined;
    const named = stored ? namedMembersOf(stored) : new Map<string, string[]>();
    const cutTo = (length: number): ConfigurationOptions => ({
        ...options,
        sources: options.sources.map((source) => {
            const keep = new Set(named.get(source.name));
            const others = (source.members ?? []).filter((member) => !keep.has(member.id));
            if (others.length <= length) return source;
            const kept = new Set(others.slice(0, length));
            return {
                ...source,
                members: source.members?.filter((member) => keep.has(member.id) || kept.has(member)),
                truncated: true,
            };
        }),
    });
    // the longest length that fits, found by halving
    let [fits, tooLong] = [0, Math.max(...options.sources.map((source) => source.members?.length ?? 0))];
    while (tooLong - fits > 1) {
        const middle = Math.floor((fits + tooLong) / 2);
        if (sizeOf(cutTo(middle)) <= maxBytes) fits = middle;
        else tooLong = middle;
    }
    return cutTo(fits);
};

/** One line that says what the options hold, for whoever reads the answer as text. */
export const optionsSummary = ({ sources, stored }: ConfigurationOptions): string => {
    const discovering = sources.filter((source) => source.discovers);
    const members = discovering.reduce((sum, source) => sum + (source.members?.length ?? 0), 0);
    const cutOff = discovering.filter((source) => source.truncated).length;
    const unlisted = discovering.filter((source) => source.error !== undefined).length;
    const standing =
        stored.state === 'none'
            ? 'no configuration is stored'
            : stored.state === 'unreadable'
              ? 'the stored configuration cannot be read'
              : `the stored configuration has ${counted(stored.configuration.groups.length, 'group')}` +
                (stored.missing.length > 0 ? `, ${stored.missing.length} of its entries cannot be chosen now` : '');
    return (
        `${counted(sources.length, 'source')} can be chosen` +
        (discovering.length > 0
            ? `, ${discovering.length} of them with members (${counted(members, 'member')} listed` +
              (cutOff > 0 ? `, ${counted(cutOff, 'list')} cut off` : '') +
              (unlisted > 0 ? `, ${counted(unlisted, 'list')} not available` : '') +
              ')'
            : '') +
        `; ${standing}. The data is in the structured content.`
    );
};

/** What can be chosen, and how the stored configuration stands to it. Answers also for a value it cannot read. */
export const describeOptions = async (
    registry: SourceRegistry,
    usable: SourceConfig[],
    stored: unknown,
    signal: AbortSignal
): Promise<ConfigurationOptions> => {
    const absent = stored === null || stored === undefined;
    const parsed = absent ? undefined : parseConfiguration(stored);
    const named = parsed?.ok ? namedMembersOf(parsed.configuration) : new Map();
    const { sources, found } = await sourceOptions(registry, usable, named, signal);
    if (!parsed) return { sources, stored: { state: 'none' } };
    if (!parsed.ok) return { sources, stored: { state: 'unreadable', problems: parsed.problems } };
    return {
        sources,
        stored: {
            state: 'readable',
            configuration: parsed.configuration,
            missing: missingIn(parsed.configuration, sources, found),
        },
    };
};

export type ValidatedConfiguration =
    | { ok: true; configuration: Configuration; summary: string }
    | { ok: false; problems: string[] };

/**
 * Checks a configuration and returns it in the normal form with one line that says what it holds. What is wrong
 * in itself is a problem: the form, names, sizes, and an entry that takes a source for the other kind. What it
 * names and cannot be found is none: it is left out when the configuration is applied, and counted here.
 */
export const validateConfiguration = async (
    registry: SourceRegistry,
    usable: SourceConfig[],
    value: unknown,
    signal: AbortSignal
): Promise<ValidatedConfiguration> => {
    const parsed = parseConfiguration(value);
    if (!parsed.ok) return parsed;
    const { configuration } = parsed;
    const problems: string[] = [];
    for (const [groupIndex, group] of configuration.groups.entries()) {
        for (const [entryIndex, entry] of group.entries.entries()) {
            if (!usable.some((source) => source.name === entry.source)) continue;
            const where = `groups[${groupIndex}].entries[${entryIndex}]`;
            if (discovers(registry, entry.source) && entry.members === undefined) {
                problems.push(
                    `${where}: '${entry.source}' discovers its members; say "members": "all" or name single members`
                );
            }
            if (!discovers(registry, entry.source) && entry.members !== undefined) {
                problems.push(`${where}.members: '${entry.source}' is one source and has no members`);
            }
        }
    }
    if (problems.length > 0) return { ok: false, problems };
    const chosen = configuration.groups.flatMap((group) => group.entries);
    const sources = chosen.reduce((sum, entry) => sum + (Array.isArray(entry.members) ? entry.members.length : 1), 0);
    const options = await sourceOptions(registry, usable, namedMembersOf(configuration), signal);
    const missing = missingIn(configuration, options.sources, options.found).length;
    // a person who picks single members has to know that the page did not show them all
    const cutOff = options.sources
        .filter((source) => source.truncated && chosen.some((entry) => entry.source === source.name))
        .map((source) => `'${source.name}'`);
    const summary =
        `${counted(configuration.groups.length, 'group')}, ${counted(sources, 'source')}` +
        (missing > 0 ? `, ${missing} of them not found` : '') +
        (cutOff.length > 0 ? `; ${cutOff.join(', ')} has more members than its list shows` : '');
    return { ok: true, configuration, summary: summary.slice(0, MAX_SUMMARY_CHARS) };
};
