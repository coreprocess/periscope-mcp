import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterInTurns, inTurn, TURN_MS } from '../../src/core/turns.ts';

/** Holds the thread for that long, as a pattern does that is held against a name. */
const busyFor = (ms: number): void => {
    const until = performance.now() + ms;
    while (performance.now() < until);
};

/** Watches how long a timer of the process is kept waiting; answers with the longest wait when stopped. */
const watchTimers = (): { stop(): number } => {
    let last = performance.now();
    let longest = 0;
    const seen = (): void => {
        const now = performance.now();
        longest = Math.max(longest, now - last);
        last = now;
    };
    const timer = setInterval(seen, 1);
    return {
        stop: () => {
            clearInterval(timer);
            seen();
            return longest;
        },
    };
};

describe('turns on the thread that serves requests', () => {
    it('filters like filter does: the same items in the same order', async () => {
        const items = Array.from({ length: 5000 }, (_, index) => (index * 7919) % 5000);
        const keep = (item: number): boolean => item % 3 === 0;
        assert.deepEqual(await filterInTurns(items, keep), items.filter(keep));
        assert.deepEqual(await filterInTurns([], keep), []);
        assert.equal(TURN_MS < 10, true);
    });

    it('lets timers run while one request goes through many items', async () => {
        // 300 ms of work in 3,000 items: without turns no timer would run before the last one
        const items = Array.from({ length: 3000 }, (_, index) => index);
        const timers = watchTimers();
        const started = performance.now();
        const kept = await filterInTurns(items, (item) => {
            busyFor(0.1);
            return item % 2 === 0;
        });
        const took = performance.now() - started;
        const longest = timers.stop();
        assert.equal(kept.length, 1500);
        assert.ok(took >= 290, `the items took ${Math.round(took)} ms`);
        assert.ok(longest < 100, `a timer waited ${Math.round(longest)} ms`);
    });

    it('counts the time for all requests together, and lets them go on in the order they came', async () => {
        // fifty requests with 20 ms of work each: if each counted for itself, they would hold the thread for fifty
        // times what one may between two turns of the event loop
        const timers = watchTimers();
        const finished: number[] = [];
        const requests = Array.from({ length: 50 }, async (_, request) => {
            const kept = await filterInTurns(
                Array.from({ length: 200 }, (_, index) => index),
                () => {
                    busyFor(0.1);
                    return true;
                }
            );
            finished.push(request);
            return kept.length;
        });
        const lengths = await Promise.all(requests);
        const longest = timers.stop();
        assert.deepEqual(lengths, new Array(50).fill(200));
        assert.deepEqual(
            finished,
            Array.from({ length: 50 }, (_, request) => request)
        );
        assert.ok(longest < 100, `a timer waited ${Math.round(longest)} ms`);
    });

    it('stops going through the items of a request that was given up', async () => {
        const limit = new AbortController();
        const reason = new Error('nobody waits for this');
        let read = 0;
        const filtering = filterInTurns(
            Array.from({ length: 5000 }, (_, index) => index),
            () => {
                read++;
                busyFor(0.1);
                return true;
            },
            limit.signal
        );
        setTimeout(() => limit.abort(reason), 20);
        await assert.rejects(filtering, (error) => error === reason);
        assert.ok(read > 0 && read < 2500, `${read} items were read`);
        // and a request that was given up before its turn came is told so when it comes
        await new Promise((resolve) => setTimeout(resolve, 2 * TURN_MS));
        await assert.rejects(Promise.resolve(inTurn(limit.signal)), (error) => error === reason);
    });
});
