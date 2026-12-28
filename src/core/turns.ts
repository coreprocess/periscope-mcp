/**
 * Turns on the thread that serves requests. Whoever goes through many items for one request there (the names of a
 * listing, each held against a caller's pattern) asks before every item whether the others are due, and waits for
 * them if they are: requests, timers and the liveness probe are answered in between.
 *
 * The time is counted for the process and not for the request. A hundred requests that each gave way after a few
 * milliseconds of their own would together hold the thread for a hundred times that between two turns of the event
 * loop; counted together, they share the one stretch. Those that wait go on in the order in which they came.
 */

/** How long the work that takes turns holds the thread between two turns of the event loop, in milliseconds. */
export const TURN_MS = 4;

/** When the event loop last had its turn, as far as the work here knows; after a pause that is long ago. */
let heldSince = 0;
/** The next turn of the event loop, once somebody waits for it. */
let nextTurn: Promise<void> | undefined;

const afterNextTurn = (): Promise<void> => {
    nextTurn ??= new Promise<void>((resolve) => {
        setImmediate(() => {
            nextTurn = undefined;
            heldSince = performance.now();
            resolve();
        });
    });
    return nextTurn;
};

/**
 * Answers at once while the thread has been held for less than `TURN_MS`, and otherwise after the event loop had
 * its turn. Throws the reason of `signal` if the request was given up meanwhile, so that a listing nobody waits
 * for is not gone through to its end.
 */
export const inTurn = (signal?: AbortSignal): Promise<void> | undefined => {
    if (!nextTurn && performance.now() - heldSince < TURN_MS) return undefined;
    const turn = afterNextTurn();
    return signal ? turn.then(() => signal.throwIfAborted()) : turn;
};

/** `items.filter(keep)` in turns: the same items in the same order. */
export const filterInTurns = async <Item>(
    items: readonly Item[],
    keep: (item: Item) => boolean,
    signal?: AbortSignal
): Promise<Item[]> => {
    const kept: Item[] = [];
    for (const item of items) {
        await inTurn(signal);
        if (keep(item)) kept.push(item);
    }
    return kept;
};
