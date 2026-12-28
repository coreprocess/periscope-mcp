import { parentPort } from 'node:worker_threads';
import type { FromParser, ToParser } from '../../src/sources/loganalytics/parser-protocol.ts';

/**
 * A stand-in for the worker thread of the KQL parser, for the tests of the queue before it
 * (`src/sources/loganalytics/parser.ts`). It reads nothing: a query says what happens to it. `wait 50` is answered
 * after 50 ms, `fail` as a query the parser failed on, any other at once.
 */

if (!parentPort) throw new Error('the stand-in runs as a worker thread');
const port = parentPort;
const send = (message: FromParser): void => port.postMessage(message);

port.on('message', ({ kql }: ToParser) => {
    if (kql === 'fail') return send({ type: 'failed' });
    const wait = /^wait (\d+)/.exec(kql)?.[1];
    setTimeout(() => send({ type: 'reading', reading: { calls: [] } }), Number(wait ?? 0));
});
send({ type: 'ready' });
