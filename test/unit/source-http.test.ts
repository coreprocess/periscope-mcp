import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { AzureToken, type TokenRequest } from '../../src/sources/azure-token.ts';
import { createSourceHttp } from '../../src/sources/http.ts';

describe('source HTTP client', () => {
    let server: Server;
    let url: string;

    before(async () => {
        // answers after the number of milliseconds in the path, like a service that holds a long query open
        server = createServer((req, res) => {
            setTimeout(() => res.end('late'), Number((req.url ?? '/0').slice(1))).unref();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(async () => {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    });

    it('waits for response headers as long as the source allows a query to run, and no longer', async () => {
        const patient = createSourceHttp(30_000);
        const response = await patient.fetch(`${url}/2500`);
        assert.equal(await response.text(), 'late');
        await patient.close();

        const short = createSourceHttp(500);
        const started = Date.now();
        await assert.rejects(short.fetch(`${url}/20000`), (error: Error) => {
            assert.equal((error.cause as { code?: string } | undefined)?.code, 'UND_ERR_HEADERS_TIMEOUT');
            return true;
        });
        assert.ok(Date.now() - started < 10_000, 'the request ended by the limit, not by the answer');
        await short.close();
    });
});

describe('identity token', () => {
    const issuer = (lifetimeMs = 3_600_000) => {
        const requests: boolean[] = [];
        const request: TokenRequest = async (_scope, fresh) => {
            requests.push(fresh);
            await new Promise((resolve) => setImmediate(resolve));
            return { token: `t${requests.length}`, expiresOnTimestamp: Date.now() + lifetimeMs };
        };
        return { requests, request };
    };

    it('holds a token and shares one request between concurrent callers', async () => {
        const { requests, request } = issuer();
        const token = new AzureToken('scope', request);
        assert.deepEqual(await Promise.all([token.get(), token.get(), token.get()]), ['t1', 't1', 't1']);
        assert.equal(await token.get(), 't1');
        assert.deepEqual(requests, [false]);
    });

    it('replaces a token within five minutes of its expiry, and at the time the issuer names', async () => {
        const expiring = issuer(4 * 60_000);
        const token = new AzureToken('scope', expiring.request);
        assert.deepEqual([await token.get(), await token.get()], ['t1', 't2']);
        const early = new AzureToken('scope', async () => ({
            token: String(Math.random()),
            expiresOnTimestamp: Date.now() + 3_600_000,
            refreshAfterTimestamp: Date.now() - 1,
        }));
        assert.notEqual(await early.get(), await early.get());
    });

    it('replaces a rejected token once, however many callers it was rejected for', async () => {
        const { requests, request } = issuer();
        const token = new AzureToken('scope', request);
        const rejected = await token.get();
        assert.deepEqual(await Promise.all([token.replace(rejected), token.replace(rejected)]), ['t2', 't2']);
        // a caller whose rejected token was replaced meanwhile takes the replacement
        assert.equal(await token.replace(rejected), 't2');
        assert.equal(await token.get(), 't2');
        assert.deepEqual(requests, [false, true]);
    });

    it('passes a failed request on and asks again the next time', async () => {
        let calls = 0;
        const token = new AzureToken('scope', async () => {
            if (++calls === 1) throw new Error('no identity');
            return { token: 'ok', expiresOnTimestamp: Date.now() + 3_600_000 };
        });
        await assert.rejects(token.get(), /no identity/);
        assert.equal(await token.get(), 'ok');
    });
});
