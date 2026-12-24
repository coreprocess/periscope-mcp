import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, afterEach, before, describe, it } from 'node:test';
import { DirectoryTarget } from '../../src/artifacts/directory.ts';
import { parseArtifactHosts, resolveArtifactLink } from '../../src/artifacts/hosts.ts';
import type { Destination, OutgoingFile } from '../../src/artifacts/target.ts';
import { UploadLink } from '../../src/artifacts/upload-link.ts';
import { PeriscopeError } from '../../src/core/errors.ts';
import { type LighttableMock, startLighttable, type UploadVersion } from '../helpers/lighttable.ts';

const signal = new AbortController().signal;
const ignore = { signal, onBytes: () => undefined };

/** A file that goes out in chunks of 64 KiB, and how often it was opened. */
const fileOf = (path: string, data: Buffer): OutgoingFile & { opened: number } => ({
    path,
    size: data.length,
    opened: 0,
    async open() {
        this.opened++;
        const chunks: Buffer[] = [];
        for (let i = 0; i < data.length; i += 65_536) chunks.push(data.subarray(i, i + 65_536));
        return Readable.from(chunks);
    },
});

describe('hosts of artifacts', () => {
    it('reads public addresses with and without an internal one', () => {
        const value =
            'https://a.example.com, https://b.example.com:8443=http://lighttable.svc.cluster.local:8080,http://localhost:3000,';
        assert.deepEqual(parseArtifactHosts(value), [
            { publicOrigin: 'https://a.example.com', origin: 'https://a.example.com' },
            { publicOrigin: 'https://b.example.com:8443', origin: 'http://lighttable.svc.cluster.local:8080' },
            { publicOrigin: 'http://localhost:3000', origin: 'http://localhost:3000' },
        ]);
        assert.deepEqual(parseArtifactHosts(''), []);
    });

    it('refuses everything that is not an origin', () => {
        for (const [value, reason] of [
            ['http://a.example.com', /must use https/],
            ['a.example.com', /not an address/],
            ['ftp://a.example.com', /not an address/],
            ['https://a.example.com/path', /not an address/],
            ['https://user:secret@a.example.com', /not an address/],
            ['https://a.example.com?x', /not an address/],
            ['https://a.example.com=', /not an address/],
            ['https://a.example.com=internal', /not an address/],
            ['https://a.example.com=http://b=http://c', /more than one/],
            ['https://a.example.com,https://A.example.com:443', /listed twice/],
        ] as const) {
            assert.throws(() => parseArtifactHosts(value), reason, value);
        }
    });

    it('takes only links of these hosts, and calls the internal address', () => {
        const hosts = parseArtifactHosts('https://a.example.com=http://internal:8080,https://b.example.com');
        const resolved = { origin: 'http://internal:8080', token: 'Abc123' };
        assert.deepEqual(resolveArtifactLink('https://a.example.com/l/Abc123', hosts), resolved);
        assert.deepEqual(resolveArtifactLink('https://A.EXAMPLE.com:443/l/Abc123/', hosts), resolved);
        assert.equal(resolveArtifactLink('https://b.example.com/l/Abc123', hosts).origin, 'https://b.example.com');
        for (const link of [
            'https://c.example.com/l/Abc123',
            'http://a.example.com/l/Abc123',
            'https://a.example.com:8443/l/Abc123',
            'http://internal:8080/l/Abc123',
            'https://a.example.com.evil.example/l/Abc123',
            'https://a.example.com@evil.example/l/Abc123',
            'https://user@a.example.com/l/Abc123',
            'https://a.example.com/l/Abc123?x=1',
            'https://a.example.com/l/Abc123#x',
            'https://a.example.com/l/Abc123/files/x',
            'https://a.example.com/x/../l/Abc123',
            'https://a.example.com/l/Abc-123',
            'https://a.example.com/l/',
            'https://a.example.com\\l\\Abc123',
            `https://a.example.com/l/${'A'.repeat(3000)}`,
            'Abc123',
        ]) {
            assert.throws(
                () => resolveArtifactLink(link, hosts),
                (error: unknown) =>
                    error instanceof PeriscopeError &&
                    error.code === 'invalid_argument' &&
                    !error.message.includes('Abc'),
                link
            );
        }
        assert.throws(() => resolveArtifactLink('https://c.example.com/l/Abc123', hosts), /https:\/\/a\.example\.com/);
    });
});

describe('upload links', () => {
    let lighttable: LighttableMock;
    before(async () => {
        lighttable = await startLighttable();
    });
    afterEach(() => {
        lighttable.fault = undefined;
        lighttable.requests.length = 0;
    });
    after(() => lighttable.stop());

    const targetOf = ({ link }: { link: string }, patienceMs?: number): UploadLink =>
        new UploadLink(resolveArtifactLink(link, parseArtifactHosts(lighttable.origin)), {
            pausesMs: [1, 1, 1],
            ...(patienceMs ? { patienceMs } : {}),
        });
    /** What a caller is told, which never contains the token. */
    const refusal = async (pending: Promise<unknown>, { token }: { token: string }): Promise<PeriscopeError> => {
        const error = await pending.then(
            () => assert.fail('succeeded'),
            (reason: unknown) => reason
        );
        assert.ok(error instanceof PeriscopeError, String(error));
        assert.ok(!`${error.stack}${JSON.stringify(error)}`.includes(token));
        assert.equal(error.cause, undefined);
        return error;
    };

    it('fills a version and completes it', async () => {
        const version = lighttable.upload();
        const target = targetOf(version);
        assert.deepEqual(await target.prepare(signal), {
            files: 1000,
            fileBytes: 500_000_000,
            totalBytes: 2_000_000_000,
        });
        const large = randomBytes(3_000_001);
        const seen: number[] = [];
        await target.write(fileOf('Übersicht 100 %?#.pdf', large), { signal, onBytes: (bytes) => seen.push(bytes) });
        await target.write(fileOf('sub/empty.txt', Buffer.alloc(0)), ignore);
        assert.deepEqual([...version.files.keys()], ['Übersicht 100 %?#.pdf', 'sub/empty.txt']);
        assert.ok(version.files.get('Übersicht 100 %?#.pdf')?.equals(large));
        assert.equal(seen.at(-1), large.length);
        assert.deepEqual(
            seen,
            [...seen].sort((a, b) => a - b)
        );
        assert.deepEqual(await target.complete({ files: 2, bytes: large.length }, signal), {
            artifact: { id: version.id, version: 1, address: `https://lighttable.example.com/a/${version.id}` },
        });
        assert.deepEqual(lighttable.requests, [
            'GET manifest.json',
            'PUT files/Übersicht 100 %?#.pdf',
            'PUT files/sub/empty.txt',
            'GET manifest.json',
            'POST complete',
        ]);
    });

    it('refuses a read link and an upload link that was used', async () => {
        await assert.rejects(targetOf({ link: lighttable.readLink() }).prepare(signal), /needs an upload link/);
        const used = lighttable.upload();
        used.files.set('a.txt', Buffer.from('a'));
        await assert.rejects(
            targetOf(used).prepare(signal),
            /already holds files.* new upload link made without keep_files/
        );
    });

    it('completes only a version that holds its own files and no others', async () => {
        const version = lighttable.upload();
        const [first, second] = [targetOf(version), targetOf(version)];
        await Promise.all([first.prepare(signal), second.prepare(signal)]);
        await first.write(fileOf('part-0000.parquet', Buffer.from('first')), ignore);
        await second.write(fileOf('part-0000.parquet', Buffer.from('other')), ignore);
        const total = { files: 1, bytes: 5 };
        const replaced = await refusal(first.complete(total, signal), version);
        assert.equal(replaced.code, 'artifact_error');
        assert.match(replaced.message, /something else used it at the same time.* new upload link/);

        await first.write(fileOf('part-0001.parquet', Buffer.from('more')), ignore);
        const added = await refusal(second.complete(total, signal), version);
        assert.match(added.message, /something else used it at the same time/);
        assert.equal(version.completed, undefined);
        assert.ok(!lighttable.requests.includes('POST complete'));

        // the same between comparing and completing
        const late = lighttable.upload();
        const target = targetOf(late);
        await target.write(fileOf('a.txt', Buffer.from('a')), ignore);
        lighttable.fault = (_method, path) => {
            if (path === 'complete') late.files.set('a.txt', Buffer.from('b'));
            return undefined;
        };
        const mixed = await refusal(target.complete({ files: 1, bytes: 1 }, signal), late);
        assert.match(mixed.message, /other files than you say/);
        assert.equal(late.completed, undefined);
    });

    it('repeats a completion whose answer was lost, and says so when none arrives', async () => {
        const complete = async (version: UploadVersion): Promise<Destination> => {
            const target = targetOf(version);
            await target.write(fileOf('a.txt', Buffer.from('a')), ignore);
            return target.complete({ files: 1, bytes: 1 }, signal);
        };
        const attempts = (): number => lighttable.requests.filter((request) => request === 'POST complete').length;
        const version = lighttable.upload();
        lighttable.fault = (_method, path) => (path === 'complete' && attempts() === 1 ? 'lose' : undefined);
        const done = await complete(version);
        assert.equal(attempts(), 2);
        assert.equal('artifact' in done && done.artifact.id, version.id);

        const silent = lighttable.upload();
        lighttable.fault = (_method, path) => (path === 'complete' ? 'lose' : undefined);
        const error = await refusal(complete(silent), silent);
        assert.equal(error.code, 'unconfirmed');
        assert.match(error.message, /tried 4 times: .*may be complete: look at the artifact/);
        assert.ok(silent.completed);

        // the link expires between the answer that was lost and the next attempt
        const expired = lighttable.upload();
        const before = attempts();
        lighttable.fault = (_method, path) => {
            if (path !== 'complete') return undefined;
            return attempts() === before + 1 ? 'lose' : { status: 404, message: 'The link has expired.' };
        };
        const open = await refusal(complete(expired), expired);
        assert.equal(open.code, 'unconfirmed');
        assert.match(open.message, /The link has expired/);
        assert.ok(expired.completed);
    });

    it('passes on why the service refuses, and does not ask again', async () => {
        const version = lighttable.upload({ file_bytes: 1000 });
        const target = targetOf(version);
        const unknown = { link: `${lighttable.origin}/l/Abc123`, token: 'Abc123' };
        const expired = await refusal(targetOf(unknown).prepare(signal), unknown);
        assert.equal(expired.code, 'artifact_error');
        assert.match(expired.message, /HTTP 404: The link is unknown or has expired\./);

        const large = await refusal(target.write(fileOf('large.bin', randomBytes(2_000_000)), ignore), version);
        assert.equal(large.code, 'too_large');
        assert.match(large.message, /HTTP 413: The file is larger than 1000 bytes\./);

        const mismatch = await refusal(target.complete({ files: 3, bytes: 5 }, signal), version);
        assert.match(mismatch.message, /HTTP 409: The version holds 0 files/);
        lighttable.requests.length = 0;

        for (const status of [400, 403, 409, 418]) {
            lighttable.fault = () => ({ status, message: `no\n\u0007way ${version.token} ${'x'.repeat(900)}` });
            const error = await refusal(target.write(fileOf('a.txt', Buffer.from('a')), ignore), version);
            assert.equal(error.code, 'artifact_error');
            assert.match(error.message, new RegExp(`HTTP ${status}: no way … x+…$`));
            assert.ok(error.message.length < 600);
        }
        assert.equal(lighttable.requests.length, 4);
    });

    it('follows no redirect', async () => {
        const version = lighttable.upload();
        for (const status of [301, 302, 307, 308]) {
            lighttable.fault = (_method, path) =>
                path === 'elsewhere' ? undefined : { status, headers: { location: `${version.link}/elsewhere` } };
            const error = await refusal(targetOf(version).prepare(signal), version);
            assert.match(error.message, /redirect/);
        }
        assert.deepEqual(new Set(lighttable.requests), new Set(['GET manifest.json']));
    });

    it('tries again while the service is not available, with the whole file each time', async () => {
        const version = lighttable.upload();
        const file = fileOf('a.bin', randomBytes(200_000));
        const faults = [{ status: 503 }, 'drop', { status: 429 }] as const;
        lighttable.fault = () => faults[lighttable.requests.length - 1];
        const seen: number[] = [];
        await targetOf(version).write(file, { signal, onBytes: (bytes) => seen.push(bytes) });
        assert.equal(lighttable.requests.length, 4);
        assert.equal(file.opened, 4);
        assert.equal(version.files.get('a.bin')?.length, 200_000);
        assert.equal(seen.at(-1), 200_000);
    });

    it('gives up after four attempts', async () => {
        const version = lighttable.upload();
        lighttable.fault = () => ({ status: 503, message: 'Restarting.' });
        const error = await refusal(targetOf(version).prepare(signal), version);
        assert.equal(error.code, 'artifact_error');
        assert.match(error.message, /not available, tried 4 times: HTTP 503: Restarting\./);
        assert.equal(lighttable.requests.length, 4);

        lighttable.fault = () => 'drop';
        assert.match((await refusal(targetOf(version).prepare(signal), version)).message, /tried 4 times/);

        lighttable.fault = () => 'hang';
        const hanging = targetOf(version, 50);
        const stalled = await refusal(hanging.write(fileOf('a.bin', randomBytes(5_000_000)), ignore), version);
        assert.match(stalled.message, /did not answer in time/);
    });

    it('does not blame the service for a source that is slow, changed or broken', async () => {
        const version = lighttable.upload();
        const slow: OutgoingFile = {
            path: 'slow.txt',
            size: 2,
            open: async () =>
                Readable.from(
                    (async function* () {
                        yield Buffer.from('a');
                        await new Promise((resolve) => setTimeout(resolve, 200));
                        yield Buffer.from('b');
                    })()
                ),
        };
        await targetOf(version, 50).write(slow, ignore);
        assert.equal(version.files.get('slow.txt')?.toString(), 'ab');

        lighttable.requests.length = 0;
        const data = randomBytes(100_000);
        const broken: OutgoingFile = {
            path: 'broken.bin',
            size: 100_000,
            open: async () =>
                Readable.from(
                    (async function* () {
                        yield data.subarray(0, 70_000);
                        throw new Error('connection to the source lost\nhost internal.example.com');
                    })()
                ),
        };
        for (const [file, code, reason] of [
            [broken, 'source_error', /^connection to the source lost$/],
            [{ ...fileOf('longer.bin', data), size: 99_999 }, 'precondition_failed', /not what it was/],
            [{ ...fileOf('shorter.bin', data), size: 100_001 }, 'precondition_failed', /not what it was/],
            [{ ...fileOf('other.bin', data), sha256: '0'.repeat(64) }, 'precondition_failed', /not what it was/],
        ] as const) {
            const failing = targetOf(version).write(file, ignore);
            await assert.rejects(failing, (error: unknown) => {
                assert.ok(error instanceof PeriscopeError);
                assert.equal(error.code, code, file.path);
                assert.match(error.message, reason);
                return true;
            });
            assert.equal(version.files.has(file.path), false, file.path);
        }
        assert.ok(lighttable.requests.length <= 4, 'none of them was sent twice');
    });

    it('checks what the service answers', async () => {
        const version = lighttable.upload();
        const target = targetOf(version);
        const file = fileOf('a.txt', Buffer.from('a'));
        lighttable.fault = () => ({ status: 201, body: JSON.stringify({ size: 1, sha256: '0'.repeat(64) }) });
        assert.match((await refusal(target.write(file, ignore), version)).message, /stored a file differently/);
        for (const body of [
            '',
            '<html>',
            '{}',
            '[]',
            '{"id":"a b","version":1,"address":"https://x","files":0,"bytes":0}',
        ]) {
            lighttable.fault = (_method, path) => (path === 'complete' ? { status: 200, body } : undefined);
            const error = await refusal(target.complete({ files: 0, bytes: 0 }, signal), version);
            assert.match(error.message, /does not understand/, body);
        }
        lighttable.fault = () => ({ status: 200, body: ' '.repeat(9_000_000) });
        assert.match((await refusal(target.prepare(signal), version)).message, /too long/);
    });

    it('stops at once when it is aborted, in a request, in a pause and while the source opens', async () => {
        const version = lighttable.upload();
        const reason = new PeriscopeError('cancelled', 'Export cancelled');
        const aborted = async (run: (signal: AbortSignal) => Promise<unknown>): Promise<void> => {
            const controller = new AbortController();
            const pending = run(controller.signal);
            setTimeout(() => controller.abort(reason), 50);
            const started = performance.now();
            await assert.rejects(pending, (error: unknown) => error === reason);
            assert.ok(performance.now() - started < 2_000);
        };
        const { origin, token } = { origin: lighttable.origin, token: version.token };
        lighttable.fault = () => 'hang';
        await aborted((abort) => targetOf(version).prepare(abort));
        await aborted((abort) =>
            targetOf(version).write(fileOf('a.bin', randomBytes(5_000_000)), {
                signal: abort,
                onBytes: () => undefined,
            })
        );
        lighttable.fault = () => ({ status: 503 });
        await aborted((abort) => new UploadLink({ origin, token }).prepare(abort));

        const opening = Promise.withResolvers<Readable>();
        await aborted((abort) =>
            targetOf(version).write(
                { path: 'late.txt', size: 1, open: () => opening.promise },
                { signal: abort, onBytes: () => undefined }
            )
        );
        const late = Readable.from([Buffer.from('a')]);
        opening.resolve(late);
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(late.destroyed, true, 'what the source still opens is closed');
    });
});

describe('directories', () => {
    let base: string;
    before(async () => {
        base = await mkdtemp(join(tmpdir(), 'periscope-directory-'));
    });
    after(() => rm(base, { recursive: true, force: true }));

    it('writes into a new or an empty directory, and into no other', async () => {
        const fresh = join(base, 'a', 'b');
        const target = new DirectoryTarget(fresh);
        await target.prepare();
        const data = randomBytes(200_000);
        await target.write(fileOf('data.bin', data), ignore);
        assert.deepEqual(await target.complete(), { directory: fresh });
        assert.ok((await readFile(join(fresh, 'data.bin'))).equals(data));

        await assert.rejects(new DirectoryTarget(fresh).prepare(), /is not empty/);
        await assert.rejects(new DirectoryTarget(join(fresh, 'data.bin')).prepare(), /is not a directory/);
        assert.throws(() => new DirectoryTarget('relative/path'), /absolute path/);
        const empty = join(base, 'empty');
        await mkdir(empty);
        await new DirectoryTarget(empty).prepare();
    });

    it('overwrites nothing and takes back only its own files', async () => {
        const directory = join(base, 'shared');
        const target = new DirectoryTarget(directory);
        await target.prepare();
        await target.write(fileOf('mine.txt', Buffer.from('mine')), ignore);
        await writeFile(join(directory, 'theirs.txt'), 'theirs');
        await assert.rejects(target.write(fileOf('theirs.txt', Buffer.from('mine')), ignore), { code: 'EEXIST' });
        await target.discard();
        assert.deepEqual(await readdir(directory), ['theirs.txt']);
        assert.equal(await readFile(join(directory, 'theirs.txt'), 'utf8'), 'theirs');

        const failing = new DirectoryTarget(join(base, 'failing'));
        await failing.prepare();
        const changed = { ...fileOf('a.txt', Buffer.from('abc')), size: 2 };
        await assert.rejects(failing.write(changed, ignore), { code: 'precondition_failed' });
        await failing.discard();
        assert.ok(!(await readdir(base)).includes('failing'));
    });
});
