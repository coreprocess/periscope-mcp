import type { Logger } from 'pino';
import type { SftpSourceConfig } from '../../config/sources.ts';
import type {
    ExecutionContext,
    FileContent,
    FileProvider,
    FileReference,
    PreparedQuery,
    ResultStream,
    SourceAdapter,
    SourceInfo,
} from '../adapter.ts';
import { SessionPool } from '../filetree/pool.ts';
import { FileTree } from '../filetree/tree.ts';
import { SftpTreeSession } from './session.ts';

/** Connections to the server at a time; further queries and file reads wait for one. */
const MAX_CONNECTIONS = 4;
const INIT_TIMEOUT_MS = 30_000;

/**
 * A directory tree on an SFTP server: listings as results, contents referenced in place and read on demand. Only
 * the `sftp` subsystem is opened, and the SFTP client can only read (concept §7.1 A).
 */
export class SftpAdapter implements SourceAdapter, FileProvider {
    readonly config: SftpSourceConfig;
    readonly #pool: SessionPool;
    readonly #tree: FileTree;

    constructor(config: SftpSourceConfig) {
        this.config = config;
        this.#pool = new SessionPool((signal) => SftpTreeSession.connect(config, signal), MAX_CONNECTIONS);
        this.#tree = new FileTree(this.#pool, config);
    }

    get files(): FileProvider {
        return this;
    }

    /** Connects once, so a wrong host key, sign-in or root shows at start and to whoever calls the source. */
    async init(_log: Logger): Promise<void> {
        (await this.#pool.acquire(AbortSignal.timeout(INIT_TIMEOUT_MS))).release();
    }

    info(): SourceInfo {
        return {
            name: this.config.name,
            type: 'sftp',
            description: this.config.description,
            queryLanguage: 'File selection: a glob or prefix relative to the root directory',
            dialectHints: [
                "Query is a glob: '**' matches across '/', '*' and '?' within one path segment; no wildcard means prefix.",
                "Examples: 'inbound/partner-a/*.csv', 'outbound/**/*.xml', 'archive/2026-' (everything whose path starts so).",
                'Rows are files, directories and links: path, name, kind, size, modified. Each file has a `file` path: read text and images with read_result(file=…), export other files with export_result(files=[…]), if you have that tool.',
                `A query reads at most ${this.config.maxEntries} directory entries and goes at most ${this.config.maxDepth} levels deep; start from a deep directory rather than from the root.`,
                'Links are followed only where they lead to something under the root. Without a query, this tool lists one directory level with entry counts.',
            ],
            options: {},
            params: 'not used',
            readOnlyLayers: [
                'SFTP client that can only read: list directories, read attributes, resolve paths, read files',
                'wire guard: only those SFTP requests are sent, files are opened for reading only',
                'SSH: only the sftp subsystem is opened; no shell, no command, no forwarding',
                this.config.ssh.trustAnyHostKey
                    ? 'WARNING: the host key is not checked (TRUST_ANY_HOST_KEY)'
                    : 'the server is identified by its pinned host key',
            ],
            credential: 'unverified',
            credentialNote: 'The server grants what its user may do; Periscope sends no request that writes',
        };
    }

    async validate(query: string, _params: unknown, options: Record<string, unknown>): Promise<PreparedQuery> {
        return this.#tree.validate(query, options);
    }

    async execute(prepared: PreparedQuery, context: ExecutionContext): Promise<ResultStream> {
        return this.#tree.execute(prepared, context);
    }

    describe(
        path: string | undefined,
        filter: string | undefined,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        return this.#tree.describe(path, filter, signal);
    }

    openFile(reference: FileReference, range?: { offset: number; length: number }): Promise<FileContent> {
        return this.#tree.openFile(reference, range);
    }

    async close(): Promise<void> {
        this.#pool.close();
    }
}
