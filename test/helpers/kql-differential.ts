import { QueryRejectedError } from '../../src/core/errors.ts';
import { crossResourceCalls } from '../../src/sources/loganalytics/guard.ts';
import { writtenCrossResourceCalls } from '../../src/sources/loganalytics/guard-text.ts';
import { kustoReads, type OracleReading } from './kusto-oracle.ts';
import { reviewed } from './kusto-reviewed.ts';

/**
 * Holds the Log Analytics guard against Kusto's parser, query by query. Whatever the guard passes, the parser has
 * to read without an error, with exactly the calls of the seven functions the guard reports and with no construct
 * that reads from outside the workspace in another way. And the text layer on its own has to reject a query with
 * such a call or construct, or see as many calls; what it leaves to the parser layer is listed in
 * `docs/CONCEPT.md`, §7.3. A query the parser throws on is one the guard has to reject.
 *
 * The oracle (`kusto-oracle.ts`) is the same parser the guard uses, read in another way. A run without a bypass
 * shows that the guard reads the parser's tree right. It does not show that the parser reads a query the way Log
 * Analytics does; for that case there is the text layer, which this run holds against the parser as well.
 */

export interface Differential {
    queries: number;
    /** Queries in which Kusto's parser reads such a call or construct and no syntax error. */
    reaching: number;
    /** Of those, the ones the guard passed with exactly the calls the parser reads. */
    reported: number;
    /** Queries the guard passed although the parser reads something the guard did not report. */
    bypasses: string[];
    /** Queries in which the parser reads a call or construct that the text layer alone neither rejects nor sees. */
    unseenByText: string[];
    /** Queries the parser itself fails on: it throws. The guard has to reject each; one it passes is a bypass. */
    parserFaults: string[];
}

const REVIEWED = reviewed();
const ALLOWED_PLUGINS = new Set([...REVIEWED.plugins.allowed, ...REVIEWED.plugins.allowedBeyondLibrary]);
/** The functions a call of which is rejected: the ones of the library, and the plugins when they are called as functions. */
const REJECTED_FUNCTIONS = new Set([
    ...REVIEWED.functions.rejected,
    ...REVIEWED.plugins.rejected,
    ...REVIEWED.callsBeyondLibrary.rejected,
]);
/** The rejected kinds the text layer knows a word for; the others it leaves to the parser. */
const KINDS_WITH_A_WORD = [
    'ExternalDataExpression',
    'InlineExternalTableExpression',
    'ContextualDataTableExpression',
    'MacroExpandOperator',
    'EntityGroupExpression',
    'AliasStatement',
    'PatternStatement',
    'ExecuteAndCacheOperator',
    'MaterializedViewCombineExpression',
];

/** The ways out of the workspace the oracle reads in a query besides calls of the seven functions. */
const waysOut = ({ types, plugins, called }: OracleReading, kinds: string[]): string[] => [
    ...kinds.filter((kind) => types.has(kind)),
    ...plugins.filter((plugin) => !ALLOWED_PLUGINS.has(plugin)).map((plugin) => `evaluate ${plugin}`),
    ...called.filter((name) => REJECTED_FUNCTIONS.has(name) || name.startsWith('__')),
];

const rejectedOr = async <T>(read: () => T | Promise<T>): Promise<T | 'rejected'> => {
    try {
        return await read();
    } catch (error) {
        if (error instanceof QueryRejectedError) return 'rejected';
        throw error;
    }
};

export const compareWithKusto = async (queries: Iterable<string>, count: number): Promise<Differential> => {
    const outcome: Differential = {
        queries: 0,
        reaching: 0,
        reported: 0,
        bypasses: [],
        unseenByText: [],
        parserFaults: [],
    };
    for (const query of queries) {
        if (outcome.queries >= count) break;
        outcome.queries++;
        const kusto = kustoReads(query);
        if (kusto.failed) outcome.parserFaults.push(query);
        const guard = await rejectedOr(async () => (await crossResourceCalls(query)).map((call) => call.name));
        const out = waysOut(kusto, REVIEWED.kinds.rejected);
        // what the guard passes, Kusto's parser reads without an error, with the same calls and with no other way out
        if (
            guard !== 'rejected' &&
            (!kusto.valid || guard.join() !== kusto.calls.join() || out.length > 0 || kusto.uncalled || kusto.unnamed)
        ) {
            outcome.bypasses.push(query);
        }
        if (!kusto.valid || (kusto.calls.length === 0 && out.length === 0)) continue;
        outcome.reaching++;
        if (guard !== 'rejected') outcome.reported++;
        const text = await rejectedOr(() => writtenCrossResourceCalls(query));
        if (text === 'rejected') continue;
        if (text.length < kusto.calls.length || waysOut(kusto, KINDS_WITH_A_WORD).length > 0) {
            outcome.unseenByText.push(query);
        }
    }
    return outcome;
};
