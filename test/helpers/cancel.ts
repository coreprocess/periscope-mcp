import { nullLoggers } from '../../src/core/logger.ts';
import type { PreparedQuery, SourceAdapter } from '../../src/sources/adapter.ts';

/**
 * Starts a query that takes far longer than the test and aborts it, each time a little later within `overMs`, so that
 * the abort meets every step of its start. Returns after how long each run had ended, in milliseconds.
 */
export async function abortAtManyMoments(
    adapter: SourceAdapter,
    prepared: PreparedQuery,
    { runs, overMs }: { runs: number; overMs: number }
): Promise<{ abortedAfter: number; endedAfter: number }[]> {
    const results: { abortedAfter: number; endedAfter: number }[] = [];
    for (let i = 0; i < runs; i++) {
        const abortedAfter = (i * overMs) / runs;
        const controller = new AbortController();
        const started = performance.now();
        const reading = async (): Promise<void> => {
            const stream = await adapter.execute(prepared, {
                signal: controller.signal,
                deadline: Date.now() + 15_000,
                log: nullLoggers().log,
                addCost: () => undefined,
                fileReference: () => '',
            });
            for await (const _ of stream.batches);
        };
        const ended = reading().then(
            () => Promise.reject(new Error('the query ended by itself')),
            () => performance.now()
        );
        // a timer is too coarse for the steps of a local connection
        while (performance.now() - started < abortedAfter) await new Promise((resolve) => setImmediate(resolve));
        const aborted = performance.now();
        controller.abort(new Error('aborted'));
        results.push({ abortedAfter, endedAfter: Math.round((await ended) - aborted) });
    }
    return results;
}
