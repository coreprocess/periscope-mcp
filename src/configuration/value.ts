import { z } from 'zod';
import { LABEL_PATTERN, RESERVED_TOOL_NAMES } from '../config/sources.ts';
import { MAX_CONFIGURATION_BYTES } from './extension.ts';
import {
    GROUP_NAME_PATTERN,
    MAX_DESCRIPTION_CHARS,
    MAX_ENTRIES_PER_GROUP,
    MAX_EXCEPTIONS_PER_RULE,
    MAX_GROUPS,
    MAX_LABELS_PER_RULE,
    MAX_MEMBER_ID_CHARS,
    MAX_MEMBERS_PER_ENTRY,
    MAX_TYPES_PER_RULE,
} from './limits.ts';
import type { Configuration } from './types.ts';

/**
 * The configuration Periscope takes: groups of sources, each of which becomes one tool
 * (`docs/configuration-extension.md`). It arrives with a request and is not trusted: this file decides what counts
 * as a configuration at all. Whether what it names exists is decided later and never makes it invalid.
 */

/** Line breaks and tabs count as blanks; any other control character has no place in a name or a description. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this looks for
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/;

const description = z
    .string()
    .refine((text) => !CONTROL_CHARACTERS.test(text), 'must not hold control characters')
    .transform((text) => text.replace(/\s+/g, ' ').trim())
    .refine((text) => text.length <= MAX_DESCRIPTION_CHARS, `must be at most ${MAX_DESCRIPTION_CHARS} characters`);

/** What a member id has to look like, for the answer to a configuration that holds another. */
const MEMBER_ID_RULE =
    `a member id is the id its source lists for the member (of a workspace: its Azure resource ID in lower case), ` +
    `1 to ${MAX_MEMBER_ID_CHARS} characters without blanks or control characters`;
const MEMBERS_RULE = `must be "all" for the whole source, or a list of 1 to ${MAX_MEMBERS_PER_ENTRY} member ids`;

const memberId = z
    .string(`must be a string: ${MEMBER_ID_RULE}`)
    .min(1, `must not be empty: ${MEMBER_ID_RULE}`)
    .max(MAX_MEMBER_ID_CHARS, `is longer than ${MAX_MEMBER_ID_CHARS} characters: ${MEMBER_ID_RULE}`)
    .refine(
        (id) => !CONTROL_CHARACTERS.test(id) && !/\s/.test(id),
        `holds a blank or a control character: ${MEMBER_ID_RULE}`
    );

const unique = (values: string[]): string[] => [...new Set(values)];

const memberIds = z
    .array(memberId)
    .min(1, `names no member; ${MEMBERS_RULE}`)
    .max(MAX_MEMBERS_PER_ENTRY, `names more than ${MAX_MEMBERS_PER_ENTRY} members; ${MEMBERS_RULE}`)
    .transform(unique);

/**
 * The members of an entry: `all`, or a list of ids. Read by hand and not as a union, which would only say that
 * neither of the two fits: the answer names the rule that was broken, and the id that broke it.
 */
const members = z.unknown().transform((value, context): 'all' | string[] => {
    if (value === 'all') return value;
    if (!Array.isArray(value)) {
        context.issues.push({ code: 'custom', message: MEMBERS_RULE, input: value });
        return z.NEVER;
    }
    const ids = memberIds.safeParse(value);
    if (ids.success) return ids.data;
    for (const { message, path } of ids.error.issues) {
        context.issues.push({ code: 'custom', message, path, input: value });
    }
    return z.NEVER;
});

const sourceName = z.string().regex(GROUP_NAME_PATTERN, 'must be the name of a source');

const entry = z.strictObject({
    source: sourceName,
    members: members.optional(),
});

/** Whether the server knows a type is decided when a configuration is checked; here it only has to read like one. */
const sourceTypes = z
    .array(z.string().regex(/^[a-z0-9]{1,32}$/, 'must be a type of source'))
    .min(1, 'names no type; leave it out')
    .max(MAX_TYPES_PER_RULE)
    .transform(unique);

/** Labels are free: one that no source carries takes nothing and leaves nothing out. */
const sourceLabels = z
    .array(z.string().regex(LABEL_PATTERN, 'must be a label: [a-z0-9_-]{1,64}'))
    .min(1, 'names no label; leave it out')
    .max(MAX_LABELS_PER_RULE)
    .transform(unique);

const rule = z
    .strictObject({
        types: sourceTypes.optional(),
        labels: sourceLabels.optional(),
        exceptTypes: sourceTypes.optional(),
        exceptLabels: sourceLabels.optional(),
        except: z.array(sourceName).max(MAX_EXCEPTIONS_PER_RULE).transform(unique).default([]),
    })
    .refine(
        ({ types, labels, exceptTypes, exceptLabels }) =>
            (types === undefined && labels === undefined) || (exceptTypes === undefined && exceptLabels === undefined),
        'says both which sources to take (types, labels) and which not to (exceptTypes, exceptLabels); ' +
            'give one of the two, or neither for every source'
    );

const group = z.strictObject({
    name: z
        .string()
        .regex(GROUP_NAME_PATTERN, 'must match [a-z0-9_-]{1,64}')
        .refine((name) => !RESERVED_TOOL_NAMES.includes(name), 'is the name of a tool of Periscope'),
    description: description.default(''),
    entries: z
        .array(entry)
        .max(MAX_ENTRIES_PER_GROUP)
        .superRefine((entries, context) => {
            const seen = new Set<string>();
            for (const [index, { source }] of entries.entries()) {
                if (seen.has(source)) {
                    context.addIssue({
                        code: 'custom',
                        path: [index, 'source'],
                        message: `'${source}' is in this group twice`,
                    });
                }
                seen.add(source);
            }
        }),
    all: rule.optional(),
});

const configuration = z.strictObject({
    version: z.literal(1, 'must be 1'),
    groups: z
        .array(group)
        .max(MAX_GROUPS)
        .superRefine((groups, context) => {
            const seen = new Set<string>();
            for (const [index, { name }] of groups.entries()) {
                if (seen.has(name)) {
                    context.addIssue({
                        code: 'custom',
                        path: [index, 'name'],
                        message: `there are two groups named '${name}'`,
                    });
                }
                seen.add(name);
            }
        }),
});

/** Where in a configuration something is: `groups[1].entries[0].source`. */
export const pathOf = (path: PropertyKey[]): string =>
    path.reduce<string>(
        (text, key) => (typeof key === 'number' ? `${text}[${key}]` : text ? `${text}.${String(key)}` : String(key)),
        ''
    );

export type ParsedConfiguration =
    | { ok: true; configuration: Configuration }
    /** What is wrong and where, one line each. */
    | { ok: false; problems: string[] };

const MAX_PROBLEMS = 20;

/**
 * Reads a value as a configuration: in the normal form (descriptions on one line, no member twice) or with what is
 * wrong and where.
 */
export const parseConfiguration = (value: unknown): ParsedConfiguration => {
    // a value from a request is JSON already; one that cannot be serialised is none
    const serialised = JSON.stringify(value) as string | undefined;
    if (serialised === undefined) return { ok: false, problems: ['The configuration must be a JSON object'] };
    if (Buffer.byteLength(serialised) > MAX_CONFIGURATION_BYTES) {
        return { ok: false, problems: [`The configuration is larger than ${MAX_CONFIGURATION_BYTES} bytes`] };
    }
    const parsed = configuration.safeParse(value);
    if (parsed.success) return { ok: true, configuration: parsed.data };
    const problems = parsed.error.issues.slice(0, MAX_PROBLEMS).map((issue) => {
        const where = pathOf(issue.path);
        return where ? `${where}: ${issue.message}` : issue.message;
    });
    return { ok: false, problems };
};
