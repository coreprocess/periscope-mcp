import { z } from 'zod';
import { GROUP_NAME_PATTERN, MAX_DESCRIPTION_CHARS, MAX_GROUPS } from '../../src/configuration/limits.ts';
import type {
    AcceptedConfiguration,
    Configuration,
    ConfigurationOptions,
    GroupEntry,
    SourceGroup,
    SourceOption,
} from '../../src/configuration/types.ts';

/**
 * What the page knows and how a person's choices change it. The page holds a draft of the groups; nothing leaves
 * it until the person saves, and then only through `validate_configuration`.
 */

const entrySchema = z.object({
    source: z.string(),
    members: z.union([z.literal('all'), z.array(z.string())]).optional(),
});
const configurationSchema = z.object({
    version: z.literal(1),
    groups: z.array(z.object({ name: z.string(), description: z.string(), entries: z.array(entrySchema) })),
});
const optionsSchema = z.object({
    sources: z.array(
        z.object({
            name: z.string(),
            type: z.string(),
            description: z.string(),
            discovers: z.boolean(),
            members: z.array(z.object({ id: z.string(), name: z.string(), description: z.string() })).optional(),
            truncated: z.boolean().optional(),
            error: z.string().optional(),
        })
    ),
    stored: z.discriminatedUnion('state', [
        z.object({ state: z.literal('none') }),
        z.object({
            state: z.literal('readable'),
            configuration: configurationSchema,
            missing: z.array(z.object({ group: z.string(), source: z.string(), member: z.string().optional() })),
        }),
        z.object({ state: z.literal('unreadable'), problems: z.array(z.string()) }),
    ]),
}) satisfies z.ZodType<ConfigurationOptions>;
const acceptedSchema = z.object({
    configuration: configurationSchema,
    summary: z.string(),
}) satisfies z.ZodType<AcceptedConfiguration>;

/** The answer of `get_configuration_options`, if it is one. */
export const readOptions = (structuredContent: unknown): ConfigurationOptions | undefined =>
    optionsSchema.safeParse(structuredContent).data;

/** The answer of `validate_configuration` for a configuration it accepted, if it is one. */
export const readAccepted = (structuredContent: unknown): AcceptedConfiguration | undefined =>
    acceptedSchema.safeParse(structuredContent).data;

/** The text of a tool result, which says what is wrong when the result is an error. */
export const textOf = (content: unknown): string => {
    const blocks = z.array(z.object({ type: z.string(), text: z.string().optional() })).safeParse(content).data ?? [];
    return blocks
        .map((block) => block.text ?? '')
        .filter((text) => text !== '')
        .join('\n');
};

export const configurationOf = (groups: SourceGroup[]): Configuration => ({ version: 1, groups });

/** Why a name cannot be the name of a new group, or nothing if it can. */
export const groupNameProblem = (name: string, groups: SourceGroup[]): string | undefined => {
    if (!GROUP_NAME_PATTERN.test(name)) {
        return 'Use 1 to 64 lower-case letters, digits, hyphens and underscores: the name becomes the name of a tool.';
    }
    if (groups.some((group) => group.name === name)) return 'There is a group of this name already.';
    if (groups.length >= MAX_GROUPS) return `A configuration holds at most ${MAX_GROUPS} groups.`;
    return undefined;
};

export const descriptionProblem = (description: string): string | undefined =>
    description.trim().length > MAX_DESCRIPTION_CHARS ? `At most ${MAX_DESCRIPTION_CHARS} characters.` : undefined;

const replaceGroup = (groups: SourceGroup[], name: string, change: (group: SourceGroup) => SourceGroup) =>
    groups.map((group) => (group.name === name ? change(group) : group));

export const addGroup = (groups: SourceGroup[], name: string, description: string): SourceGroup[] => [
    ...groups,
    { name, description: description.trim(), entries: [] },
];

export const removeGroup = (groups: SourceGroup[], name: string): SourceGroup[] =>
    groups.filter((group) => group.name !== name);

export const describeGroup = (groups: SourceGroup[], name: string, description: string): SourceGroup[] =>
    replaceGroup(groups, name, (group) => ({ ...group, description }));

/**
 * Puts a source into a group: a fixed source as it is, a discovering source as a whole (`all`) or with single
 * members, which join the members the group has of it already.
 */
export const addEntry = (groups: SourceGroup[], name: string, entry: GroupEntry): SourceGroup[] =>
    replaceGroup(groups, name, (group) => {
        const present = group.entries.find((existing) => existing.source === entry.source);
        if (!present) return { ...group, entries: [...group.entries, entry] };
        const members =
            Array.isArray(present.members) && Array.isArray(entry.members)
                ? [...new Set([...present.members, ...entry.members])]
                : entry.members;
        return {
            ...group,
            entries: group.entries.map((existing) =>
                existing === present ? { source: entry.source, ...(members ? { members } : {}) } : existing
            ),
        };
    });

/** Takes a source out of a group, or one member of it; an entry without members left goes with its last one. */
export const removeEntry = (groups: SourceGroup[], name: string, source: string, member?: string): SourceGroup[] =>
    replaceGroup(groups, name, (group) => ({
        ...group,
        entries: group.entries.flatMap((entry) => {
            if (entry.source !== source) return [entry];
            if (member === undefined || !Array.isArray(entry.members)) return [];
            const members = entry.members.filter((id) => id !== member);
            return members.length > 0 ? [{ ...entry, members }] : [];
        }),
    }));

/** What a group shows of its entries: one row for each source, and one for each single member. */
export interface EntryRow {
    key: string;
    source: string;
    /** The id of a single member. */
    member?: string;
    /** What the row is called: the source, or the name of the member if it is known. */
    label: string;
    detail: string;
    /** Set when the row names something that can no longer be chosen. */
    missing: boolean;
}

export const rowsOf = (group: SourceGroup, options: ConfigurationOptions): EntryRow[] => {
    const missing = options.stored.state === 'readable' ? options.stored.missing : [];
    const isMissing = (source: string, member?: string): boolean =>
        missing.some((entry) => entry.group === group.name && entry.source === source && entry.member === member);
    return group.entries.flatMap((entry): EntryRow[] => {
        const option = options.sources.find((source) => source.name === entry.source);
        const type = option?.type ?? 'unknown';
        const gone = option === undefined || isMissing(entry.source);
        if (!Array.isArray(entry.members)) {
            const detail = entry.members === 'all' ? `${type}, all members, also those it finds later` : type;
            return [{ key: entry.source, source: entry.source, label: entry.source, detail, missing: gone }];
        }
        return entry.members.map((id) => ({
            key: `${entry.source}/${id}`,
            source: entry.source,
            member: id,
            label: `${entry.source} / ${option?.members?.find((member) => member.id === id)?.name ?? id}`,
            detail: `${type}, one member`,
            missing: gone || isMissing(entry.source, id),
        }));
    });
};

/** What of a source can still be put into a group. */
export interface Addable {
    source: SourceOption;
    /** The members the group does not hold yet; empty for a fixed source. */
    members: NonNullable<SourceOption['members']>;
}

/** The sources a group can still take: fixed ones it does not hold, discovering ones it does not hold as a whole. */
export const addableTo = (group: SourceGroup, options: ConfigurationOptions): Addable[] =>
    options.sources.flatMap((source): Addable[] => {
        const present = group.entries.find((entry) => entry.source === source.name);
        if (!source.discovers) return present ? [] : [{ source, members: [] }];
        if (present?.members === 'all') return [];
        const held = Array.isArray(present?.members) ? present.members : [];
        return [{ source, members: (source.members ?? []).filter((member) => !held.includes(member.id)) }];
    });
