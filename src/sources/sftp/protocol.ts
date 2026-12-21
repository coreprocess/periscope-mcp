import type { Duplex } from 'node:stream';
import { PeriscopeError, WireGuardError } from '../../core/errors.ts';

/**
 * A client for the reading part of SFTP version 3 (draft-ietf-secsh-filexfer-02), and nothing else: it can list
 * directories, read attributes, resolve paths and read files. There is no code here that builds a request to write,
 * create, remove, rename, link or change attributes, and `writeSftpPacket`, the one place a request leaves through,
 * refuses every packet that is not one of the reads (concept §7.1 A).
 */

const INIT = 1;
const OPEN = 3;
const CLOSE = 4;
const READ = 5;
const LSTAT = 7;
const FSTAT = 8;
const OPENDIR = 11;
const READDIR = 12;
const REALPATH = 16;

const VERSION = 2;
const STATUS = 101;
const HANDLE = 102;
const DATA = 103;
const NAME = 104;
const ATTRS = 105;

const STATUS_OK = 0;
const STATUS_EOF = 1;
const STATUS_NO_SUCH_FILE = 2;
const STATUS_PERMISSION_DENIED = 3;

/** `SSH_FXF_READ`: the only way this client opens a file. */
const OPEN_FOR_READING = 1;
const PROTOCOL_VERSION = 3;

const ATTR_SIZE = 0x1;
const ATTR_UIDGID = 0x2;
const ATTR_PERMISSIONS = 0x4;
const ATTR_ACMODTIME = 0x8;
const ATTR_EXTENDED = 0x80000000;

/** Requests that carry one string after the id (a path or a handle) and nothing more. */
const ONE_STRING_REQUESTS = new Set([CLOSE, LSTAT, FSTAT, OPENDIR, READDIR, REALPATH]);
/** No request of this client comes near this size; a larger one is not one of its own. */
const MAX_REQUEST_BYTES = 64 * 1024;
/** The largest answer accepted. Servers send far less (OpenSSH at most 256 KiB). */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Whether a complete packet (length prefix included) is one this client may send: `INIT` for version 3, or one of
 * the reading requests in exactly its form. `OPEN` must ask for reading only and carry no attributes.
 */
export const isAllowedSftpPacket = (packet: Buffer): boolean => {
    if (packet.length < 5 || packet.length > MAX_REQUEST_BYTES || packet.readUInt32BE(0) !== packet.length - 4) {
        return false;
    }
    const type = packet.readUInt8(4);
    if (type === INIT) return packet.length === 9 && packet.readUInt32BE(5) === PROTOCOL_VERSION;
    // every other request: a request id, then a string
    if (packet.length < 13) return false;
    const afterString = 13 + packet.readUInt32BE(9);
    if (afterString > packet.length) return false;
    if (ONE_STRING_REQUESTS.has(type)) return afterString === packet.length;
    if (type === READ) return afterString + 12 === packet.length;
    if (type === OPEN) {
        return (
            afterString + 8 === packet.length &&
            packet.readUInt32BE(afterString) === OPEN_FOR_READING &&
            packet.readUInt32BE(afterString + 4) === 0
        );
    }
    return false;
};

/** Sends one packet to the server, or throws if it is not a read. Every request goes through here. */
export const writeSftpPacket = (source: string, stream: Duplex, packet: Buffer): void => {
    if (!isAllowedSftpPacket(packet)) {
        throw new WireGuardError(source, `SFTP packet type ${packet.length > 4 ? packet.readUInt8(4) : 'unknown'}`);
    }
    stream.write(packet);
};

export interface SftpAttributes {
    size: number | undefined;
    permissions: number | undefined;
    /** Seconds since the epoch. */
    modified: number | undefined;
}

export interface SftpName {
    /** The name as the server sent it: bytes, in whatever encoding the server's file system has. */
    name: Buffer;
    attributes: SftpAttributes;
}

/** The server refused a request. */
export class SftpStatusError extends PeriscopeError {
    readonly status: number;

    constructor(status: number, message: string) {
        const code = status === STATUS_NO_SUCH_FILE ? 'not_found' : 'source_error';
        const text =
            status === STATUS_NO_SUCH_FILE
                ? 'No such file or directory'
                : status === STATUS_PERMISSION_DENIED
                  ? 'Permission denied'
                  : message || `SFTP status ${status}`;
        super(code, text);
        this.status = status;
    }

    get missing(): boolean {
        return this.status === STATUS_NO_SUCH_FILE;
    }

    get denied(): boolean {
        return this.status === STATUS_PERMISSION_DENIED;
    }
}

/** A cursor over the fields of a packet. Reading past the end throws, which fails the session. */
class Reader {
    readonly #buffer: Buffer;
    #position: number;

    constructor(buffer: Buffer, position: number) {
        this.#buffer = buffer;
        this.#position = position;
    }

    get remaining(): number {
        return this.#buffer.length - this.#position;
    }

    uint32(): number {
        const value = this.#buffer.readUInt32BE(this.#position);
        this.#position += 4;
        return value;
    }

    uint64(): number {
        const value = this.#buffer.readBigUInt64BE(this.#position);
        this.#position += 8;
        return Number(value);
    }

    string(): Buffer {
        const length = this.uint32();
        if (length > this.remaining) throw new RangeError('SFTP string exceeds its packet');
        const value = this.#buffer.subarray(this.#position, this.#position + length);
        this.#position += length;
        return value;
    }

    attributes(): SftpAttributes {
        const flags = this.uint32();
        const size = flags & ATTR_SIZE ? this.uint64() : undefined;
        if (flags & ATTR_UIDGID) this.#position += 8;
        const permissions = flags & ATTR_PERMISSIONS ? this.uint32() : undefined;
        let modified: number | undefined;
        if (flags & ATTR_ACMODTIME) {
            this.#position += 4;
            modified = this.uint32();
        }
        if (flags & ATTR_EXTENDED) {
            for (let count = this.uint32(); count > 0; count--) {
                this.string();
                this.string();
            }
        }
        return { size, permissions, modified };
    }
}

interface Response {
    type: number;
    fields: Reader;
}

interface Waiting {
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
}

const packetOf = (type: number, ...fields: (number | bigint | Buffer)[]): Buffer => {
    const parts: Buffer[] = [];
    for (const field of fields) {
        const number = Buffer.alloc(typeof field === 'bigint' ? 8 : 4);
        if (typeof field === 'number') number.writeUInt32BE(field);
        else if (typeof field === 'bigint') number.writeBigUInt64BE(field);
        else number.writeUInt32BE(field.length);
        parts.push(number);
        if (Buffer.isBuffer(field)) parts.push(field);
    }
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length + 1);
    head.writeUInt8(type, 4);
    return Buffer.concat([head, body]);
};

/** One SFTP session on an open `sftp` subsystem channel. Requests may overlap; answers are matched by id. */
export class SftpSession {
    readonly #source: string;
    readonly #stream: Duplex;
    readonly #pending = new Map<number, Waiting>();
    #received: Buffer = Buffer.alloc(0);
    #nextId = 0;
    #failure: Error | undefined;
    /** Whoever waits for the server's `VERSION`, the one answer without a request id. */
    #version: Waiting | undefined;

    private constructor(source: string, stream: Duplex) {
        this.#source = source;
        this.#stream = stream;
        stream.on('data', (chunk: Buffer) => this.#receive(chunk));
        stream.on('error', (error: Error) => this.#fail(error));
        stream.on('close', () => this.#fail(new PeriscopeError('source_error', 'The SFTP connection was closed')));
    }

    /** Starts a session: the client names version 3, and the server answers with the version it speaks. */
    static async start(source: string, stream: Duplex): Promise<SftpSession> {
        const session = new SftpSession(source, stream);
        const answer = new Promise<Response>((resolve, reject) => {
            session.#version = { resolve, reject };
        });
        writeSftpPacket(source, stream, packetOf(INIT, PROTOCOL_VERSION));
        const version = (await answer).fields.uint32();
        if (version !== PROTOCOL_VERSION) {
            throw new PeriscopeError('source_error', `The server speaks SFTP version ${version}; version 3 is needed`);
        }
        return session;
    }

    #fail(error: Error): void {
        if (this.#failure) return;
        this.#failure = error;
        this.#version?.reject(error);
        for (const { reject } of this.#pending.values()) reject(error);
        this.#pending.clear();
        this.#stream.destroy();
    }

    #receive(chunk: Buffer): void {
        this.#received = this.#received.length === 0 ? chunk : Buffer.concat([this.#received, chunk]);
        try {
            while (this.#received.length >= 5) {
                const length = this.#received.readUInt32BE(0);
                if (length < 1 || length > MAX_RESPONSE_BYTES) throw new RangeError(`SFTP packet of ${length} bytes`);
                if (this.#received.length < 4 + length) return;
                const packet = this.#received.subarray(0, 4 + length);
                this.#received = this.#received.subarray(4 + length);
                this.#dispatch(packet);
            }
        } catch (error) {
            this.#fail(
                new PeriscopeError('source_error', 'The server sent an SFTP answer that cannot be read', undefined, {
                    cause: error,
                })
            );
        }
    }

    #dispatch(packet: Buffer): void {
        const type = packet.readUInt8(4);
        if (type === VERSION) {
            this.#version?.resolve({ type, fields: new Reader(packet, 5) });
            this.#version = undefined;
            return;
        }
        const fields = new Reader(packet, 5);
        const id = fields.uint32();
        const waiting = this.#pending.get(id);
        if (!waiting) return;
        this.#pending.delete(id);
        waiting.resolve({ type, fields });
    }

    /**
     * Sends a request and returns its answer of the `expected` type, or undefined when the server reports the end of
     * a file or directory. Any other status is an error; a request that expects `STATUS` succeeds on `OK`.
     */
    async #request(
        type: number,
        fields: (number | bigint | Buffer)[],
        expected: number
    ): Promise<Response | undefined> {
        if (this.#failure) throw this.#failure;
        const id = this.#nextId;
        this.#nextId = (this.#nextId + 1) >>> 0;
        const answer = new Promise<Response>((resolve, reject) => this.#pending.set(id, { resolve, reject }));
        try {
            writeSftpPacket(this.#source, this.#stream, packetOf(type, id, ...fields));
        } catch (error) {
            this.#pending.delete(id);
            throw error;
        }
        const response = await answer;
        if (response.type !== STATUS) {
            if (response.type === expected) return response;
            throw new PeriscopeError('source_error', `Unexpected SFTP answer of type ${response.type}`);
        }
        const status = response.fields.uint32();
        if (status === STATUS_EOF) return undefined;
        if (status === STATUS_OK && expected === STATUS) return response;
        const message = response.fields.remaining >= 4 ? response.fields.string().toString('utf8') : '';
        throw new SftpStatusError(status, message);
    }

    async #expect(type: number, fields: (number | bigint | Buffer)[], expected: number): Promise<Response> {
        const response = await this.#request(type, fields, expected);
        if (!response) throw new SftpStatusError(STATUS_EOF, 'Unexpected end of file');
        return response;
    }

    /** The canonical absolute path of a path. An OpenSSH server resolves symbolic links in it. */
    async realpath(path: Buffer): Promise<Buffer> {
        const { fields } = await this.#expect(REALPATH, [path], NAME);
        if (fields.uint32() !== 1) throw new PeriscopeError('source_error', 'REALPATH did not return one name');
        return Buffer.from(fields.string());
    }

    /** Attributes of a path itself: a symbolic link is reported as one. */
    async lstat(path: Buffer): Promise<SftpAttributes> {
        return (await this.#expect(LSTAT, [path], ATTRS)).fields.attributes();
    }

    async opendir(path: Buffer): Promise<Buffer> {
        return Buffer.from((await this.#expect(OPENDIR, [path], HANDLE)).fields.string());
    }

    /** The next entries of an open directory, or undefined at its end. */
    async readdir(handle: Buffer): Promise<SftpName[] | undefined> {
        const response = await this.#request(READDIR, [handle], NAME);
        if (!response) return undefined;
        const names: SftpName[] = [];
        for (let count = response.fields.uint32(); count > 0; count--) {
            const name = Buffer.from(response.fields.string());
            response.fields.string();
            names.push({ name, attributes: response.fields.attributes() });
        }
        return names;
    }

    /** Opens a file for reading. */
    async open(path: Buffer): Promise<Buffer> {
        return Buffer.from((await this.#expect(OPEN, [path, OPEN_FOR_READING, 0], HANDLE)).fields.string());
    }

    async fstat(handle: Buffer): Promise<SftpAttributes> {
        return (await this.#expect(FSTAT, [handle], ATTRS)).fields.attributes();
    }

    /** Up to `length` bytes at `offset`; fewer if the server sends less, undefined at the end of the file. */
    async read(handle: Buffer, offset: number, length: number): Promise<Buffer | undefined> {
        const response = await this.#request(READ, [handle, BigInt(offset), length], DATA);
        return response ? Buffer.from(response.fields.string()) : undefined;
    }

    /** Closes a file or directory handle. */
    async close(handle: Buffer): Promise<void> {
        await this.#request(CLOSE, [handle], STATUS);
    }
}
