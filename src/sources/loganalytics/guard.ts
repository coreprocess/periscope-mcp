import { QueryRejectedError } from '../../core/errors.ts';
import { readInWorker } from './parser.ts';

/**
 * The checks of a Log Analytics query that must stay within its own workspace or resource
 * (`ALLOW_CROSS_RESOURCE=false`) or within what a source group covers (concept §7.3).
 *
 * KQL has several ways to read from another place or to send something out:
 *
 * - seven functions name another workspace, resource, cluster or service: `workspace("…")`, `app("…")` and
 *   `resource("…")`, `adx("…")` and `arg("")`, `cluster("…")` and `database("…")`. They are found here and judged:
 *   a confined source accepts none, a group accepts `workspace("…")` with a workspace it covers.
 * - other constructs do it without one of these names: `externaldata` reads a storage address, `evaluate` runs
 *   plugins that send requests or run code, `external_table()`, `stored_query_result()`, `graph()`, entity groups
 *   and `macro-expand` read what is stored under a name. They are rejected outright.
 *
 * Two layers read a query, and it passes only where both accept it and both show the same calls of the seven:
 *
 * 1. Kusto's own grammar (`guard-parser.ts`). A query with a syntax error is rejected. The syntax tree is walked
 *    for the constructs above.
 * 2. The plain text (`guard-text.ts`), for the case that the parser reads a query differently than Log Analytics
 *    does. Where the text looks like a call of the seven and the parser read none, or the other way round, the
 *    query is rejected.
 *
 * The two layers share no code and no list. Both run in the worker thread of the parser (`guard-layers.ts`,
 * `parser.ts`): the thread that serves requests only checks how long a query is and how deep it is nested, hands
 * it over and judges the calls that come back. Neither layer sees into a function saved in the workspace: it runs
 * there and may itself name other workspaces.
 *
 * Every check takes the caller the query is from: the queries that wait for the worker take turns by caller. A
 * query without one waits with the others that have none.
 */

/**
 * A call of a function that reads from another place: its name, and its argument if that is one string literal
 * in plain quotes and without escapes, which says the same here as it does to Kusto.
 */
interface CrossResourceCall {
    name: string;
    literal: string | undefined;
}

/**
 * Every call of a function that names another workspace, resource, cluster or service, in the order written.
 * A query that cannot be read for certain is rejected: one that is not valid KQL, one whose text holds what readers
 * split differently, and one in which the grammar and the plain text do not show the same calls. So is a query
 * with a construct that reads from outside the workspace in another way.
 */
export const crossResourceCalls = async (kql: string, caller = ''): Promise<CrossResourceCall[]> => {
    const reading = await readInWorker(kql, caller);
    if ('rejected' in reading) throw new QueryRejectedError(reading.rejected);
    return reading.calls.map(({ name, literal }) => ({ name, literal }));
};

/**
 * The workspaces a query names besides its own, in lower case: the arguments of its `workspace("…")` calls.
 * `unrestricted` when it reaches out in a way that names no single workspace: through another function, or with an
 * argument that is not one string literal.
 */
export const namedWorkspaces = async (kql: string, caller = ''): Promise<string[] | 'unrestricted'> => {
    const calls = await crossResourceCalls(kql, caller);
    if (calls.some((call) => call.name !== 'workspace' || call.literal === undefined)) return 'unrestricted';
    return [...new Set(calls.flatMap(({ literal }) => (literal === undefined ? [] : [literal.toLowerCase()])))];
};

const shown = (literal: string): string => (literal.length > 120 ? `${literal.slice(0, 120)}…` : literal);

/**
 * The check of a query that was called through a source group which does not hold its source as a whole
 * (concept §7.3): besides its own workspace the query may name only workspaces the group covers, each as
 * `workspace("…")` with one string literal that is a workspace ID or a resource ID. Every other function that reads
 * from another place is rejected, and so is a name the group does not cover: a workspace's plain name is none it
 * covers, because a name does not say which workspace is meant. Returns the workspaces the query names.
 */
export const checkWithinReach = async (
    kql: string,
    uncovered: (names: string[]) => Promise<string | undefined>,
    caller = ''
): Promise<string[]> => {
    const calls = await crossResourceCalls(kql, caller);
    const other = calls.find((call) => call.name !== 'workspace');
    if (other) {
        throw new QueryRejectedError(
            `${other.name}() reads from another resource or service; through this group a query names other workspaces only with workspace("…")`
        );
    }
    if (calls.some((call) => call.literal === undefined)) {
        throw new QueryRejectedError(
            'workspace() needs one plain string literal here, in double or single quotes and without a backslash: ' +
                'the workspace ID (the GUID, the form that always works) or the resource ID of a workspace this group covers'
        );
    }
    const named = [...new Set(calls.flatMap(({ literal }) => (literal === undefined ? [] : [literal.toLowerCase()])))];
    if (named.length === 0) return named;
    const outside = await uncovered(named);
    if (outside !== undefined) {
        throw new QueryRejectedError(
            `workspace("${shown(outside)}") is not a workspace this group covers; name one by its workspace ID (the GUID, the ` +
                'form that always works) or its resource ID, as the group lists it'
        );
    }
    return named;
};

/** Rejects a query that names another place to read from. */
export const checkOwnResourceOnly = async (kql: string, caller = ''): Promise<void> => {
    const [call] = await crossResourceCalls(kql, caller);
    if (call) {
        throw new QueryRejectedError(
            `${call.name}() reads from another workspace, resource or service; this source is limited to its own (ALLOW_CROSS_RESOURCE=false)`
        );
    }
};
