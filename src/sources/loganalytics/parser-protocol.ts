/**
 * What the thread that serves requests and the worker thread of the KQL parser say to each other
 * (`parser.ts`, `parser-worker.ts`). The worker reads one query at a time, with both layers of the check.
 */

/** A call of a function that reads from another workspace, resource, cluster or service, as the parser read it. */
export interface ParsedCall {
    /** The function's name. */
    name: string;
    /** Its argument, if that is exactly one string literal in plain quotes and without escapes. */
    literal: string | undefined;
    /** Where the name of the function starts in the query. */
    at: number;
}

/** What a reader makes of a query: the calls it found, or why the query is not accepted. */
export type QueryReading = { calls: ParsedCall[] } | { rejected: string };

export interface ToParser {
    kql: string;
}

export type FromParser =
    /** The library is loaded; the worker takes queries from now on. */
    | { type: 'ready' }
    | { type: 'reading'; reading: QueryReading }
    /** The check itself failed on the query. The parser may be left in any state, so this worker is not used again. */
    | { type: 'failed' };
