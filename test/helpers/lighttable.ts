import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A small Lighttable: the links for programs as Lighttable's `spec/links.md` describes them, in memory. A test makes
 * upload links and says with `fault` which requests go wrong.
 */

export interface UploadLimits {
    file_bytes: number;
    artifact_bytes: number;
    files: number;
}

/** What happens to a request instead of its answer. */
export type Fault =
    | { status: number; message?: string; headers?: Record<string, string>; body?: string }
    /** Closes the connection without an answer. */
    | 'drop'
    /** Neither reads nor answers. */
    | 'hang'
    /** Does what was asked for, and closes the connection instead of answering. */
    | 'lose';

export interface UploadVersion {
    link: string;
    token: string;
    id: string;
    files: Map<string, Buffer>;
    completed: Record<string, unknown> | undefined;
}

export interface LighttableMock {
    /** The address in links. */
    origin: string;
    /** `METHOD path` of every request, the path without the token. */
    requests: string[];
    fault: ((method: string, path: string) => Fault | undefined) | undefined;
    upload(limits?: Partial<UploadLimits>): UploadVersion;
    /** A read link of an empty artifact. */
    readLink(): string;
    stop(): Promise<void>;
}

const DEFAULT_LIMITS: UploadLimits = { file_bytes: 500_000_000, artifact_bytes: 2_000_000_000, files: 1000 };
const isPath = (path: string): boolean =>
    path !== '' && !/[\\\p{Cc}]/u.test(path) && path.split('/').every((part) => !['', '.', '..'].includes(part));

const sha256Of = (data: Buffer): string => createHash('sha256').update(data).digest('hex');

const digestOf = (files: Map<string, Buffer>): string =>
    sha256Of(Buffer.from([...files].map(([name, data]) => `${name}\n${sha256Of(data)}\n`).join('')));

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
};

export const startLighttable = async (): Promise<LighttableMock> => {
    const uploads = new Map<string, UploadVersion & { limits: UploadLimits }>();
    const readTokens = new Set<string>();
    const newToken = (): string => randomBytes(24).toString('hex');

    const send = (res: ServerResponse, status: number, body?: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    const refuse = (res: ServerResponse, status: number, message: string): void =>
        send(res, status, { error: { type: 'invalid_request_error', message } });

    const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        const [, l, token = '', ...rest] = (req.url ?? '').split('/');
        const method = req.method ?? '';
        const path = rest.map(decodeURIComponent).join('/');
        mock.requests.push(`${method} ${path}`);
        const fault = mock.fault?.(method, path);
        if (fault === 'hang') return;
        if (fault === 'drop') {
            req.socket.destroy();
            return;
        }
        if (fault === 'lose') res.end = () => res.destroy();
        else if (fault) {
            res.writeHead(fault.status, { 'content-type': 'application/json', ...fault.headers });
            res.end(fault.body ?? JSON.stringify({ error: { type: 'api_error', message: fault.message ?? 'fault' } }));
            return;
        }
        if (l === 'l' && readTokens.has(token) && method === 'GET' && path === 'manifest.json') {
            send(res, 200, {
                id: 'art_read',
                title: 'Read',
                version: 1,
                expires_at: '2027-01-01T00:00:00Z',
                files: [],
            });
            return;
        }
        const version = l === 'l' ? uploads.get(token) : undefined;
        if (!version) {
            refuse(res, 404, 'The link is unknown or has expired.');
            return;
        }
        const { files, limits } = version;
        const total = (): number => [...files.values()].reduce((sum, file) => sum + file.length, 0);
        if (method === 'GET' && path === 'manifest.json') {
            send(res, 200, {
                files: [...files].map(([name, data]) => ({ path: name, size: data.length, sha256: sha256Of(data) })),
                keep_files: false,
                digest: digestOf(files),
                limits,
            });
        } else if (method === 'PUT' && path.startsWith('files/')) {
            const name = path.slice('files/'.length);
            if (!isPath(name)) return refuse(res, 400, 'The path of a file is relative.');
            if (version.completed) return refuse(res, 409, 'The version is complete already.');
            if (Number(req.headers['content-length'] ?? 0) > limits.file_bytes) {
                return refuse(res, 413, `The file is larger than ${limits.file_bytes} bytes.`);
            }
            const data = await readBody(req);
            files.set(name, data);
            if (total() > limits.artifact_bytes || files.size > limits.files) {
                files.delete(name);
                return refuse(res, 413, 'The artifact is too large.');
            }
            send(res, 201, {
                path: name,
                size: data.length,
                media_type: 'application/octet-stream',
                sha256: sha256Of(data),
            });
        } else if (method === 'POST' && path === 'complete') {
            const said = JSON.parse((await readBody(req)).toString() || '{}') as {
                files?: number;
                bytes?: number;
                digest?: string;
            };
            if (!version.completed) {
                if (said.digest !== undefined && said.digest !== digestOf(files)) {
                    return refuse(res, 409, 'The version holds other files than you say.');
                }
                if ((said.files ?? files.size) !== files.size || (said.bytes ?? total()) !== total()) {
                    return refuse(res, 409, `The version holds ${files.size} files with ${total()} bytes.`);
                }
                version.completed = {
                    id: version.id,
                    title: 'Export',
                    version: 1,
                    address: `https://lighttable.example.com/a/${version.id}`,
                    files: files.size,
                    bytes: total(),
                };
            }
            send(res, 200, version.completed);
        } else {
            refuse(res, 404, 'There is no such address.');
        }
    };
    const server: Server = createServer((req, res) => {
        handle(req, res).catch(() => res.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const mock: LighttableMock = {
        origin,
        requests: [],
        fault: undefined,
        upload(limits = {}) {
            const token = newToken();
            const version = {
                link: `${origin}/l/${token}`,
                token,
                id: `art_${token.slice(0, 12)}`,
                files: new Map<string, Buffer>(),
                completed: undefined,
                limits: { ...DEFAULT_LIMITS, ...limits },
            };
            uploads.set(token, version);
            return version;
        },
        readLink() {
            const token = newToken();
            readTokens.add(token);
            return `${origin}/l/${token}`;
        },
        stop: () =>
            new Promise((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
    return mock;
};
