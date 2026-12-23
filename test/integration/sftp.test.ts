import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { Client } from 'ssh2';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { parseSources } from '../../src/config/env.ts';
import type { SftpSourceConfig } from '../../src/config/sources.ts';
import { WireGuardError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { readFileWindow } from '../../src/results/file-window.ts';
import { decodeFileReference } from '../../src/results/files.ts';
import type { ExecutionContext } from '../../src/sources/adapter.ts';
import { SftpAdapter } from '../../src/sources/sftp/adapter.ts';
import { connectSsh } from '../../src/sources/ssh/connection.ts';
import { createResultHarness, noLimit, type ResultHarness } from '../helpers/results.ts';

/**
 * The tree the tests read. Its user may write all of it, so only Periscope keeps it as it is. `/outside` is what
 * no query may reach.
 */
const SEED = `
set -e
cd /srv/exchange
mkdir -p inbound/partner-a inbound/partner-b outbound archive/2026-01 archive/2025-12 many deep/1/2/3/4 ring/a ring/b
printf 'id;amount\\n1;10\\n2;20\\n' > inbound/partner-a/orders.csv
printf 'id;amount\\n3;30\\n' > inbound/partner-a/returns.csv
printf 'read me' > inbound/partner-a/notes.txt
seq 0 2499 | sed 's/^/line /' > outbound/report.log
head -c 200000 /dev/urandom > outbound/big.bin
printf 'nr;betrag\\n' > 'archive/2026-01/Aufträge März (1).csv'
printf 'old' > archive/2025-12/orders.csv
printf 'deep' > deep/1/2/3/4/bottom.txt
for i in $(seq 1 3000); do : > many/f$i.dat; done
printf 'secret' > /outside/secret.txt
ln -s outbound alias
ln -s outbound/report.log shortcut.log
ln -s /outside escape
ln -s /outside/secret.txt leak.txt
ln -s nowhere dangling
ln -s .. inbound/up
ln -s ../b ring/a/x
ln -s ../a ring/b/y
chown -R writer:writer /srv/exchange /outside
mkdir locked
printf 'hidden' > locked/hidden.txt
chmod 700 locked
ssh-keygen -q -t ed25519 -N 'key secret' -f /tmp/reader
cp /tmp/reader.pub /etc/ssh/authorized_keys
`;

/** Names, kinds, sizes, modes, times and contents of everything the server's user could change. */
const FINGERPRINT_OF_TREE =
    "find /srv/exchange /outside -print0 | sort -z | xargs -0 stat -c '%n %F %s %a %Y %U' | sha256sum; " +
    'find /srv/exchange /outside -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum';
/** What `sha256sum` says of no input at all: a fingerprint that failed. */
const FINGERPRINT_OF_NOTHING = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

interface Row {
    path: string;
    name: string;
    kind: string;
    size: number;
    file?: string;
    target?: string | null;
    targetKind?: string | null;
    unreadable?: true;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('sftp source', () => {
    let container: StartedTestContainer;
    let harness: ResultHarness;
    let hostKey: string;
    let legacyHostKey: string;
    let privateKey: string;
    const adapters: SftpAdapter[] = [];

    const inContainer = async (script: string): Promise<string> => {
        const { output, exitCode } = await container.exec(['sh', '-c', script]);
        assert.equal(exitCode, 0, output);
        return output.trim();
    };

    const configOf = (keys: Record<string, string> = {}): SftpSourceConfig => {
        const all: Record<string, string> = {
            NAME: 'exchange',
            TYPE: 'sftp',
            HOST: container.getHost(),
            PORT: String(container.getMappedPort(22)),
            USER: 'writer',
            PASSWORD: 'secret',
            HOST_KEY: hostKey,
            ROOT: '/srv/exchange',
            ...keys,
        };
        const env: Record<string, string> = { PERISCOPE_SOURCE_N: '1' };
        for (const [key, value] of Object.entries(all)) {
            if (value !== '') env[`PERISCOPE_SOURCE_0_${key}`] = value;
        }
        const [config] = parseSources(env, { maxQueryDurationMs: 60_000, maxResultBytes: 1024 ** 3 });
        assert.ok(config?.type === 'sftp');
        return config;
    };

    /** An adapter that has not connected yet; closed after the test. */
    const adapterOf = (keys: Record<string, string> = {}): SftpAdapter => {
        const adapter = new SftpAdapter(configOf(keys));
        adapters.push(adapter);
        return adapter;
    };

    const started = async (keys: Record<string, string> = {}): Promise<SftpAdapter> => {
        const adapter = adapterOf(keys);
        await adapter.init(nullLoggers().log);
        return adapter;
    };

    const contextOf = (signal = new AbortController().signal): ExecutionContext => ({
        signal,
        deadline: Date.now() + 60_000,
        log: nullLoggers().log,
        addCost: () => undefined,
        fileReference: (reference) => `files/${reference.name}`,
    });

    const rowsOf = async (adapter: SftpAdapter, query: string): Promise<Row[]> => {
        const stream = await adapter.execute(await adapter.validate(query, undefined, {}), contextOf());
        assert.ok(stream.format === 'ndjson');
        const rows: Row[] = [];
        for await (const batch of stream.batches) rows.push(...(batch as Row[]));
        return rows;
    };

    const pathsOf = async (adapter: SftpAdapter, query: string): Promise<string[]> =>
        (await rowsOf(adapter, query)).map((row) => row.path).sort();

    /** The connections the server has open for the user. */
    const sessionsAtServer = async (): Promise<number> =>
        Number(await inContainer("ps -o args | grep -c 'writer@[n]otty' || true"));

    const untilSessions = async (expected: number): Promise<void> => {
        for (let waited = 0; (await sessionsAtServer()) !== expected; waited += 100) {
            assert.ok(waited < 10_000, `not ${expected} connections: ${await inContainer('ps -o user,args')}`);
            await sleep(100);
        }
    };

    before(async () => {
        const image = await GenericContainer.fromDockerfile(join(import.meta.dirname, '../fixtures/sshd')).build(
            'periscope-test-sshd',
            { deleteOnExit: false }
        );
        container = await image.withExposedPorts(22, 2222).withWaitStrategy(Wait.forListeningPorts()).start();
        await inContainer(SEED);
        hostKey = (await inContainer('ssh-keygen -l -f /etc/ssh/ssh_host_ed25519_key.pub')).split(' ')[1] as string;
        legacyHostKey = (await inContainer('ssh-keygen -l -f /etc/ssh/ssh_host_rsa_key.pub')).split(' ')[1] as string;
        privateKey = await inContainer('cat /tmp/reader');
        harness = await createResultHarness();
    });

    afterEach(async () => {
        for (const adapter of adapters.splice(0)) await adapter.close();
    });

    after(async () => {
        await harness?.dispose();
        await container?.stop();
    });

    it('lists what a glob or a prefix selects, with signed references to the files', async () => {
        const adapter = await started();
        const resultId = await harness.run(adapter, 'inbound/partner-*/*.csv');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.equal(manifest.status, 'succeeded', JSON.stringify(manifest.error));
        assert.deepEqual([manifest.rowCount, manifest.blobCount, manifest.blobBytes], [2, 2, 35]);
        const window = await harness.service.readRows(resultId, 0, 10, ['path', 'name', 'kind', 'size', 'file']);
        const rows = window.rows.toSorted((a, b) => String(a[0]).localeCompare(String(b[0])));
        assert.deepEqual(rows[0]?.slice(0, 4), ['inbound/partner-a/orders.csv', 'orders.csv', 'file', 20]);
        assert.match(
            String(rows[0]?.[4]),
            /^files\/[A-Za-z0-9_-]{22}\/e~\d+-20\/root\/inbound\/partner-a\/orders\.csv$/
        );

        assert.deepEqual(await pathsOf(adapter, 'archive/2026-'), [
            'archive/2026-01',
            'archive/2026-01/Aufträge März (1).csv',
        ]);
        assert.deepEqual(await pathsOf(adapter, '/deep/**/*.txt'), ['deep/1/2/3/4/bottom.txt']);
        assert.deepEqual(await pathsOf(adapter, 'archive/*/orders.csv'), ['archive/2025-12/orders.csv']);
        const [modified] = (await rowsOf(adapter, 'inbound/partner-a/notes.txt')) as unknown as { modified: string }[];
        assert.ok(Math.abs(Date.parse(modified?.modified ?? '') - Date.now()) < 3_600_000);
        await assert.rejects(rowsOf(adapter, 'nothing/here/*'), { code: 'not_found' });
        await assert.rejects(adapter.validate('inbound/../../outside/*', undefined, {}), { code: 'invalid_argument' });
        await assert.rejects(adapter.validate('inbound/*', undefined, { recursive: true }), {
            code: 'invalid_argument',
        });
    });

    it('reads a large directory in the pages the server sends', async () => {
        const adapter = await started();
        const stream = await adapter.execute(await adapter.validate('many/*.dat', undefined, {}), contextOf());
        assert.ok(stream.format === 'ndjson');
        let batches = 0;
        let rows = 0;
        for await (const batch of stream.batches) {
            batches++;
            rows += batch.length;
        }
        assert.equal(rows, 3000);
        assert.ok(batches > 1, 'the listing arrived in one piece');
    });

    it('reads files where they lie: by lines, by ranges, and only as they were listed', async () => {
        const adapter = await started();
        const resultId = await harness.run(adapter, 'outbound/*');
        const window = await harness.service.readRows(resultId, 0, 10, ['name', 'file']);
        const files = Object.fromEntries(window.rows.map((row) => [row[0], String(row[1])]));
        const referenceOf = (name: string) => {
            const reference = decodeFileReference(harness.signer, resultId, files[name] as string);
            assert.ok(reference, `no valid reference for ${name}`);
            return reference;
        };
        const log = referenceOf('report.log');
        assert.deepEqual([log.container, log.name], ['root', 'outbound/report.log']);
        const text = await readFileWindow({
            store: harness.service.store,
            resultId,
            file: files['report.log'] as string,
            reference: log,
            provider: adapter,
            lineOffset: 1998,
            lineLimit: 4,
            maxBytes: 65_536,
        });
        assert.ok(text.kind === 'text');
        assert.deepEqual(text.lines, ['line 1998', 'line 1999', 'line 2000', 'line 2001']);

        const whole = await adapter.openFile(referenceOf('big.bin'));
        assert.deepEqual([whole.size, whole.contentType], [200_000, 'application/octet-stream']);
        const chunks: Buffer[] = [];
        for await (const chunk of whole.stream) chunks.push(chunk as Buffer);
        const content = Buffer.concat(chunks);
        assert.equal(content.length, 200_000);
        const part = await adapter.openFile(referenceOf('big.bin'), { offset: 70_000, length: 100_000 });
        assert.deepEqual(part.range, { start: 70_000, end: 169_999 });
        const partChunks: Buffer[] = [];
        for await (const chunk of part.stream) partChunks.push(chunk as Buffer);
        assert.ok(Buffer.concat(partChunks).equals(content.subarray(70_000, 170_000)));
        const tail = await adapter.openFile(referenceOf('big.bin'), { offset: 199_990, length: 500 });
        assert.deepEqual(tail.range, { start: 199_990, end: 199_999 });
        tail.stream.destroy();

        // names with umlauts, spaces and brackets come back as they are and can be read
        const [umlaut] = await rowsOf(adapter, 'archive/2026-01/*.csv');
        assert.equal(umlaut?.name, 'Aufträge März (1).csv');
        const named = await adapter.openFile({ container: 'root', name: umlaut?.path as string });
        assert.equal(named.contentType, 'text/csv');
        named.stream.destroy();

        await inContainer("printf 'line 2500\\n' >> /srv/exchange/outbound/report.log");
        await assert.rejects(adapter.openFile(log), {
            code: 'precondition_failed',
            message: /changed after the query/,
        });
        await inContainer(
            'rm /srv/exchange/outbound/report.log && seq 0 2499 | sed "s/^/line /" > /srv/exchange/outbound/report.log && chown writer:writer /srv/exchange/outbound/report.log'
        );
    });

    it('lists links, and follows them only to what lies under the root', async () => {
        const adapter = await started();
        const rows = await rowsOf(adapter, '');
        const byPath = Object.fromEntries(rows.map((row) => [row.path, row]));
        assert.deepEqual(
            [byPath.alias?.kind, byPath.alias?.target, byPath.alias?.targetKind],
            ['symlink', 'outbound', 'directory']
        );
        assert.equal(byPath['alias/big.bin']?.kind, 'file', 'a link to a directory under the root is entered');
        assert.deepEqual(
            [byPath['shortcut.log']?.target, byPath['shortcut.log']?.targetKind, byPath['shortcut.log']?.file],
            ['outbound/report.log', 'file', 'files/outbound/report.log']
        );
        for (const path of ['escape', 'leak.txt', 'dangling']) {
            assert.deepEqual(
                [byPath[path]?.kind, byPath[path]?.target, byPath[path]?.targetKind, byPath[path]?.file],
                ['symlink', null, null, undefined],
                path
            );
        }
        assert.ok(!rows.some((row) => row.path.startsWith('escape/') || row.name === 'secret.txt'));
        // links that lead around in a circle are listed and not entered again
        assert.equal(byPath['inbound/up']?.target, '');
        assert.ok(!rows.some((row) => row.path.startsWith('inbound/up/')));
        assert.deepEqual(
            rows
                .map((row) => row.path)
                .filter((path) => path.startsWith('ring/'))
                .sort(),
            ['ring/a', 'ring/a/x', 'ring/a/x/y', 'ring/b', 'ring/b/y', 'ring/b/y/x']
        );
        // a directory the user may not read is named, and the rest is listed
        assert.deepEqual(byPath.locked, { path: 'locked', name: 'locked', kind: 'directory', unreadable: true });

        assert.deepEqual(await pathsOf(adapter, 'alias/*.bin'), ['alias/big.bin']);
        for (const query of ['escape/*', 'escape/secret.txt', 'leak.txt/x', 'inbound/up/escape/*']) {
            await assert.rejects(rowsOf(adapter, query), { code: 'not_found' }, query);
        }
        for (const name of [
            'escape/secret.txt',
            'leak.txt',
            '../../outside/secret.txt',
            'inbound/up/escape/secret.txt',
            '/outside/secret.txt',
            'dangling',
            'outbound',
        ]) {
            await assert.rejects(adapter.openFile({ container: 'root', name }), { code: 'not_found' }, name);
        }
        const viaLink = await adapter.openFile({ container: 'root', name: 'alias/big.bin' });
        assert.equal(viaLink.size, 200_000);
        viaLink.stream.destroy();
    });

    it('describes one level with the number of entries of each directory', async () => {
        const adapter = await started();
        const top = (await adapter.describe(undefined, undefined, noLimit)) as {
            counts: { directories: number; files: number };
            directories: { name: string; entries: number | null }[];
            files: { name: string; kind: string }[];
        };
        const entries = Object.fromEntries(top.directories.map((directory) => [directory.name, directory.entries]));
        assert.deepEqual(entries, {
            archive: 2,
            deep: 1,
            inbound: 3,
            locked: null,
            many: 3000,
            outbound: 2,
            ring: 2,
        });
        assert.deepEqual(top.counts, { directories: 7, files: 5 });
        assert.deepEqual(top.files.map((file) => `${file.kind} ${file.name}`).sort(), [
            'symlink alias',
            'symlink dangling',
            'symlink escape',
            'symlink leak.txt',
            'symlink shortcut.log',
        ]);
        const level = (await adapter.describe('inbound/partner-a', '*.csv', noLimit)) as { files: { name: string }[] };
        assert.deepEqual(level.files.map((file) => file.name).sort(), ['orders.csv', 'returns.csv']);
        const linked = (await adapter.describe('alias', undefined, noLimit)) as { files: { name: string }[] };
        assert.deepEqual(linked.files.map((file) => file.name).sort(), ['big.bin', 'report.log']);
        for (const path of ['escape', 'inbound/up/escape', 'nothing']) {
            await assert.rejects(adapter.describe(path, undefined, noLimit), { code: 'not_found' }, path);
        }
        await assert.rejects(adapter.describe('..', undefined, noLimit), { code: 'invalid_argument' });
        const info = adapter.info();
        assert.ok(info.readOnlyLayers.some((layer) => /pinned host key/.test(layer)));
    });

    it('stops at its limits with an error that says which', async () => {
        const shallow = await started({ MAX_DEPTH: '3' });
        await assert.rejects(rowsOf(shallow, 'deep/**'), {
            code: 'limit_exceeded',
            message: /'deep\/1\/2\/3' lies deeper than MAX_DEPTH \(3\)/,
        });
        assert.deepEqual(await pathsOf(shallow, 'inbound/partner-a/*.txt'), ['inbound/partner-a/notes.txt']);
        const small = await started({ MAX_ENTRIES: '1000' });
        await assert.rejects(rowsOf(small, 'many/*'), {
            code: 'limit_exceeded',
            message: /more than MAX_ENTRIES \(1000\)/,
        });
        const resultId = await harness.run(small, 'many/f1.dat');
        const { manifest } = await harness.service.snapshot(resultId);
        assert.deepEqual([manifest.status, manifest.error?.code], ['failed', 'limit_exceeded']);
    });

    it('connects only to the server whose host key is configured', async () => {
        const other = `SHA256:${'A'.repeat(43)}`;
        await assert.rejects(adapterOf({ HOST_KEY: other }).init(nullLoggers().log), {
            code: 'source_error',
            message: new RegExp(
                `presented the host key ${hostKey.replaceAll('+', '\\+')}, which is not one of HOST_KEY`
            ),
        });
        assert.throws(() => configOf({ HOST_KEY: '' }), /needs HOST_KEY/);
        // several keys may be named, for a server that changes its key
        assert.equal((await pathsOf(await started({ HOST_KEY: `${other}, ${hostKey}` }), 'outbound/*')).length, 2);
        const untested = await started({ HOST_KEY: '', TRUST_ANY_HOST_KEY: 'true' });
        assert.equal((await pathsOf(untested, 'outbound/*')).length, 2);
        assert.ok(untested.info().readOnlyLayers.some((layer) => /WARNING: the host key is not checked/.test(layer)));
    });

    it('signs in with a password or with a private key and its passphrase', async () => {
        const keyed = await started({ PASSWORD: '', PRIVATE_KEY: privateKey, PASSPHRASE: 'key secret' });
        assert.equal((await pathsOf(keyed, 'outbound/*')).length, 2);
        const oneLine = await started({
            PASSWORD: '',
            PRIVATE_KEY: privateKey.replaceAll('\n', '\\n'),
            PASSPHRASE: 'key secret',
        });
        assert.equal((await pathsOf(oneLine, 'outbound/*')).length, 2);
        await assert.rejects(
            adapterOf({ PASSWORD: '', PRIVATE_KEY: privateKey, PASSPHRASE: 'wrong' }).init(nullLoggers().log),
            { code: 'source_error' }
        );
        await assert.rejects(adapterOf({ PASSWORD: 'wrong' }).init(nullLoggers().log), {
            code: 'source_error',
            message: /SSH connection failed/,
        });
        await assert.rejects(adapterOf({ ROOT: '/srv/missing' }).init(nullLoggers().log), { code: 'not_found' });
    });

    it('speaks old algorithms only when told to', async () => {
        const legacy = { PORT: String(container.getMappedPort(2222)), HOST_KEY: legacyHostKey };
        await assert.rejects(adapterOf(legacy).init(nullLoggers().log), {
            code: 'source_error',
            message: /no matching key exchange algorithm/,
        });
        const allowed = await started({ ...legacy, LEGACY_ALGORITHMS: 'true' });
        assert.equal((await pathsOf(allowed, 'outbound/*')).length, 2);
        await assert.rejects(
            adapterOf({ ...legacy, HOST_KEY: hostKey, LEGACY_ALGORITHMS: 'true' }).init(nullLoggers().log),
            /which is not one of HOST_KEY/
        );
    });

    it('closes the connection of a query that is cancelled, at the server too', async () => {
        await untilSessions(0);
        const adapter = adapterOf();
        const cancel = new AbortController();
        const stream = await adapter.execute(await adapter.validate('many/*', undefined, {}), contextOf(cancel.signal));
        assert.ok(stream.format === 'ndjson');
        const reader = stream.batches[Symbol.asyncIterator]();
        assert.equal((await reader.next()).done, false);
        await untilSessions(1);
        cancel.abort(new Error('cancelled'));
        // without the connection ending with the signal, it would stay open for the next query
        await untilSessions(0);
        await assert.rejects(reader.next());

        // a connection outlives the query it was opened for, and that query's signal
        const first = new AbortController();
        const opened = await adapter.execute(
            await adapter.validate('outbound/*', undefined, {}),
            contextOf(first.signal)
        );
        assert.ok(opened.format === 'ndjson');
        for await (const _ of opened.batches) {
            // read to the end, so the connection is given back
        }
        const next = await adapter.execute(await adapter.validate('many/*', undefined, {}), contextOf());
        assert.ok(next.format === 'ndjson');
        const nextReader = next.batches[Symbol.asyncIterator]();
        assert.equal((await nextReader.next()).done, false);
        assert.equal(await sessionsAtServer(), 1, 'the second query uses the connection of the first');
        first.abort(new Error('late'));
        let rest = 0;
        for (let batch = await nextReader.next(); !batch.done; batch = await nextReader.next())
            rest += batch.value.length;
        assert.ok(rest > 2000, 'the second query read on');

        // queries one after the other share a connection, and closing the source ends it
        assert.equal((await pathsOf(adapter, 'outbound/*')).length, 2);
        assert.equal((await pathsOf(adapter, 'inbound/*')).length, 3);
        assert.equal(await sessionsAtServer(), 1);
        const file = await adapter.openFile({ container: 'root', name: 'outbound/big.bin' });
        file.stream.destroy();
        await adapter.close();
        await untilSessions(0);
        const late = await adapter.execute(await adapter.validate('', undefined, {}), contextOf());
        assert.ok(late.format === 'ndjson');
        await assert.rejects(late.batches[Symbol.asyncIterator]().next(), /The source is closed/);
    });

    it('sends nothing that writes or runs anything, though its user could', async () => {
        const { ssh } = configOf();
        const exists = (path: string): Promise<string> => inContainer(`test -e '${path}' && echo yes || echo no`);

        // the control: the same user, without Periscope's guard, writes, renames and deletes
        const unguarded = new Client();
        await new Promise<void>((resolve, reject) => {
            unguarded.once('ready', resolve).once('error', reject);
            unguarded.connect({
                host: ssh.host,
                port: ssh.port,
                username: ssh.user,
                password: ssh.password as string,
                hostVerifier: () => true,
            });
        });
        await new Promise<void>((resolve, reject) => {
            unguarded.sftp((error, sftp) => {
                if (error) return reject(error);
                sftp.writeFile('/srv/exchange/control.txt', 'written', (failed) => {
                    if (failed) return reject(failed);
                    sftp.rename('/srv/exchange/control.txt', '/srv/exchange/control-2.txt', (notRenamed) =>
                        notRenamed ? reject(notRenamed) : resolve()
                    );
                });
            });
        });
        assert.equal(
            await exists('/srv/exchange/control-2.txt'),
            'yes',
            'the user cannot write: the test proves nothing'
        );
        await new Promise<void>((resolve, reject) => {
            unguarded.exec('rm /srv/exchange/control-2.txt', (error, channel) => {
                if (error) return reject(error);
                channel.on('close', () => resolve()).resume();
            });
        });
        unguarded.destroy();
        assert.equal(await exists('/srv/exchange/control-2.txt'), 'no');

        const before = await inContainer(FINGERPRINT_OF_TREE);
        assert.match(before, /^[0-9a-f]{64} +-\n[0-9a-f]{64} +-$/);
        assert.ok(!before.includes(FINGERPRINT_OF_NOTHING));
        const packet = (type: number, ...fields: (string | number)[]): Buffer => {
            const parts = fields.map((field) => {
                const bytes = Buffer.alloc(4);
                bytes.writeUInt32BE(typeof field === 'number' ? field : Buffer.byteLength(field));
                return typeof field === 'number' ? bytes : Buffer.concat([bytes, Buffer.from(field)]);
            });
            const body = Buffer.concat([Buffer.from([type]), ...parts]);
            const length = Buffer.alloc(4);
            length.writeUInt32BE(body.length);
            return Buffer.concat([length, body]);
        };
        type Sftp = Parameters<Parameters<Client['sftp']>[0]>[1];
        const done = (): void => undefined;
        /** Tries something on a guarded connection and reports what stopped it, unless the connection does. */
        type Attempt = (client: Client, stopped: (error: unknown) => void) => void;
        /** What the library's own SFTP client can do on a guarded connection. */
        const withLibrary =
            (use: (sftp: Sftp) => void): Attempt =>
            (client, stopped) => {
                client.sftp((error, sftp) => {
                    try {
                        if (error) throw error;
                        use(sftp);
                    } catch (thrown) {
                        stopped(thrown);
                    }
                });
            };
        /** A request written to the channel as it is. */
        const raw =
            (request: Buffer): Attempt =>
            (client, stopped) => {
                client.subsys('sftp', (error, channel) => {
                    try {
                        if (error) throw error;
                        channel.on('error', stopped);
                        channel.write(packet(1, 3));
                        channel.write(request);
                    } catch (thrown) {
                        stopped(thrown);
                    }
                });
            };
        const target = '/srv/exchange/inbound/partner-a/orders.csv';
        const attempts: [string, Attempt][] = [
            ['run a command', (client) => client.exec('touch /srv/exchange/evil-exec', done)],
            ['open a shell', (client) => client.shell(done)],
            ['open a shell with a terminal', (client) => client.shell({ term: 'xterm' }, done)],
            ['forward a port from here', (client) => client.forwardOut('127.0.0.1', 0, '127.0.0.1', 22, done)],
            ['forward a port from there', (client) => client.forwardIn('127.0.0.1', 0, done)],
            ['forward a socket', (client) => client.openssh_forwardOutStreamLocal('/tmp/evil.sock', done)],
            ['another subsystem', (client) => client.subsys('netconf', done)],
            ['write a file', withLibrary((sftp) => sftp.writeFile('/srv/exchange/evil.txt', 'evil', done))],
            ['append to a file', withLibrary((sftp) => sftp.appendFile(target, 'evil', done))],
            ['open a file for reading and writing', withLibrary((sftp) => sftp.open(target, 'r+', done))],
            ['delete a file', withLibrary((sftp) => sftp.unlink(target, done))],
            ['rename a file', withLibrary((sftp) => sftp.rename(target, `${target}.evil`, done))],
            [
                'rename a file the OpenSSH way',
                withLibrary((sftp) => sftp.ext_openssh_rename(target, `${target}.evil`, done)),
            ],
            ['make a directory', withLibrary((sftp) => sftp.mkdir('/srv/exchange/evil', done))],
            ['remove a directory', withLibrary((sftp) => sftp.rmdir('/srv/exchange/inbound/partner-b', done))],
            ['change a mode', withLibrary((sftp) => sftp.chmod(target, 0o777, done))],
            ['change times', withLibrary((sftp) => sftp.utimes(target, 1, 1, done))],
            ['make a link', withLibrary((sftp) => sftp.symlink('/outside', '/srv/exchange/evil-link', done))],
            ['make a hard link', withLibrary((sftp) => sftp.ext_openssh_hardlink(target, `${target}.evil`, done))],
            ['REMOVE as bytes', raw(packet(13, 1, target))],
            ['OPEN to truncate as bytes', raw(packet(3, 1, target, 0x1a, 0))],
            ['SETSTAT as bytes', raw(packet(9, 1, target, 0x04, 0o777))],
            ['a read and a REMOVE in one message', raw(Buffer.concat([packet(7, 1, target), packet(13, 2, target)]))],
        ];
        for (const [name, attempt] of attempts) {
            const client = await connectSsh('exchange', ssh, { kind: 'sftp' });
            const outcome = await new Promise<unknown>((resolve) => {
                client.once('error', resolve);
                setTimeout(() => resolve(new Error('nothing kept it from being sent')), 5_000).unref();
                try {
                    attempt(client, resolve);
                } catch (error) {
                    resolve(error);
                }
            });
            client.destroy();
            assert.ok(outcome instanceof WireGuardError, `${name}: ${String(outcome)}`);
        }
        // and the adapter's own work leaves everything as it was
        const adapter = await started();
        await rowsOf(adapter, '');
        await adapter.describe(undefined, undefined, noLimit);
        const file = await adapter.openFile({ container: 'root', name: 'outbound/report.log' });
        for await (const _ of file.stream) {
            // read to the end
        }
        assert.equal(await inContainer(FINGERPRINT_OF_TREE), before);
        assert.equal(await inContainer('ls /srv/exchange | grep -c evil || true'), '0');
    });
});
