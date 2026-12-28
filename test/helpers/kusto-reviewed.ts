import { readFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * What was reviewed of the pinned KQL parser for the Log Analytics guard (`test/fixtures/kusto-reviewed.json`):
 * every function, aggregate, plugin and kind of syntax the library knows, each with the decision taken for it.
 */

const names = z.array(z.string());

const reviewedSchema = z.strictObject({
    note: z.string(),
    /** The version of `@kusto/language-service-next` that was reviewed. */
    library: z.string(),
    functions: z.strictObject({
        /** Name another place; the guard judges each call. */
        judged: names,
        /** Read what is stored outside the workspace or under another name, or are internals of Kusto. */
        rejected: names,
        /** Read a table or view of the workspace by its name. */
        ownDatabase: names,
        /** Tell about the query, its sender or the place it runs in. */
        information: names,
        /** Answer from data that is built into the service. */
        builtInData: names,
        /** Compute on their arguments. */
        computes: names,
    }),
    /** All of them compute on the rows they are given. */
    aggregates: names,
    plugins: z.strictObject({
        allowed: names,
        /** Documented by Microsoft and not known to the library. */
        allowedBeyondLibrary: names,
        rejected: names,
    }),
    /** Names the library holds as no function and reads as the name of a call all the same. */
    callsBeyondLibrary: z.strictObject({ rejected: names }),
    kinds: z.strictObject({ rejected: names, reviewed: names }),
});

export type Reviewed = z.infer<typeof reviewedSchema>;

export const reviewed = (): Reviewed =>
    reviewedSchema.parse(JSON.parse(readFileSync(new URL('../fixtures/kusto-reviewed.json', import.meta.url), 'utf8')));
