import { mkdir, open, readdir, rm, rmdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PeriscopeError } from '../core/errors.ts';
import { type ArtifactTarget, Copy, type Destination, type OutgoingFile, type TargetLimits } from './target.ts';

const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

/** A directory on this computer, for a server started locally (stdio). It never overwrites anything. */
export class DirectoryTarget implements ArtifactTarget {
    readonly #directory: string;
    readonly #written: string[] = [];
    #created = false;

    constructor(directory: string) {
        if (!isAbsolute(directory)) {
            throw new PeriscopeError('invalid_argument', 'directory must be an absolute path on this computer');
        }
        this.#directory = directory;
    }

    async prepare(): Promise<TargetLimits> {
        const entries = await readdir(this.#directory).catch((error: unknown) => {
            if (codeOf(error) === 'ENOENT') return undefined;
            if (codeOf(error) === 'ENOTDIR') {
                throw new PeriscopeError('invalid_argument', `'${this.#directory}' is not a directory`);
            }
            throw error;
        });
        if (entries && entries.length > 0) {
            throw new PeriscopeError(
                'invalid_argument',
                `'${this.#directory}' is not empty; name a directory that is empty or does not exist yet`
            );
        }
        this.#created = (await mkdir(this.#directory, { recursive: true })) !== undefined;
        return { files: Infinity, fileBytes: Infinity, totalBytes: Infinity };
    }

    async write(file: OutgoingFile, options: { signal: AbortSignal; onBytes(bytes: number): void }): Promise<void> {
        const copy = await Copy.open(file, options);
        try {
            const path = join(this.#directory, file.path);
            const handle = await open(path, 'wx');
            this.#written.push(path);
            await pipeline(copy.stream, handle.createWriteStream(), { signal: options.signal });
        } catch (error) {
            if (options.signal.aborted) throw options.signal.reason;
            throw copy.failure ?? error;
        } finally {
            copy.close();
        }
    }

    async complete(): Promise<Destination> {
        return { directory: this.#directory };
    }

    async discard(): Promise<void> {
        for (const path of this.#written) await rm(path, { force: true });
        // left as it is when somebody else has put a file there in the meantime
        if (this.#created) await rmdir(this.#directory).catch(() => undefined);
    }
}
