import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { nullLoggers } from '../../src/core/logger.ts';
import { BlobAdapter } from '../../src/sources/blob/adapter.ts';
import { noLimit } from '../helpers/results.ts';

const CONTAINERS = 1001;

/** An account with 1001 containers, listed in one page. */
const listing = `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Containers>${Array.from(
    { length: CONTAINERS },
    (_, i) =>
        `<Container><Name>c-${i}</Name><Properties><Last-Modified>Thu, 01 Jan 2026 00:00:00 GMT</Last-Modified><Etag>"${i}"</Etag></Properties></Container>`
).join('')}</Containers><NextMarker /></EnumerationResults>`;

describe('blob source with more containers than it lists', () => {
    let server: Server;
    let adapter: BlobAdapter;

    before(async () => {
        server = createServer((_req, res) => {
            res.setHeader('content-type', 'application/xml');
            res.end(listing);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        adapter = new BlobAdapter({
            index: 0,
            type: 'blob',
            name: 'files',
            description: undefined,
            roles: [],
            labels: [],
            maxQueryDurationMs: 60_000,
            maxResultBytes: 1024,
            connectionString: undefined,
            accountUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/account`,
            sas: 'sp=rl',
            azureAuth: false,
            container: undefined,
        });
        await adapter.init(nullLoggers().log);
    });

    after(() => void server.close());

    it('says that there are more, unless a filter leaves few enough', async () => {
        const list = async (filter: string | undefined) => {
            const level = await adapter.describe(undefined, filter, noLimit);
            return [(level.containers as unknown[]).length, level.truncated];
        };
        assert.deepEqual(await list(undefined), [1000, true]);
        assert.deepEqual(await list('c-?*'), [1000, true]);
        assert.deepEqual(await list('c-1000'), [1, false]);
    });
});
