import { Worker } from 'node:worker_threads';
import type { QueryReading } from '../../src/sources/loganalytics/parser-protocol.ts';

/**
 * The parser layer of the Log Analytics guard on its own (`src/sources/loganalytics/guard-parser.ts`), for the
 * tests that hold each layer against a query by itself. The server never runs it without the text layer before
 * it. It runs in a worker thread, as the parser loads in no other.
 */

let worker: Worker | undefined;
let asked = 0;
const waiting = new Map<number, (reading: QueryReading) => void>();

const start = (): Worker => {
    const started = new Worker(new URL('./parser-layer-worker.ts', import.meta.url));
    started.on('message', ({ id, reading }: { id: number; reading: QueryReading }) => {
        waiting.get(id)?.(reading);
        waiting.delete(id);
        // a worker nobody waits for does not keep the tests from ending
        if (waiting.size === 0) started.unref();
    });
    return started;
};

export const parserLayerReads = (kql: string): Promise<QueryReading> => {
    worker ??= start();
    worker.ref();
    const id = asked++;
    const { promise, resolve } = Promise.withResolvers<QueryReading>();
    waiting.set(id, resolve);
    worker.postMessage({ id, kql });
    return promise;
};
