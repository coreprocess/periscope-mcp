import { DefaultAzureCredential } from '@azure/identity';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { ResourceGraphSourceConfig } from '../../config/sources.ts';
import { PeriscopeError, WireGuardError } from '../../core/errors.ts';
import { compileFilter } from '../../core/glob.ts';
import { filterInTurns } from '../../core/turns.ts';
import type {
    DocumentStream,
    ExecutionContext,
    PreparedQuery,
    ResultStream,
    SourceAdapter,
    SourceInfo,
} from '../adapter.ts';
import { DESCRIBE_TIMEOUT_MS, parseOptions, remaining } from '../common.ts';
import { createSourceHttp, type SourceHttp } from '../http.ts';
import { MIN_SECRET_CHARS, REDACTED, type Redactor, Secrets } from './redaction.ts';

/**
 * Azure Resource Graph through its query REST API. The API has no write operations; Periscope
 * only ever POSTs to the query endpoint (concept §7.1 A). The token is an Azure Resource Manager
 * token, so the identity should hold read roles only.
 */

const API_VERSION = '2024-04-01';
const QUERY_PATH = '/providers/Microsoft.ResourceGraph/resources';
const PAGE_ROWS = 1000;
const MAX_THROTTLE_RETRIES = 5;
const DEFAULT_THROTTLE_WAIT_MS = 5_000;

/** The tables agents usually need; Resource Graph has a few more for niche services. */
export const RESOURCE_GRAPH_TABLES: Record<string, string> = {
    resources: 'Resources of all types with their properties, tags, SKU, identity and location',
    resourcecontainers: 'Subscriptions, resource groups and management groups',
    securityresources:
        'Microsoft Defender for Cloud: alerts, assessments (recommendations), sub-assessments such as image vulnerabilities, secure scores, pricings, discovered API endpoints',
    resourcechanges: 'Changes to resources in the last 14 days: what changed, when and by whom',
    resourcecontainerchanges: 'Changes to subscriptions and resource groups in the last 14 days',
    authorizationresources: 'Role assignments and role definitions',
    policyresources: 'Azure Policy assignments, definitions and compliance states',
    advisorresources: 'Azure Advisor recommendations',
    alertsmanagementresources: 'Azure Monitor alerts',
    healthresources: 'Resource health and availability',
    servicehealthresources: 'Azure service health events',
    networkresources: 'Network Manager configurations and effective rules',
    kubernetesconfigurationresources: 'Kubernetes cluster extensions and Flux configurations',
    appserviceresources: 'App Service configuration details',
};

const optionsSchema = z.object({}).strict();

export type TokenProvider = () => Promise<string>;

/** What a page of rows has to look like: a page that is read wrongly would pass for the last one. */
const pageSchema = z.object({
    data: z.array(z.record(z.string(), z.unknown())),
    resultTruncated: z.string().nullish(),
    $skipToken: z.string().nullish(),
});
type GraphPage = z.infer<typeof pageSchema>;

interface GraphError {
    code?: string;
    message?: string;
    details?: GraphErrorDetail[];
}
interface GraphErrorDetail {
    code?: string;
    message?: string;
    line?: number;
    characterPositionInLine?: number;
    token?: string;
}

/** The body of an answer, or undefined if it is no JSON. */
const parseBody = (text: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
        });
    });

/** How long a throttled request has to wait: the quota reset (`hh:mm:ss`), `Retry-After` (seconds) or a default. */
export const throttleWaitMs = (headers: Headers): number => {
    const reset = /^(\d+):(\d+):(\d+)$/.exec(headers.get('x-ms-user-quota-resets-after') ?? '');
    if (reset) return (Number(reset[1]) * 3600 + Number(reset[2]) * 60 + Number(reset[3])) * 1000 || 1000;
    const retryAfter = Number(headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    return DEFAULT_THROTTLE_WAIT_MS;
};

/** The useful part of a Resource Graph error: the details, with the position of parser failures. */
export const errorText = (error: GraphError | undefined, status: number): string => {
    const details = (error?.details ?? []).map((d) =>
        d.token !== undefined ? `${d.code} at ${d.line}:${d.characterPositionInLine} near '${d.token}'` : d.message
    );
    const text = details.filter(Boolean).join('; ');
    return text || error?.message || `Resource Graph returned ${status}`;
};

export class ResourceGraphAdapter implements SourceAdapter {
    readonly config: ResourceGraphSourceConfig;
    readonly #tokenProvider: TokenProvider | undefined;
    readonly #http: SourceHttp;
    #token: TokenProvider | undefined;

    constructor(config: ResourceGraphSourceConfig, options: { tokenProvider?: TokenProvider } = {}) {
        this.config = config;
        this.#tokenProvider = options.tokenProvider;
        this.#http = createSourceHttp(config.maxQueryDurationMs);
    }

    async init(_log: Logger): Promise<void> {
        if (this.#tokenProvider) {
            this.#token = this.#tokenProvider;
            return;
        }
        const credential = new DefaultAzureCredential();
        const scope = `${this.config.endpoint}/.default`;
        this.#token = async () => (await credential.getToken(scope)).token;
    }

    /** The only network call this source makes: one page of a query, retried while throttled. */
    async #page(
        query: string,
        skipToken: string | null | undefined,
        signal: AbortSignal,
        deadline: number
    ): Promise<GraphPage> {
        const url = new URL(`${this.config.endpoint}${QUERY_PATH}?api-version=${API_VERSION}`);
        if (url.pathname !== QUERY_PATH || url.search !== `?api-version=${API_VERSION}`) {
            throw new WireGuardError(this.config.name, `POST ${url}`);
        }
        if (!this.#token) throw new PeriscopeError('internal', `Source '${this.config.name}' is not initialized`);
        const request = JSON.stringify({
            query,
            ...(this.config.subscriptions.length > 0 ? { subscriptions: this.config.subscriptions } : {}),
            ...(this.config.managementGroups.length > 0 ? { managementGroups: this.config.managementGroups } : {}),
            options: { resultFormat: 'objectArray', $top: PAGE_ROWS, ...(skipToken ? { $skipToken: skipToken } : {}) },
        });
        for (let attempt = 0; ; attempt++) {
            const response = await this.#http.fetch(url, {
                method: 'POST',
                headers: { authorization: `Bearer ${await this.#token()}`, 'content-type': 'application/json' },
                body: request,
                signal: AbortSignal.any([signal, AbortSignal.timeout(remaining(deadline))]),
                // the token and the query go to the configured address and nowhere it points to
                redirect: 'error',
            });
            const body = parseBody(await response.text());
            if (response.status === 429 && attempt < MAX_THROTTLE_RETRIES) {
                const wait = throttleWaitMs(response.headers);
                if (Date.now() + wait >= deadline)
                    throw new PeriscopeError(
                        'source_error',
                        'Resource Graph is throttling this identity; try again later'
                    );
                await sleep(wait, signal);
                continue;
            }
            const error = (body as { error?: GraphError } | null | undefined)?.error;
            if (!response.ok || error) throw new PeriscopeError('source_error', errorText(error, response.status));
            const page = pageSchema.safeParse(body);
            if (!page.success) {
                throw new PeriscopeError(
                    'source_error',
                    'Resource Graph sent a page that cannot be read; run the query again'
                );
            }
            return page.data;
        }
    }

    /** All rows of a query, page by page. */
    async *#rows(query: string, signal: AbortSignal, deadline: number): AsyncGenerator<Record<string, unknown>[]> {
        let skipToken: GraphPage['$skipToken'];
        do {
            if (signal.aborted) return;
            const page = await this.#page(query, skipToken, signal, deadline);
            if (page.resultTruncated === 'true' && !page.$skipToken) {
                throw new PeriscopeError(
                    'too_large',
                    `Resource Graph cut the result off and cannot page it (a take or limit above ${PAGE_ROWS} rows); remove the take or limit, or aggregate further`
                );
            }
            if (page.data.length > 0) yield page.data;
            skipToken = page.$skipToken;
        } while (skipToken);
    }

    /**
     * What takes the secrets of the source out of a result. They are read for every query, because they change, and
     * no query gets a row before they were read: whatever keeps them from being read fails the query.
     */
    async #redactor(secretsQuery: string, { signal, deadline, log }: ExecutionContext): Promise<Redactor> {
        try {
            const secrets = new Secrets();
            for await (const rows of this.#rows(secretsQuery, signal, deadline)) secrets.add(rows);
            // the pages end without an error when the query is cancelled: a part of the secrets must not pass for all
            signal.throwIfAborted();
            if (secrets.ignored > 0) {
                log.warn(
                    { ignored: secrets.ignored, minChars: MIN_SECRET_CHARS },
                    'secrets query returned values that are too short to be secrets'
                );
            }
            return secrets.redactor();
        } catch (error) {
            // cancelled or out of time, which ends the request with a TimeoutError: the query ends as any other does
            if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) throw error;
            // the secrets are not known here, and what the failure says may quote one: only its kind is logged
            log.warn({ kind: error instanceof PeriscopeError ? error.code : 'other' }, 'secrets query failed');
            throw new PeriscopeError(
                'source_error',
                `The secrets of source '${this.config.name}' could not be read, so the query was not run; try again later`
            );
        }
    }

    /** The rows of a query without the secrets of the source. */
    async *#redactedRows(query: string, secretsQuery: string, context: ExecutionContext): AsyncGenerator<unknown[]> {
        const redactor = await this.#redactor(secretsQuery, context);
        try {
            for await (const rows of this.#rows(query, context.signal, context.deadline)) {
                yield rows.map(redactor.value);
            }
        } catch (error) {
            if (!(error instanceof PeriscopeError)) throw error;
            // what Resource Graph says about a query may quote a value
            throw new PeriscopeError(error.code, redactor.text(error.message), error.details);
        }
    }

    info(): SourceInfo {
        const scope =
            this.config.subscriptions.length > 0
                ? `subscriptions ${this.config.subscriptions.join(', ')}`
                : this.config.managementGroups.length > 0
                  ? `management groups ${this.config.managementGroups.join(', ')}`
                  : 'every subscription the identity may read';
        return {
            name: this.config.name,
            type: 'resourcegraph',
            description: this.config.description,
            queryLanguage: 'KQL (Azure Resource Graph subset)',
            dialectHints: [
                `Scope: ${scope}.`,
                'Tables: resources, resourcecontainers, securityresources (Defender for Cloud), resourcechanges (last 14 days), authorizationresources, policyresources, advisorresources, …; without a query this tool lists them, and with a table as path the types in one.',
                "Filter by type first: securityresources | where type == 'microsoft.security/locations/alerts'.",
                `Results are paged automatically. A take or limit above ${PAGE_ROWS} rows cannot be paged and fails; leave it out instead.`,
                'There is no time range option: filter on the table’s own timestamps (e.g. properties.changeAttributes.timestamp in resourcechanges).',
                ...(this.config.secretsQuery === undefined
                    ? []
                    : [
                          `Some values of this source are secrets and are not handed out: wherever one occurs, also inside a longer text, the result has ${REDACTED} instead. That marker is not data.`,
                      ]),
            ],
            options: {},
            params: 'not used',
            readOnlyLayers: [
                'query API only (it has no write operations)',
                'single hard-coded endpoint: POST …/providers/Microsoft.ResourceGraph/resources',
            ],
            credential: 'unverified',
            credentialNote:
                'Azure Resource Manager token: assign read roles only (Reader, Security Reader); Periscope sends it to the Resource Graph query endpoint only',
        };
    }

    async validate(query: string, _params: unknown, options: Record<string, unknown>): Promise<PreparedQuery> {
        parseOptions(optionsSchema, options);
        const trimmed = query.trim();
        if (!trimmed) throw new PeriscopeError('invalid_argument', 'query must not be empty');
        return { query: trimmed, params: null, options: {} };
    }

    async execute(prepared: PreparedQuery, context: ExecutionContext): Promise<ResultStream> {
        const { secretsQuery } = this.config;
        return {
            format: 'ndjson',
            batches:
                secretsQuery === undefined
                    ? this.#rows(prepared.query, context.signal, context.deadline)
                    : this.#redactedRows(prepared.query, secretsQuery, context),
        } satisfies DocumentStream;
    }

    /** Lists table names from a fixed list and resource types with their counts: nothing a secret could be in. */
    async describe(
        path: string | undefined,
        filter: string | undefined,
        signal: AbortSignal
    ): Promise<Record<string, unknown>> {
        const matches = compileFilter(filter);
        if (!path) {
            return {
                level: 'tables',
                tables: (
                    await filterInTurns(Object.entries(RESOURCE_GRAPH_TABLES), ([table]) => matches(table), signal)
                ).map(([table, contents]) => ({ table, contents })),
            };
        }
        const table = path.toLowerCase();
        if (!/^[a-z]+$/.test(table)) throw new PeriscopeError('invalid_argument', `Invalid table name '${path}'`);
        const types: { type: unknown; rows: unknown }[] = [];
        for await (const rows of this.#rows(
            `${table} | summarize rows = count() by type | order by rows desc`,
            signal,
            Date.now() + DESCRIBE_TIMEOUT_MS
        )) {
            for (const row of await filterInTurns(rows, (row) => matches(String(row.type)), signal)) {
                types.push({ type: row.type, rows: row.rows });
            }
        }
        return { level: 'table', table, types };
    }

    async close(): Promise<void> {
        await this.#http.close();
    }
}
