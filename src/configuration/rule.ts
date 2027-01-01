import type { GroupEntry, GroupRule, SourceGroup } from './types.ts';

/**
 * The rule of a group, read the same way by the server, which applies it, and by the page, which shows what it
 * takes now. Like `limits.ts`, this file imports nothing but types, so the page's build takes it as it is.
 */

/** What a rule looks at of a source. */
interface RuledSource {
    name: string;
    type: string;
    labels: string[];
}

const carries = (source: RuledSource, labels: string[] | undefined): boolean =>
    labels?.some((label) => source.labels.includes(label)) ?? false;

/** Whether a rule takes a source by its type and its labels. */
const fits = (rule: GroupRule, source: RuledSource): boolean => {
    if (rule.types || rule.labels) return (rule.types?.includes(source.type) ?? false) || carries(source, rule.labels);
    return !rule.exceptTypes?.includes(source.type) && !carries(source, rule.exceptLabels);
};

/**
 * The sources a group takes by its rule, of the ones given: those that fit the rule, that it does not leave out
 * and that the group does not name itself. An entry decides for its source, also where it is left out when the
 * configuration is applied.
 */
export const takenByRule = <Source extends RuledSource>(
    group: Pick<SourceGroup, 'all'> & { entries: Pick<GroupEntry, 'source'>[] },
    sources: Source[]
): Source[] => {
    const rule = group.all;
    if (!rule) return [];
    const named = new Set(group.entries.map((entry) => entry.source));
    return sources.filter(
        (source) => fits(rule, source) && !rule.except.includes(source.name) && !named.has(source.name)
    );
};
