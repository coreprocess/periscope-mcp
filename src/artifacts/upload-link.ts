import { setTimeout as sleep } from 'node:timers/promises';
import { type Dispatcher, request } from 'undici';
import { z } from 'zod';
import { unlessAborted } from '../core/abort.ts';
import { PeriscopeError } from '../core/errors.ts';
import type { ArtifactLink } from './hosts.ts';
import {
    type ArtifactTarget,
    Copy,
    type Destination,
    type OutgoingFile,
    type TargetLimits,
    unconfirmed,
} from './target.ts';

/** The pauses before the second, third and fourth attempt. */
const PAUSES_MS = [1_000, 4_000, 10_000];
/** How long the service may neither take bytes nor answer. */
const PATIENCE_MS = 60_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const MAX_MESSAGE_CHARS = 500;

const count = z.number().int().nonnegative();
const manifestSchema = z.object({
    files: z.array(z.object({ path: z.string(), sha256: z.string() })),
    digest: z.string().optional(),
    limits: z.object({ file_bytes: count, artifact_bytes: count, files: count }).optional(),
});
const uploadedSchema = z.object({ size: count, sha256: z.string() });
const completedSchema = z.object({
    id: z.string().regex(/^[\w-]{1,100}$/),
    version: z.number().int().positive(),
    address: z.url({ protocol: /^https?$/ }).max(2048),
    files: count,
    bytes: count,
});
const errorSchema = z.object({ error: z.object({ message: z.string() }) });

/** The service is not available at the moment; the same request may succeed after a pause. */
class Unavailable extends Error {}

interface LinkRequest<T> {
    method: 'GET' | 'PUT' | 'POST';
    path: string;
    /** The one status that means success. */
    success: number;
    answer: z.ZodType<T>;
    json?: unknown;
    /** Whether giving up leaves open if the service has done what it was asked for. */
    mayBeDone?: boolean;
    /** What the service holds against the caller's file; opened anew for every attempt. */
    upload?: { file: OutgoingFile; onBytes(bytes: number): void };
}

const failed = (message: string): PeriscopeError => new PeriscopeError('artifact_error', message);

/** Why a request got no answer. Never the message of the client library, which may name the internal address. */
const networkReason = (error: unknown): string => {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'no connection';
};

const readAnswer = async (body: Dispatcher.ResponseData['body']): Promise<string> => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of body as AsyncIterable<Buffer>) {
        bytes += chunk.length;
        if (bytes > MAX_ANSWER_BYTES) throw failed('The artifact service sent an answer that is too long');
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
};

const parseJson = <T>(text: string, schema: z.ZodType<T>): T | undefined => {
    try {
        return schema.safeParse(JSON.parse(text)).data;
    } catch {
        return undefined;
    }
};

/**
 * A new version of an artifact, filled through an upload link. The link is all Periscope has: it does not sign in, it
 * follows no redirect, and it never shows the link to anybody.
 */
export class UploadLink implements ArtifactTarget {
    readonly #link: ArtifactLink;
    readonly #pauses: number[];
    readonly #patience: number;
    /** The checksum of every file this export has written, by path. */
    readonly #written = new Map<string, string>();

    constructor(link: ArtifactLink, options: { pausesMs?: number[]; patienceMs?: number } = {}) {
        this.#link = link;
        this.#pauses = options.pausesMs ?? PAUSES_MS;
        this.#patience = options.patienceMs ?? PATIENCE_MS;
    }

    async prepare(signal: AbortSignal): Promise<TargetLimits> {
        const { files, limits } = await this.#manifest(signal);
        if (!limits) throw failed('link is a link for reading; an export needs an upload link');
        if (files.length > 0) {
            throw failed(
                'The upload link already holds files: it was used before, or made with keep_files. ' +
                    'Every export needs a new upload link made without keep_files'
            );
        }
        return { files: limits.files, fileBytes: limits.file_bytes, totalBytes: limits.artifact_bytes };
    }

    async write(file: OutgoingFile, options: { signal: AbortSignal; onBytes(bytes: number): void }): Promise<void> {
        const path = `files/${file.path.split('/').map(encodeURIComponent).join('/')}`;
        const { sha256 } = await this.#send(
            {
                method: 'PUT',
                path,
                success: 201,
                answer: uploadedSchema,
                upload: { file, onBytes: options.onBytes },
            },
            options.signal
        );
        this.#written.set(file.path, sha256.toLowerCase());
    }

    async complete(total: { files: number; bytes: number }, signal: AbortSignal): Promise<Destination> {
        const digest = await this.#checkFiles(signal);
        const { id, version, address } = await this.#send(
            {
                method: 'POST',
                path: 'complete',
                success: 200,
                answer: completedSchema,
                // the service compares the digest: what anybody else sends from now on is refused
                json: { ...total, digest },
                mayBeDone: true,
            },
            signal
        );
        return { artifact: { id, version, address } };
    }

    #manifest(signal: AbortSignal): Promise<z.infer<typeof manifestSchema>> {
        return this.#send({ method: 'GET', path: 'manifest.json', success: 200, answer: manifestSchema }, signal);
    }

    /** The version must hold the files of this export and no others: somebody else may have used the link as well. */
    async #checkFiles(signal: AbortSignal): Promise<string | undefined> {
        const { files, digest } = await this.#manifest(signal);
        const isOwn = files.every(({ path, sha256 }) => this.#written.get(path) === sha256.toLowerCase());
        if (isOwn && files.length === this.#written.size) return digest;
        throw failed(
            'The upload link holds other files than this export has uploaded: something else used it at the same time. ' +
                'Export again with a new upload link that nothing else uses'
        );
    }

    async discard(): Promise<void> {
        // nobody sees a version that was never completed, and the service clears it away
    }

    /**
     * Sends a request, and again after a pause as long as the service is not available. An attempt without an answer may
     * have done what was asked; a refusal of a later one, such as of a link that has expired meanwhile, does not say that
     * it has not.
     */
    async #send<T>(linkRequest: LinkRequest<T>, signal: AbortSignal): Promise<T> {
        for (let attempt = 0; ; attempt++) {
            try {
                return await this.#attempt(linkRequest, signal);
            } catch (error) {
                if (!(error instanceof Unavailable)) {
                    if (attempt === 0 || !linkRequest.mayBeDone || !(error instanceof PeriscopeError)) throw error;
                    throw unconfirmed(`the artifact service did not answer at first, and then: ${error.message}`);
                }
                const pause = this.#pauses[attempt];
                if (pause === undefined) {
                    const tried = `tried ${attempt + 1} times: ${error.message}`;
                    throw linkRequest.mayBeDone
                        ? unconfirmed(`the artifact service did not confirm the new version, ${tried}`)
                        : failed(`The artifact service is not available, ${tried}. Export again later`);
                }
                await unlessAborted(sleep(pause), signal);
            }
        }
    }

    async #attempt<T>({ upload, ...linkRequest }: LinkRequest<T>, signal: AbortSignal): Promise<T> {
        const stalled = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const onWaiting = (on: 'source' | 'target'): void => {
            clearTimeout(timer);
            if (on === 'target') timer = setTimeout(() => stalled.abort(), this.#patience);
        };
        let copy: Copy | undefined;
        try {
            if (upload) copy = await Copy.open(upload.file, { signal, onBytes: upload.onBytes, onWaiting });
            onWaiting('target');
            const { statusCode, body } = await request(
                `${this.#link.origin}/l/${this.#link.token}/${linkRequest.path}`,
                {
                    method: linkRequest.method,
                    headers: {
                        accept: 'application/json',
                        ...(upload ? { 'content-length': String(upload.file.size) } : {}),
                        ...(linkRequest.json ? { 'content-type': 'application/json' } : {}),
                    },
                    body: copy?.stream ?? (linkRequest.json ? JSON.stringify(linkRequest.json) : null),
                    signal: AbortSignal.any([signal, stalled.signal]),
                    // the clock above knows whom a request waits for, the timeouts of the client do not
                    headersTimeout: 0,
                    bodyTimeout: 0,
                }
            );
            // an answer before the whole file is out: the rest of the file has no taker
            onWaiting('target');
            const answer = this.#accept(linkRequest, statusCode, await readAnswer(body));
            if (copy) this.#compare(copy, answer);
            return answer;
        } catch (error) {
            if (signal.aborted) throw signal.reason;
            if (copy?.failure) throw copy.failure;
            if (stalled.signal.aborted) throw new Unavailable('it did not answer in time');
            if (error instanceof PeriscopeError || error instanceof Unavailable) throw error;
            throw new Unavailable(networkReason(error));
        } finally {
            clearTimeout(timer);
            copy?.close();
        }
    }

    #accept<T>({ success, answer }: Pick<LinkRequest<T>, 'success' | 'answer'>, status: number, text: string): T {
        if (status === success) {
            const parsed = parseJson(text, answer);
            if (parsed === undefined) throw failed('The artifact service sent an answer Periscope does not understand');
            return parsed;
        }
        if (status >= 300 && status < 400) {
            throw failed('The artifact service answered with a redirect, which Periscope does not follow');
        }
        const said = parseJson(text, errorSchema)?.error.message;
        const reason = `HTTP ${status}${said ? `: ${this.#plain(said)}` : ''}`;
        if (status === 429 || status >= 500) throw new Unavailable(reason);
        if (status === 413) throw new PeriscopeError('too_large', `The artifact service refused, ${reason}`);
        throw failed(`The artifact service refused, ${reason}`);
    }

    /** What the service says it stored must be what Periscope sent. */
    #compare(copy: Copy, answer: unknown): void {
        const stored = uploadedSchema.parse(answer);
        if (copy.sha256 === undefined || stored.sha256.toLowerCase() !== copy.sha256) {
            throw failed('The artifact service stored a file differently than Periscope sent it');
        }
    }

    /** A message of the service as one line of plain text, shortened, and without the token. */
    #plain(message: string): string {
        const line = message
            .replaceAll(this.#link.token, '…')
            .replace(/[\p{C}\s]+/gu, ' ')
            .trim();
        return line.length > MAX_MESSAGE_CHARS ? `${line.slice(0, MAX_MESSAGE_CHARS - 1)}…` : line;
    }
}
