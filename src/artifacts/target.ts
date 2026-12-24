import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { unlessAborted } from '../core/abort.ts';
import { PeriscopeError, toPeriscopeError } from '../core/errors.ts';

/** A file that goes out. Its content is opened anew for every attempt to write it. */
export interface OutgoingFile {
    /** Relative, separated by `/`. */
    path: string;
    size: number;
    /** The checksum the content must have, where it is known. */
    sha256?: string;
    open(signal: AbortSignal): Promise<Readable>;
}

export interface TargetLimits {
    files: number;
    fileBytes: number;
    totalBytes: number;
}

/** Where an export ended up. */
export type Destination = { artifact: { id: string; version: number; address: string } } | { directory: string };

export interface WriteOptions {
    signal: AbortSignal;
    /** Told how much of the file is out; starts again from 0 when the file is written again. */
    onBytes(bytes: number): void;
}

/** Where files go: a new version of an artifact, or a directory on this computer. */
export interface ArtifactTarget {
    /** Makes sure that the target takes files and holds none yet. */
    prepare(signal: AbortSignal): Promise<TargetLimits>;
    write(file: OutgoingFile, options: WriteOptions): Promise<void>;
    /** Declares the files complete. Nobody sees them as an artifact before. */
    complete(total: { files: number; bytes: number }, signal: AbortSignal): Promise<Destination>;
    /** Takes back what was written, as far as somebody could mistake it for a whole export. */
    discard(): Promise<void>;
}

/** All files are out, but nobody knows whether the target has declared them complete. */
export const unconfirmed = (reason: string): PeriscopeError =>
    new PeriscopeError(
        'unconfirmed',
        `All files were written, but ${reason}. The export may be complete: look at the artifact or directory before you export again`
    );

/** Whose turn it is while a file is copied: the source's, to deliver, or the target's, to take. */
export interface CopyObserver extends WriteOptions {
    onWaiting?(on: 'source' | 'target'): void;
}

const changed = ({ path }: OutgoingFile): PeriscopeError =>
    new PeriscopeError('precondition_failed', `'${path}' is not what it was when the export started; export it again`);

/** The content of a file on its way out: counted, held to its size and checksum. */
export class Copy {
    readonly stream: Readable;
    readonly #source: Readable;
    readonly #hash = createHash('sha256');
    #sha256: string | undefined;
    #failure: PeriscopeError | undefined;

    static async open(file: OutgoingFile, observer: CopyObserver): Promise<Copy> {
        const opening = file.open(observer.signal);
        try {
            return new Copy(await unlessAborted(opening, observer.signal), file, observer);
        } catch (error) {
            // what still opens after an abort has no taker
            void opening.then(
                (stream) => stream.destroy(),
                () => undefined
            );
            throw error;
        }
    }

    private constructor(source: Readable, file: OutgoingFile, observer: CopyObserver) {
        this.#source = source;
        this.stream = Readable.from(this.#chunks(file, observer), { objectMode: false });
        // both may still fail after the copy was given up, when nobody listens any more
        source.on('error', () => undefined);
        this.stream.on('error', () => undefined);
    }

    /** Set when the copy failed on the side of the source; writing it again to the target would not help. */
    get failure(): PeriscopeError | undefined {
        return this.#failure;
    }

    /** The checksum of the content; undefined as long as not all of it has been read. */
    get sha256(): string | undefined {
        return this.#sha256;
    }

    /**
     * The content, checked before its last chunk goes out: a file that is not what it should be never arrives whole,
     * and a target may answer as soon as it has the last byte.
     */
    async *#chunks(file: OutgoingFile, observer: CopyObserver): AsyncGenerator<Buffer> {
        const chunks = (this.#source as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
        let bytes = 0;
        let last: Buffer | undefined;
        for (;;) {
            observer.onWaiting?.('source');
            const next = await chunks.next().catch((error: unknown) => this.#fail(error));
            if (next.done) break;
            bytes += next.value.length;
            if (bytes > file.size) this.#fail(changed(file));
            this.#hash.update(next.value);
            if (last) {
                observer.onWaiting?.('target');
                yield last;
                observer.onBytes(bytes - next.value.length);
            }
            last = next.value;
        }
        const sha256 = this.#hash.digest('hex');
        if (bytes < file.size || (file.sha256 ?? sha256) !== sha256) this.#fail(changed(file));
        this.#sha256 = sha256;
        observer.onWaiting?.('target');
        if (last) yield last;
        observer.onBytes(bytes);
    }

    #fail(error: unknown): never {
        this.#failure = toPeriscopeError(error, 'source_error');
        throw this.#failure;
    }

    close(): void {
        this.stream.destroy();
        this.#source.destroy();
    }
}
