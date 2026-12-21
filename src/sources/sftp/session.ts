import type { Duplex } from 'node:stream';
import type { Client } from 'ssh2';
import type { SftpSourceConfig } from '../../config/sources.ts';
import { PeriscopeError } from '../../core/errors.ts';
import {
    DirectoryUnreadableError,
    type EntryKind,
    type OpenTreeFile,
    type TreeEntry,
    type TreeSession,
    type TreeTarget,
} from '../filetree/session.ts';
import { connectSsh } from '../ssh/connection.ts';
import { type SftpAttributes, SftpSession, SftpStatusError } from './protocol.ts';

/** Bytes asked for per `READ`: what every server accepts. */
const READ_BYTES = 32 * 1024;
/** `READ` requests sent ahead of the one whose answer is awaited. */
const READ_AHEAD = 8;

const FILE_TYPE_MASK = 0o170000;
const KINDS: Record<number, EntryKind> = { 0o040000: 'directory', 0o100000: 'file', 0o120000: 'symlink' };

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** The text of a name the server sent, or undefined if its bytes are not UTF-8. */
const textOf = (bytes: Buffer): string | undefined => {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return undefined;
    }
};

const kindOf = (attributes: SftpAttributes): EntryKind =>
    attributes.permissions === undefined ? 'other' : (KINDS[attributes.permissions & FILE_TYPE_MASK] ?? 'other');

const modifiedOf = (attributes: SftpAttributes): number | undefined =>
    attributes.modified === undefined ? undefined : attributes.modified * 1000;

/** One SSH connection with one SFTP session, seen as a file tree under the configured root. */
export class SftpTreeSession implements TreeSession {
    readonly #client: Client;
    readonly #sftp: SftpSession;
    /** The root's canonical absolute path, without a trailing slash (empty for `/`). */
    readonly #root: string;
    #alive = true;

    private constructor(client: Client, sftp: SftpSession, root: string) {
        this.#client = client;
        this.#sftp = sftp;
        this.#root = root;
        client.once('close', () => {
            this.#alive = false;
        });
    }

    static async connect(config: SftpSourceConfig, signal: AbortSignal): Promise<SftpTreeSession> {
        const client = await connectSsh(config.name, config.ssh, { kind: 'sftp' }, signal);
        try {
            const channel = await new Promise<Duplex>((resolve, reject) => {
                client.subsys('sftp', (error, stream) => (error ? reject(error) : resolve(stream)));
            });
            const sftp = await SftpSession.start(config.name, channel);
            const root = textOf(await sftp.realpath(Buffer.from(config.root)));
            if (root === undefined || !root.startsWith('/')) {
                throw new PeriscopeError('source_error', 'The server did not resolve ROOT to an absolute path');
            }
            // a server resolves a path whose last part does not exist, too
            const kind = await sftp.lstat(Buffer.from(root)).then(kindOf, (error: unknown) => {
                if (error instanceof SftpStatusError && error.missing) return undefined;
                throw error;
            });
            if (kind !== 'directory') {
                throw new PeriscopeError('not_found', `ROOT '${config.root}' is not a directory at the server`);
            }
            return new SftpTreeSession(client, sftp, root.replace(/\/+$/, ''));
        } catch (error) {
            client.destroy();
            throw error;
        }
    }

    get alive(): boolean {
        return this.#alive;
    }

    #absolute(path: string): Buffer {
        return Buffer.from(path === '' ? this.#root || '/' : `${this.#root}/${path}`);
    }

    /**
     * Lists a directory that is not a link. A server may report a link to a directory as a directory; entering it
     * would follow the link unseen, so the directory itself is looked at first.
     */
    async *list(path: string): AsyncGenerator<TreeEntry[]> {
        const absolute = this.#absolute(path);
        const handle = await this.#directory(absolute).catch((error: unknown) => {
            if (error instanceof SftpStatusError && (error.missing || error.denied)) {
                throw new DirectoryUnreadableError(path, error.missing);
            }
            throw error;
        });
        try {
            for (let names = await this.#sftp.readdir(handle); names; names = await this.#sftp.readdir(handle)) {
                const entries: TreeEntry[] = [];
                for (const { name: bytes, attributes } of names) {
                    const name = textOf(bytes);
                    if (name === '.' || name === '..') continue;
                    entries.push({
                        name: name ?? bytes.toString('utf8'),
                        addressable: name !== undefined && !name.includes('/'),
                        kind: kindOf(attributes),
                        size: attributes.size ?? 0,
                        modified: modifiedOf(attributes),
                    });
                }
                yield entries;
            }
        } finally {
            await this.#sftp.close(handle).catch(() => undefined);
        }
    }

    async #directory(absolute: Buffer): Promise<Buffer> {
        if (kindOf(await this.#sftp.lstat(absolute)) !== 'directory') {
            throw new PeriscopeError('source_error', 'The server lists a link or a file as a directory');
        }
        return this.#sftp.opendir(absolute);
    }

    /**
     * Follows a path with the server's `REALPATH` and keeps the result only if it lies under the root and no part of
     * it below the root is a link: a server that does not resolve links gives no proof of where the path leads.
     */
    async follow(path: string): Promise<TreeTarget | undefined> {
        try {
            const real = textOf(await this.#sftp.realpath(this.#absolute(path)));
            if (real === undefined || (real !== (this.#root || '/') && !real.startsWith(`${this.#root}/`))) {
                return undefined;
            }
            const relative = real.slice(this.#root.length + 1);
            const segments = relative === '' ? [] : relative.split('/');
            // the root and every directory on the way down, the target last
            const parts = await Promise.all(
                Array.from({ length: segments.length + 1 }, (_, count) =>
                    this.#sftp.lstat(this.#absolute(segments.slice(0, count).join('/')))
                )
            );
            if (parts.some((attributes) => kindOf(attributes) === 'symlink')) return undefined;
            const attributes = parts.at(-1) as SftpAttributes;
            return {
                path: relative,
                kind: kindOf(attributes),
                size: attributes.size ?? 0,
                modified: modifiedOf(attributes),
            };
        } catch (error) {
            // a link to nowhere, a loop, a target the user may not see
            if (error instanceof SftpStatusError) return undefined;
            throw error;
        }
    }

    async open(path: string): Promise<OpenTreeFile> {
        const target = await this.follow(path);
        if (target?.kind !== 'file') throw new PeriscopeError('not_found', 'The file no longer exists at the source');
        const handle = await this.#sftp.open(this.#absolute(target.path));
        const attributes = await this.#sftp.fstat(handle).catch(async (error: unknown) => {
            await this.#sftp.close(handle).catch(() => undefined);
            throw error;
        });
        return {
            size: attributes.size ?? target.size,
            modified: modifiedOf(attributes) ?? target.modified,
            read: (offset, length) => this.#read(handle, offset, length),
            close: () => this.#sftp.close(handle),
        };
    }

    /** Reads a range with several requests under way, yielding the bytes in order. */
    async *#read(handle: Buffer, offset: number, length: number): AsyncGenerator<Buffer> {
        const end = offset + length;
        const ahead: { at: number; bytes: number; answer: Promise<Buffer | undefined> }[] = [];
        let next = offset;
        const ended = (): never => {
            throw new PeriscopeError('source_error', 'The file ended before the bytes it was listed with');
        };
        for (;;) {
            while (next < end && ahead.length < READ_AHEAD) {
                const bytes = Math.min(READ_BYTES, end - next);
                const answer = this.#sftp.read(handle, next, bytes);
                // awaited in order below; a failure of a later one must not go unhandled meanwhile
                answer.catch(() => undefined);
                ahead.push({ at: next, bytes, answer });
                next += bytes;
            }
            const request = ahead.shift();
            if (!request) return;
            let chunk = (await request.answer) ?? ended();
            yield chunk;
            // a server may answer with fewer bytes than asked for: the rest of this piece is read before the next
            for (let got = chunk.length; got < request.bytes; got += chunk.length) {
                if (chunk.length === 0) ended();
                chunk = (await this.#sftp.read(handle, request.at + got, request.bytes - got)) ?? ended();
                yield chunk;
            }
        }
    }

    destroy(): void {
        this.#alive = false;
        this.#client.destroy();
    }
}
