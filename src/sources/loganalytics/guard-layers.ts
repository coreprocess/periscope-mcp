import { QueryRejectedError } from '../../core/errors.ts';
import { parserReader } from './guard-parser.ts';
import { BY_WORKSPACE_ID, writtenCrossResourceCalls } from './guard-text.ts';
import type { KustoLibrary } from './kusto.ts';
import type { QueryReading } from './parser-protocol.ts';

/**
 * The two layers of the cross-resource check over one query (`guard.ts`), in the worker thread of the parser: the
 * plain text first (`guard-text.ts`), because it costs little and what it rejects is not parsed, then Kusto's
 * grammar (`guard-parser.ts`). A query passes only where both accept it and both show the same calls of the seven
 * functions that name another place.
 *
 * Nothing of this runs on the thread that serves requests, and the time limit of the worker covers all of it.
 */

/** Where the two layers do not show the same calls: the first place only one of them has. */
const firstDifference = (written: number[], parsed: number[]): number | undefined => {
    const read = new Set(parsed);
    const seen = new Set(written);
    return written.find((place) => !read.has(place)) ?? parsed.find((place) => !seen.has(place));
};

/** Makes the reader of queries for a loaded library. The reader itself throws only if the parser fails. */
export const layeredReader = (library: KustoLibrary): ((kql: string) => QueryReading) => {
    const readWithGrammar = parserReader(library);
    const readText = (kql: string): number[] | { rejected: string } => {
        try {
            return writtenCrossResourceCalls(kql);
        } catch (error) {
            if (error instanceof QueryRejectedError) return { rejected: error.message };
            throw error;
        }
    };
    return (kql) => {
        const written = readText(kql);
        if ('rejected' in written) return written;
        const reading = readWithGrammar(kql);
        if ('rejected' in reading) return reading;
        const place = firstDifference(
            written,
            reading.calls.map((call) => call.at)
        );
        if (place === undefined) return reading;
        const word = /^[A-Za-z]+/.exec(kql.slice(place, place + 20))?.[0] ?? '';
        return {
            rejected:
                `The text reads like a call of ${word.toLowerCase()}() at character ${place + 1}, but KQL reads none there, or the other way round: ` +
                'for example in a string or a comment, after a column of that name, or with a capital letter in the name. ' +
                `Such a query is not accepted here; write it without that text. ${BY_WORKSPACE_ID}`,
        };
    };
};
