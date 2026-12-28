import { parentPort } from 'node:worker_threads';
import { layeredReader } from './guard-layers.ts';
import { loadKusto } from './kusto.ts';
import type { FromParser, ToParser } from './parser-protocol.ts';

/**
 * The worker thread of the KQL parser: it loads Microsoft's parser once and then reads one query after the other
 * with both layers of the check (`guard-layers.ts`). The thread that serves requests ends it when a query takes
 * too long (`parser.ts`).
 */

if (!parentPort) throw new Error('the KQL parser runs as a worker thread');
const port = parentPort;
const send = (message: FromParser): void => port.postMessage(message);

const read = layeredReader(loadKusto());

port.on('message', ({ kql }: ToParser) => {
    try {
        send({ type: 'reading', reading: read(kql) });
    } catch {
        send({ type: 'failed' });
    }
});
send({ type: 'ready' });
