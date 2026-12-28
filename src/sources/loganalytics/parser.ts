import { Worker } from 'node:worker_threads';
import { PeriscopeError, QueryRejectedError } from '../../core/errors.ts';
import { MAX_QUERY_CHARS } from '../common.ts';
import type { FromParser, QueryReading, ToParser } from './parser-protocol.ts';

/**
 * The way to the KQL parser from the thread that serves requests. What a check costs is decided by the sender of
 * the query, so all reading of a query is kept off this thread and bounded on every side:
 *
 * - a query that is too long or nested too deep is rejected without being read; these two are the only checks of
 *   a query's text on this thread, and each passes over the text once;
 * - both layers of the check run in a worker thread of its own (`parser-worker.ts`), one query at a time;
 * - a query the worker does not finish in time is rejected and the worker is ended; the next query gets a new one;
 * - the queries that wait for the worker take turns by caller, and only so many wait; where they are too many, the
 *   caller with the most waiting gives way.
 *
 * The worker is started with the first query that needs it, so a server without a Log Analytics source never
 * loads the parser.
 */

const WORKER_URL = new URL(
    import.meta.url.endsWith('.ts') ? './parser-worker.ts' : './parser-worker.js',
    import.meta.url
);

/**
 * Deeper nesting of parentheses, brackets and braces is not parsed: the parser's time grows much faster than the
 * depth (12 ms at 200 levels, 130 ms at 400, more than a second at 1000). Queries people write stay below 20.
 */
export const MAX_NESTING = 200;
/** How long the worker may take for one query, with both layers. Queries people write take a few milliseconds. */
const TIME_LIMIT_MS = 1000;
/** How long a new worker may take to load the parser. */
const START_LIMIT_MS = 30_000;
/** How many queries wait for the worker at most, of all callers together and besides the one it reads. */
export const MAX_WAITING = 32;
/**
 * The worker's heap. The parser holds about 45 MB, and a query that is read within the time limit brought the heap
 * to 150 MB at most; a query that needs more ends the worker and is rejected.
 */
const MAX_WORKER_HEAP_MB = 256;

/** How deep the parentheses, brackets and braces of a text are nested, whatever they stand in. */
export const nestingOf = (kql: string): number => {
    let depth = 0;
    let deepest = 0;
    for (let at = 0; at < kql.length; at++) {
        const code = kql.charCodeAt(at);
        // ( [ {
        if (code === 40 || code === 91 || code === 123) deepest = Math.max(deepest, ++depth);
        // ) ] }
        else if ((code === 41 || code === 93 || code === 125) && depth > 0) depth--;
    }
    return deepest;
};

/**
 * Rejects what is not handed to the worker at all. Both checks pass over the text once. The tools refuse a query
 * of that length themselves, for every source; the check keeps the bound for whoever calls it without them.
 */
const checkSize = (kql: string): void => {
    if (kql.length > MAX_QUERY_CHARS) {
        throw new QueryRejectedError(
            `The query is longer than ${MAX_QUERY_CHARS} characters, which is more than is checked for the places it names`
        );
    }
    if (nestingOf(kql) > MAX_NESTING) {
        throw new QueryRejectedError(
            `The query nests parentheses, brackets or braces more than ${MAX_NESTING} levels deep, which is more than is checked`
        );
    }
};

interface Waiting {
    kql: string;
    limitMs: number;
    resolve(reading: QueryReading): void;
    reject(error: Error): void;
}

/**
 * No check could be made, for a reason that is not in the query: the parser could not be loaded, or too many
 * queries wait for it. Nothing is known about the query then.
 */
export class CheckUnavailableError extends PeriscopeError {}

const notLoaded = (): CheckUnavailableError =>
    new CheckUnavailableError('internal', 'The KQL parser could not be loaded');
const tooMany = (): CheckUnavailableError =>
    new CheckUnavailableError(
        'limit_exceeded',
        'Too many queries are waiting to be checked; run the query again in a moment'
    );
const failed = (): QueryRejectedError =>
    new QueryRejectedError('The query cannot be checked: the KQL parser failed on it');
const tooSlow = (): QueryRejectedError =>
    new QueryRejectedError('The query takes too long to check; write it shorter or simpler');

/**
 * The worker and the queries that wait for it. There is one for the process; tests make their own, with a worker
 * of theirs.
 *
 * The queries wait by caller, and the callers take turns: the worker reads one query of the caller whose turn it
 * is, and that caller goes to the back, also behind a caller who comes to wait while that query is read. So a
 * caller waits for one query of each other caller at most, however many the others have waiting.
 */
export class ParserQueue {
    readonly #workerUrl: URL;
    /** The queries that wait, by caller; the callers in the order of their turns. */
    readonly #waiting = new Map<string, Waiting[]>();
    #waitingCount = 0;
    #worker: Worker | undefined;
    #ready = false;
    #reading: Waiting | undefined;
    /** Whose query the worker reads: that caller has its turn now. */
    #readingFor: string | undefined;
    #timer: NodeJS.Timeout | undefined;

    constructor(workerUrl: URL) {
        this.#workerUrl = workerUrl;
    }

    read(kql: string, caller: string, limitMs: number): Promise<QueryReading> {
        const { promise, resolve, reject } = Promise.withResolvers<QueryReading>();
        if (this.#waitingCount >= MAX_WAITING && !this.#makeRoomFor(caller)) {
            reject(tooMany());
            return promise;
        }
        const own = this.#waiting.get(caller) ?? [];
        own.push({ kql, limitMs, resolve, reject });
        this.#waiting.set(caller, own);
        this.#waitingCount++;
        if (own.length === 1) this.#keepTheOneReadForLast();
        this.#advance();
        return promise;
    }

    /**
     * Makes room in a full queue for one more query of a caller, at the cost of the caller with the most waiting:
     * the newest of that caller's queries is turned away. Where the one who asks would then have as many waiting,
     * or more, there is no room: the query that asks is the one to turn away. So no caller's backlog keeps the
     * others out.
     */
    #makeRoomFor(caller: string): boolean {
        const own = this.#waiting.get(caller)?.length ?? 0;
        let longest: Waiting[] = [];
        for (const waiting of this.#waiting.values()) {
            if (waiting.length > longest.length) longest = waiting;
        }
        if (longest.length < own + 2) return false;
        longest.pop()?.reject(tooMany());
        this.#waitingCount--;
        return true;
    }

    /**
     * Puts the caller whose query is being read behind a caller who has just come to wait: its turn is the one
     * that is under way.
     */
    #keepTheOneReadForLast(): void {
        if (this.#readingFor === undefined) return;
        const own = this.#waiting.get(this.#readingFor);
        if (!own) return;
        this.#waiting.delete(this.#readingFor);
        this.#waiting.set(this.#readingFor, own);
    }

    /** Takes the oldest query of the caller whose turn it is, and puts that caller behind the others. */
    #next(): Waiting | undefined {
        const [turn] = this.#waiting;
        if (!turn) return undefined;
        const [caller, own] = turn;
        const next = own.shift();
        this.#waiting.delete(caller);
        if (own.length > 0) this.#waiting.set(caller, own);
        if (next) {
            this.#waitingCount--;
            this.#readingFor = caller;
        }
        return next;
    }

    /** Hands the next query to the worker, if the worker is free; starts a worker, if there is none. */
    #advance(): void {
        if (this.#reading) return;
        if (this.#waitingCount === 0) {
            // an idle worker does not keep the process from ending
            this.#worker?.unref();
            return;
        }
        if (!this.#worker) {
            this.#start();
            return;
        }
        if (!this.#ready) return;
        const next = this.#next();
        if (!next) return;
        this.#reading = next;
        this.#worker.ref();
        this.#timer = setTimeout(() => this.#end(tooSlow()), next.limitMs);
        const message: ToParser = { kql: next.kql };
        this.#worker.postMessage(message);
    }

    #start(): void {
        const worker = new Worker(this.#workerUrl, { resourceLimits: { maxOldGenerationSizeMb: MAX_WORKER_HEAP_MB } });
        this.#worker = worker;
        this.#ready = false;
        this.#timer = setTimeout(() => this.#end(notLoaded()), START_LIMIT_MS);
        // what a worker says after it was given up no longer counts
        const current = (): boolean => this.#worker === worker;
        worker.on('message', (message: FromParser) => {
            if (!current()) return;
            if (message.type === 'failed') return this.#end(failed());
            clearTimeout(this.#timer);
            if (message.type === 'ready') this.#ready = true;
            else {
                this.#reading?.resolve(message.reading);
                this.#reading = undefined;
                this.#readingFor = undefined;
            }
            this.#advance();
        });
        // a worker that dies took the query it was reading with it: out of memory, or a fault of the parser
        worker.on('error', () => {
            if (current()) this.#end(this.#ready ? failed() : notLoaded());
        });
        worker.on('exit', () => {
            if (current()) this.#end(this.#ready ? failed() : notLoaded());
        });
    }

    /**
     * Gives the worker up. The query it was reading is answered with `error`. If the worker never got ready, the
     * parser cannot be loaded, and every query that waits is answered so: otherwise each would start a new try.
     */
    #end(error: Error): void {
        clearTimeout(this.#timer);
        const worker = this.#worker;
        const wasReady = this.#ready;
        this.#worker = undefined;
        this.#ready = false;
        void worker?.terminate();
        this.#reading?.reject(error);
        this.#reading = undefined;
        this.#readingFor = undefined;
        if (!wasReady) {
            for (const own of this.#waiting.values()) for (const waiting of own) waiting.reject(error);
            this.#waiting.clear();
            this.#waitingCount = 0;
        }
        this.#advance();
    }
}

const queue = new ParserQueue(WORKER_URL);

/**
 * What the two layers of the check make of a query (`guard-layers.ts`), read in the worker. Rejects a query that
 * is too large to be read, one the parser fails on and one that is not read in time: nothing is known about such a
 * query. `caller` says whose query it is, for the turns of those that wait.
 */
export const readInWorker = async (kql: string, caller = '', limitMs = TIME_LIMIT_MS): Promise<QueryReading> => {
    checkSize(kql);
    return queue.read(kql, caller, limitMs);
};
