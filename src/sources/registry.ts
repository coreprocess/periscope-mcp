import type { Logger } from 'pino';
import type { SourceConfig } from '../config/sources.ts';
import { errorMessage, PeriscopeError, summaryOf } from '../core/errors.ts';
import type { SourceAdapter } from './adapter.ts';
import { BlobAdapter } from './blob/adapter.ts';
import { CosmosAdapter } from './cosmos/adapter.ts';
import { KimAdapter } from './kim/adapter.ts';
import { LogAnalyticsAdapter } from './loganalytics/adapter.ts';
import { MssqlAdapter } from './mssql/adapter.ts';
import { MysqlAdapter } from './mysql/adapter.ts';
import { OracleAdapter } from './oracle/adapter.ts';
import { PostgresAdapter } from './postgres/adapter.ts';
import { RedisAdapter } from './redis/adapter.ts';
import { ResourceGraphAdapter } from './resourcegraph/adapter.ts';
import { RestAdapter } from './rest/adapter.ts';
import { SftpAdapter } from './sftp/adapter.ts';

export const createAdapter = (config: SourceConfig): SourceAdapter => {
    switch (config.type) {
        case 'postgres':
            return new PostgresAdapter(config);
        case 'oracle':
            return new OracleAdapter(config);
        case 'mssql':
            return new MssqlAdapter(config);
        case 'cosmos':
            return new CosmosAdapter(config);
        case 'blob':
            return new BlobAdapter(config);
        case 'loganalytics':
            return new LogAnalyticsAdapter(config);
        case 'resourcegraph':
            return new ResourceGraphAdapter(config);
        case 'redis':
            return new RedisAdapter(config);
        case 'kim':
            return new KimAdapter(config);
        case 'rest':
            return new RestAdapter(config);
        case 'sftp':
            return new SftpAdapter(config);
        case 'mysql':
            return new MysqlAdapter(config);
    }
};

interface Entry {
    adapter: SourceAdapter;
    /** The initialization that runs or ran last, shared by everyone who waits for the source. */
    ready?: Promise<void>;
    /** Set once that initialization has failed: when the next use of the source may start another one. */
    retryAt?: number;
}

const RETRY_MS = 60_000;

/**
 * Holds all configured sources. A source that fails to initialize (unreachable, bad
 * credentials) does not stop the server: using it fails with the reason, and the first
 * use after RETRY_MS initializes it again.
 */
export class SourceRegistry {
    readonly #entries = new Map<string, Entry>();
    readonly #log: Logger;

    constructor(
        configs: SourceConfig[],
        log: Logger,
        factory: (config: SourceConfig) => SourceAdapter = createAdapter
    ) {
        this.#log = log;
        for (const config of configs) this.#entries.set(config.name, { adapter: factory(config) });
    }

    names(): string[] {
        return [...this.#entries.keys()];
    }

    configs(): SourceConfig[] {
        return [...this.#entries.values()].map((e) => e.adapter.config);
    }

    /** Ends when the source is initialized; starts that if it was not tried yet or its retry time has come. */
    #ready(entry: Entry): Promise<void> {
        if (entry.ready && (entry.retryAt === undefined || Date.now() < entry.retryAt)) return entry.ready;
        const source = entry.adapter.config.name;
        entry.retryAt = undefined;
        entry.ready = entry.adapter.init(this.#log.child({ source })).catch((error: unknown) => {
            entry.retryAt = Date.now() + RETRY_MS;
            this.#log.error({ source, error: errorMessage(error) }, 'source initialization failed');
            throw error;
        });
        return entry.ready;
    }

    /** Initializes all sources in parallel; failures are logged, not thrown. */
    async initAll(): Promise<void> {
        await Promise.allSettled([...this.#entries.values()].map((entry) => this.#ready(entry)));
    }

    peek(name: string): SourceAdapter | undefined {
        return this.#entries.get(name)?.adapter;
    }

    /** Returns an initialized adapter, retrying initialization after a failure. */
    async get(name: string): Promise<SourceAdapter> {
        const entry = this.#entries.get(name);
        // results outlive the configuration, so a download may name a source that is gone
        if (!entry) throw new PeriscopeError('not_found', `Source '${name}' is not configured`);
        try {
            await this.#ready(entry);
        } catch (error) {
            throw new PeriscopeError('source_error', `Source '${name}' is unavailable: ${summaryOf(error)}`);
        }
        return entry.adapter;
    }

    async closeAll(): Promise<void> {
        await Promise.allSettled([...this.#entries.values()].map((e) => e.adapter.close()));
    }
}
