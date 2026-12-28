import { parentPort } from 'node:worker_threads';
import { parserReader } from '../../src/sources/loganalytics/guard-parser.ts';
import { loadKusto } from '../../src/sources/loganalytics/kusto.ts';

/** The worker thread of `parser-layer.ts`: the parser layer of the Log Analytics guard, without the text layer. */

if (!parentPort) throw new Error('the parser layer runs as a worker thread');
const port = parentPort;
const read = parserReader(loadKusto());

port.on('message', ({ id, kql }: { id: number; kql: string }) => {
    try {
        port.postMessage({ id, reading: read(kql) });
    } catch {
        port.postMessage({ id, reading: { rejected: 'the KQL parser failed on the query' } });
    }
});
