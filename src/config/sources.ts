import { z } from 'zod';
import { CONFIGURATION_TOOLS } from '../configuration/names.ts';
import { parseIsoDuration } from '../core/duration.ts';
import { type AllowRule, compileRules } from '../sources/rest/guard.ts';
import type { SshEndpoint } from '../sources/ssh/connection.ts';
import { isHostKeyFingerprint } from '../sources/ssh/guard.ts';

export const SOURCE_TYPES = [
    'postgres',
    'oracle',
    'mssql',
    'cosmos',
    'blob',
    'loganalytics',
    'resourcegraph',
    'redis',
    'kim',
    'rest',
    'sftp',
    'mysql',
] as const;
export type SourceType = (typeof SOURCE_TYPES)[number];

const bool = z
    .string()
    .trim()
    .toLowerCase()
    .refine((v) => ['true', 'false', '1', '0', 'yes', 'no'].includes(v), 'expected true or false')
    .transform((v) => v === 'true' || v === '1' || v === 'yes');
const positiveInt = z.coerce.number().int().positive();
const port = z.coerce.number().int().min(1).max(65535);
const duration = z.string().transform((v, ctx) => {
    try {
        return parseIsoDuration(v);
    } catch {
        ctx.addIssue({ code: 'custom', message: `invalid ISO 8601 duration '${v}'` });
        return z.NEVER;
    }
});
const list = z.string().transform((v) =>
    v
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
);
const auth = z.enum(['azure']);

/** Values of app roles: what Entra accepts for them, which has no blanks. */
const roles = list.refine(
    (values) => values.every((value) => /^[A-Za-z0-9!#$%&'()*+\-./:;<=>?@[\]^_`{|}~]{1,120}$/.test(value)),
    'must be app role values, separated by commas'
);

/** What a label of a source looks like; the rule of a source group names labels (`configuration/value.ts`). */
export const LABEL_PATTERN = /^[a-z0-9_-]{1,64}$/;
const MAX_LABELS = 20;

/** Free marks that say what a source is, for the rules of source groups. */
const labels = list
    .refine(
        (values) => values.length <= MAX_LABELS && values.every((value) => LABEL_PATTERN.test(value)),
        `must be at most ${MAX_LABELS} labels that match [a-z0-9_-]{1,64}, separated by commas`
    )
    .transform((values) => [...new Set(values)]);

/** The tools for results. A source is a tool of its own name, so none may be named like one of them. */
export const RESULT_TOOLS = {
    get: 'get_result',
    read: 'read_result',
    export: 'export_result',
    cancel: 'cancel_query',
} as const;

const RESULT_TOOL_NAMES: string[] = Object.values(RESULT_TOOLS);
const CONFIGURATION_TOOL_NAMES: string[] = Object.values(CONFIGURATION_TOOLS);

/** Names no source and no source group can have: they are tools already. */
export const RESERVED_TOOL_NAMES: readonly string[] = [...RESULT_TOOL_NAMES, ...CONFIGURATION_TOOL_NAMES];

/** What a source and a source group are named like: both become the name of a tool. */
export const TOOL_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;

const common = {
    NAME: z
        .string()
        .regex(TOOL_NAME_PATTERN, 'must match [a-z0-9_-]{1,64}')
        .refine((name) => !RESULT_TOOL_NAMES.includes(name), 'is the name of a tool for results')
        .refine((name) => !CONFIGURATION_TOOL_NAMES.includes(name), 'is the name of a tool for configuring'),
    DESCRIPTION: z.string().optional(),
    ROLES: roles.optional(),
    LABELS: labels.optional(),
    MAX_QUERY_DURATION: duration.optional(),
    MAX_RESULT_BYTES: positiveInt.optional(),
};

const schemas = {
    postgres: z.object({
        ...common,
        TYPE: z.literal('postgres'),
        URL: z.string().optional(),
        HOST: z.string().optional(),
        PORT: port.optional(),
        DATABASE: z.string().optional(),
        USER: z.string().optional(),
        PASSWORD: z.string().optional(),
        AUTH: auth.optional(),
        SSL: z.enum(['disable', 'no-verify', 'require', 'verify-full']).optional(),
        SEARCH_PATH: z.string().optional(),
        ALLOW_ROUTINES: list.optional(),
    }),
    oracle: z.object({
        ...common,
        TYPE: z.literal('oracle'),
        CONNECT_STRING: z.string().optional(),
        HOST: z.string().optional(),
        PORT: port.optional(),
        SID: z.string().optional(),
        SERVICE_NAME: z.string().optional(),
        USER: z.string(),
        PASSWORD: z.string(),
        ALLOW_ROUTINES: list.optional(),
        ALLOW_DBLINKS: bool.optional(),
    }),
    mssql: z.object({
        ...common,
        TYPE: z.literal('mssql'),
        CONNECTION_STRING: z.string().optional(),
        HOST: z.string().optional(),
        PORT: port.optional(),
        DATABASE: z.string().optional(),
        USER: z.string().optional(),
        PASSWORD: z.string().optional(),
        AUTH: auth.optional(),
        ENCRYPT: bool.optional(),
        TRUST_SERVER_CERTIFICATE: bool.optional(),
        READ_INTENT: bool.optional(),
        ALLOW_ROUTINES: list.optional(),
        ALLOW_LINKED_SERVERS: bool.optional(),
    }),
    cosmos: z.object({
        ...common,
        TYPE: z.literal('cosmos'),
        CONNECTION_STRING: z.string().optional(),
        ENDPOINT: z.string().url().optional(),
        KEY: z.string().optional(),
        AUTH: auth.optional(),
        DATABASE: z.string().optional(),
        MAX_RU_PER_SEC: positiveInt.optional(),
        LOW_PRIORITY: bool.optional(),
    }),
    blob: z.object({
        ...common,
        TYPE: z.literal('blob'),
        CONNECTION_STRING: z.string().optional(),
        ACCOUNT_URL: z.string().url().optional(),
        SAS: z.string().optional(),
        AUTH: auth.optional(),
        CONTAINER: z.string().optional(),
    }),
    loganalytics: z.object({
        ...common,
        TYPE: z.literal('loganalytics'),
        WORKSPACE_ID: z.string().optional(),
        RESOURCE_ID: z.string().startsWith('/').optional(),
        DISCOVER: bool.optional(),
        DISCOVER_ENDPOINT: z.string().url().optional(),
        AUTH: auth.optional(),
        DEFAULT_TIMESPAN: z.string().optional(),
        ALLOW_CROSS_RESOURCE: bool.optional(),
        ENDPOINT: z.string().url().optional(),
    }),
    resourcegraph: z.object({
        ...common,
        TYPE: z.literal('resourcegraph'),
        SUBSCRIPTIONS: list.optional(),
        MANAGEMENT_GROUPS: list.optional(),
        AUTH: auth.optional(),
        ENDPOINT: z.string().url().optional(),
        // a query that is set but empty would leave the source without redaction, unnoticed
        SECRETS_QUERY: z.string().trim().min(1, 'must be a query').optional(),
    }),
    redis: z.object({
        ...common,
        TYPE: z.literal('redis'),
        URL: z.string().optional(),
        HOST: z.string().optional(),
        PORT: port.optional(),
        USERNAME: z.string().optional(),
        PASSWORD: z.string().optional(),
        TLS: bool.optional(),
        AUTH: auth.optional(),
        DATABASE: z.coerce.number().int().min(0).optional(),
        CLUSTER: bool.optional(),
        READ_FROM_REPLICAS: bool.optional(),
        MAX_OPS_PER_SEC: positiveInt.optional(),
    }),
    kim: z.object({
        ...common,
        TYPE: z.literal('kim'),
        URL: z.string().url(),
        STAGE: z.string().min(1),
        API_KEY: z.string().startsWith('kim_sk_'),
        IDENTITY_URL: z.string().url().optional(),
        ALLOW_REVEAL: bool.optional(),
    }),
    rest: z.object({
        ...common,
        TYPE: z.literal('rest'),
        BASE_URL: z.string().url(),
        AUTH: auth.optional(),
        AUTH_SCOPE: z.string().min(1).optional(),
        AUTH_ORIGINS: list.optional(),
        ALLOW: z.string().optional(),
        ALLOW_HEADERS: list.optional(),
        SCRIPT: z.string().optional(),
        GUIDE: z.string().optional(),
        MAX_RESPONSE_BYTES: positiveInt.optional(),
        MAX_REQUESTS: positiveInt.optional(),
    }),
    sftp: z.object({
        ...common,
        TYPE: z.literal('sftp'),
        HOST: z.string().min(1),
        PORT: port.optional(),
        USER: z.string().min(1),
        PASSWORD: z.string().optional(),
        PRIVATE_KEY: z.string().optional(),
        PASSPHRASE: z.string().optional(),
        HOST_KEY: list.optional(),
        TRUST_ANY_HOST_KEY: bool.optional(),
        LEGACY_ALGORITHMS: bool.optional(),
        ROOT: z.string().min(1).optional(),
        MAX_DEPTH: positiveInt.optional(),
        MAX_ENTRIES: positiveInt.optional(),
    }),
    mysql: z.object({
        ...common,
        TYPE: z.literal('mysql'),
        HOST: z.string().min(1),
        PORT: port.optional(),
        DATABASE: z.string().optional(),
        USER: z.string().min(1),
        PASSWORD: z.string().optional(),
        AUTH: auth.optional(),
        SSL: z.enum(['disable', 'no-verify', 'require', 'verify-full']).optional(),
        ALLOW_ROUTINES: list.optional(),
        SSH_HOST: z.string().min(1).optional(),
        SSH_PORT: port.optional(),
        SSH_USER: z.string().min(1).optional(),
        SSH_PASSWORD: z.string().optional(),
        SSH_PRIVATE_KEY: z.string().optional(),
        SSH_PASSPHRASE: z.string().optional(),
        SSH_HOST_KEY: list.optional(),
        SSH_TRUST_ANY_HOST_KEY: bool.optional(),
        SSH_LEGACY_ALGORITHMS: bool.optional(),
    }),
} as const;

/** Types that take `VAR_<NAME>` keys: values handed to the source's script, all treated as secrets. */
export const VAR_KEY_TYPES: ReadonlySet<SourceType> = new Set(['rest']);

export const sourceKeySchemas = schemas;

/** Keys that hold secrets. Their values are never logged or echoed. */
export const SECRET_KEYS = new Set([
    'PASSWORD',
    'KEY',
    'API_KEY',
    'SAS',
    'CONNECTION_STRING',
    'URL',
    'CONNECT_STRING',
    'PRIVATE_KEY',
    'PASSPHRASE',
    'SSH_PASSWORD',
    'SSH_PRIVATE_KEY',
    'SSH_PASSPHRASE',
]);

type Raw<T extends SourceType> = z.infer<(typeof schemas)[T]>;

interface CommonSourceConfig {
    index: number;
    name: string;
    description: string | undefined;
    /** App roles of which a caller needs one to see and use the source; empty: every caller may (concept §7.3). */
    roles: string[];
    /** What the source is, in the words of whoever set it up; a source group can take sources by them. */
    labels: string[];
    maxQueryDurationMs: number;
    maxResultBytes: number;
}

export interface PostgresSourceConfig extends CommonSourceConfig {
    type: 'postgres';
    url: string | undefined;
    host: string | undefined;
    port: number | undefined;
    database: string | undefined;
    user: string | undefined;
    password: string | undefined;
    azureAuth: boolean;
    ssl: 'disable' | 'no-verify' | 'require' | 'verify-full' | undefined;
    searchPath: string | undefined;
    allowRoutines: string[];
}

export interface OracleSourceConfig extends CommonSourceConfig {
    type: 'oracle';
    connectString: string;
    user: string;
    password: string;
    allowRoutines: string[];
    allowDbLinks: boolean;
}

export interface MssqlSourceConfig extends CommonSourceConfig {
    type: 'mssql';
    connectionString: string | undefined;
    host: string | undefined;
    port: number;
    database: string | undefined;
    user: string | undefined;
    password: string | undefined;
    azureAuth: boolean;
    encrypt: boolean;
    trustServerCertificate: boolean;
    readIntent: boolean;
    allowRoutines: string[];
    allowLinkedServers: boolean;
}

export interface CosmosSourceConfig extends CommonSourceConfig {
    type: 'cosmos';
    endpoint: string;
    key: string | undefined;
    azureAuth: boolean;
    database: string | undefined;
    maxRuPerSec: number | undefined;
    lowPriority: boolean;
}

export interface BlobSourceConfig extends CommonSourceConfig {
    type: 'blob';
    connectionString: string | undefined;
    accountUrl: string | undefined;
    sas: string | undefined;
    azureAuth: boolean;
    container: string | undefined;
}

export interface LogAnalyticsSourceConfig extends CommonSourceConfig {
    type: 'loganalytics';
    workspaceId: string | undefined;
    resourceId: string | undefined;
    /**
     * Set on a source that stands for every workspace the server's identity may read: the Azure Resource Manager
     * origin whose Resource Graph lists them.
     */
    discovery: { endpoint: string } | undefined;
    defaultTimespan: string;
    /** Whether a query may name other workspaces and resources (`workspace()`, `app()`, …). */
    allowCrossResource: boolean;
    endpoint: string;
}

export interface ResourceGraphSourceConfig extends CommonSourceConfig {
    type: 'resourcegraph';
    /** Subscription IDs the queries cover; empty: every subscription the identity may read. */
    subscriptions: string[];
    managementGroups: string[];
    /** Azure Resource Manager origin. */
    endpoint: string;
    /** A query whose result holds the secrets of the source: every string in it is taken out of what queries return. */
    secretsQuery: string | undefined;
}

export interface RedisSourceConfig extends CommonSourceConfig {
    type: 'redis';
    url: string | undefined;
    host: string | undefined;
    port: number | undefined;
    username: string | undefined;
    password: string | undefined;
    tls: boolean;
    azureAuth: boolean;
    database: number | undefined;
    cluster: boolean;
    readFromReplicas: boolean;
    maxOpsPerSec: number | undefined;
}

export interface KimSourceConfig extends CommonSourceConfig {
    type: 'kim';
    /** Origin of the stage's environment, without a trailing slash. */
    url: string;
    stage: string;
    apiKey: string;
    /** Origin of the instance hosting the management stage, where API keys are exchanged. */
    identityUrl: string;
    allowReveal: boolean;
}

export interface RestSourceConfig extends CommonSourceConfig {
    type: 'rest';
    /** Base URL without a trailing slash; request paths starting with `/` are appended to it. */
    baseUrl: string;
    /** `METHOD pattern` rules, as configured (one per entry). */
    allow: string[];
    allowHeaders: string[];
    script: string | undefined;
    guide: string | undefined;
    maxResponseBytes: number;
    maxRequests: number;
    vars: Record<string, string>;
    /** `AUTH=azure`: the scope of the server identity's token and the origins it is sent to. */
    azureAuth: { scope: string; origins: string[] } | undefined;
}

export interface MysqlSourceConfig extends CommonSourceConfig {
    type: 'mysql';
    host: string;
    port: number;
    database: string | undefined;
    user: string;
    password: string | undefined;
    azureAuth: boolean;
    ssl: 'disable' | 'no-verify' | 'require' | 'verify-full';
    /** Upper-cased names of functions and views a query may use, with or without schema. */
    allowRoutines: string[];
    /** The SSH server every connection to the database goes through, if any. */
    ssh: SshEndpoint | undefined;
}

export interface SftpSourceConfig extends CommonSourceConfig {
    type: 'sftp';
    ssh: SshEndpoint;
    /** The directory queries are relative to, as configured; the server resolves it at every connection. */
    root: string;
    maxDepth: number;
    maxEntries: number;
}

export type SourceConfig =
    | PostgresSourceConfig
    | OracleSourceConfig
    | MssqlSourceConfig
    | CosmosSourceConfig
    | BlobSourceConfig
    | LogAnalyticsSourceConfig
    | ResourceGraphSourceConfig
    | RedisSourceConfig
    | KimSourceConfig
    | RestSourceConfig
    | SftpSourceConfig
    | MysqlSourceConfig;

export interface SourceDefaults {
    maxQueryDurationMs: number;
    maxResultBytes: number;
}

const commonFields = (index: number, raw: Raw<SourceType>, defaults: SourceDefaults): CommonSourceConfig => ({
    index,
    name: raw.NAME,
    description: raw.DESCRIPTION,
    roles: raw.ROLES ?? [],
    labels: raw.LABELS ?? [],
    maxQueryDurationMs: raw.MAX_QUERY_DURATION ?? defaults.maxQueryDurationMs,
    maxResultBytes: raw.MAX_RESULT_BYTES ?? defaults.maxResultBytes,
});

/** Parses Cosmos connection strings of the form `AccountEndpoint=...;AccountKey=...;`. */
export const parseCosmosConnectionString = (value: string): { endpoint: string; key: string } => {
    const parts = new Map<string, string>();
    for (const segment of value.split(';')) {
        const eq = segment.indexOf('=');
        if (eq > 0) parts.set(segment.slice(0, eq).trim().toLowerCase(), segment.slice(eq + 1).trim());
    }
    const endpoint = parts.get('accountendpoint');
    const key = parts.get('accountkey');
    if (!endpoint || !key) throw new Error('connection string needs AccountEndpoint and AccountKey');
    return { endpoint, key };
};

const buildOracleConnectString = (raw: Raw<'oracle'>): string => {
    if (raw.CONNECT_STRING) return raw.CONNECT_STRING;
    if (!raw.HOST) throw new Error('needs CONNECT_STRING or HOST');
    const portNumber = raw.PORT ?? 1521;
    if (raw.SID) {
        return `(DESCRIPTION=(ADDRESS=(PROTOCOL=TCP)(HOST=${raw.HOST})(PORT=${portNumber}))(CONNECT_DATA=(SID=${raw.SID})))`;
    }
    if (!raw.SERVICE_NAME) throw new Error('needs SID or SERVICE_NAME together with HOST');
    return `${raw.HOST}:${portNumber}/${raw.SERVICE_NAME}`;
};

/** The SSH server of a source, from its `HOST`, `USER`, credential and host key settings. */
type SshKeys = Pick<
    Raw<'sftp'>,
    | 'HOST'
    | 'PORT'
    | 'USER'
    | 'PASSWORD'
    | 'PRIVATE_KEY'
    | 'PASSPHRASE'
    | 'HOST_KEY'
    | 'TRUST_ANY_HOST_KEY'
    | 'LEGACY_ALGORITHMS'
>;

/** An SSH server from its keys; `prefix` is what the keys carry in front of these names, for the messages. */
const sshEndpoint = (raw: SshKeys, prefix = ''): SshEndpoint => {
    if (!raw.PASSWORD && !raw.PRIVATE_KEY) throw new Error(`needs ${prefix}PASSWORD or ${prefix}PRIVATE_KEY`);
    if (raw.PASSPHRASE && !raw.PRIVATE_KEY) throw new Error(`${prefix}PASSPHRASE needs ${prefix}PRIVATE_KEY`);
    const hostKeys = raw.HOST_KEY ?? [];
    const trustAnyHostKey = raw.TRUST_ANY_HOST_KEY ?? false;
    for (const fingerprint of hostKeys) {
        if (!isHostKeyFingerprint(fingerprint)) {
            throw new Error(
                `${prefix}HOST_KEY entry '${fingerprint}' must be a fingerprint as ssh-keygen -l prints it (SHA256:…)`
            );
        }
    }
    if (hostKeys.length === 0 && !trustAnyHostKey) {
        throw new Error(`needs ${prefix}HOST_KEY, the fingerprint of the server's host key (SHA256:…)`);
    }
    if (hostKeys.length > 0 && trustAnyHostKey) {
        throw new Error(`${prefix}HOST_KEY and ${prefix}TRUST_ANY_HOST_KEY exclude each other`);
    }
    return {
        host: raw.HOST,
        port: raw.PORT ?? 22,
        user: raw.USER,
        password: raw.PASSWORD,
        // a key pasted into one line of an env file keeps its line breaks as \n
        privateKey: raw.PRIVATE_KEY?.includes('\n') ? raw.PRIVATE_KEY : raw.PRIVATE_KEY?.replace(/\\n/g, '\n'),
        passphrase: raw.PASSPHRASE,
        hostKeys,
        trustAnyHostKey,
        legacyAlgorithms: raw.LEGACY_ALGORITHMS ?? false,
    };
};

/** The SSH server of a mysql source that is reached through one: every `SSH_*` key belongs to `SSH_HOST`. */
const mysqlTunnel = (raw: Raw<'mysql'>): SshEndpoint | undefined => {
    if (!raw.SSH_HOST) {
        const stray = Object.entries(raw).find(([key, value]) => key.startsWith('SSH_') && value !== undefined);
        if (stray) throw new Error(`${stray[0]} needs SSH_HOST`);
        return undefined;
    }
    if (!raw.SSH_USER) throw new Error('SSH_HOST needs SSH_USER');
    return sshEndpoint(
        {
            HOST: raw.SSH_HOST,
            PORT: raw.SSH_PORT,
            USER: raw.SSH_USER,
            PASSWORD: raw.SSH_PASSWORD,
            PRIVATE_KEY: raw.SSH_PRIVATE_KEY,
            PASSPHRASE: raw.SSH_PASSPHRASE,
            HOST_KEY: raw.SSH_HOST_KEY,
            TRUST_ANY_HOST_KEY: raw.SSH_TRUST_ANY_HOST_KEY,
            LEGACY_ALGORITHMS: raw.SSH_LEGACY_ALGORITHMS,
        },
        'SSH_'
    );
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a token may be sent to an origin: over https, or over http to the machine itself. Every other scheme is
 * refused, on the machine itself as well.
 */
const takesTokens = (origin: string): boolean => {
    if (!URL.canParse(origin)) return false;
    const url = new URL(origin);
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
};

/**
 * `AUTH=azure` of a rest source: the token's scope and the origins that get the token. That is the origin of
 * `BASE_URL` and whatever `AUTH_ORIGINS` adds; a token never travels unencrypted, except to the machine itself.
 */
const restAzureAuth = (
    raw: Raw<'rest'>,
    baseUrl: string,
    rules: AllowRule[],
    allowHeaders: string[]
): RestSourceConfig['azureAuth'] => {
    if (raw.AUTH !== 'azure') {
        if (raw.AUTH_SCOPE || raw.AUTH_ORIGINS) throw new Error('AUTH_SCOPE and AUTH_ORIGINS need AUTH=azure');
        return undefined;
    }
    if (!raw.AUTH_SCOPE) throw new Error('AUTH=azure needs AUTH_SCOPE, e.g. api://<client-id>/.default');
    if (allowHeaders.includes('authorization')) {
        throw new Error('ALLOW_HEADERS must not hold authorization with AUTH=azure: Periscope sets it');
    }
    const origins = [new URL(baseUrl).origin];
    for (const entry of raw.AUTH_ORIGINS ?? []) {
        if (!URL.canParse(entry) || new URL(entry).origin !== entry.replace(/\/$/, '')) {
            throw new Error(`AUTH_ORIGINS entry '${entry}' must be an origin, e.g. https://files.example.com`);
        }
        const { origin } = new URL(entry);
        if (!rules.some((rule) => rule.origin === origin)) {
            throw new Error(`AUTH_ORIGINS entry '${entry}' is not the origin of any ALLOW rule`);
        }
        if (!origins.includes(origin)) origins.push(origin);
    }
    for (const origin of origins) {
        if (!takesTokens(origin)) throw new Error(`AUTH=azure sends a token to ${origin}, which must be https`);
    }
    return { scope: raw.AUTH_SCOPE, origins };
};

/** Converts validated raw keys into a typed source config. Throws plain Errors with a reason. */
export const buildSourceConfig = (
    index: number,
    raw: Raw<SourceType> & { TYPE: SourceType },
    defaults: SourceDefaults,
    vars: Record<string, string> = {}
): SourceConfig => {
    const base = commonFields(index, raw, defaults);
    switch (raw.TYPE) {
        case 'postgres': {
            const r = raw as Raw<'postgres'>;
            if (!r.URL && !r.HOST) throw new Error('needs URL or HOST');
            return {
                ...base,
                type: 'postgres',
                url: r.URL,
                host: r.HOST,
                port: r.PORT,
                database: r.DATABASE,
                user: r.USER,
                password: r.PASSWORD,
                azureAuth: r.AUTH === 'azure',
                ssl: r.SSL,
                searchPath: r.SEARCH_PATH,
                allowRoutines: (r.ALLOW_ROUTINES ?? []).map((s) => s.toLowerCase()),
            };
        }
        case 'oracle': {
            const r = raw as Raw<'oracle'>;
            return {
                ...base,
                type: 'oracle',
                connectString: buildOracleConnectString(r),
                user: r.USER,
                password: r.PASSWORD,
                allowRoutines: (r.ALLOW_ROUTINES ?? []).map((s) => s.toUpperCase()),
                allowDbLinks: r.ALLOW_DBLINKS ?? false,
            };
        }
        case 'mssql': {
            const r = raw as Raw<'mssql'>;
            if (!r.CONNECTION_STRING && !r.HOST) throw new Error('needs CONNECTION_STRING or HOST');
            if (!r.CONNECTION_STRING && r.AUTH !== 'azure' && (!r.USER || !r.PASSWORD)) {
                throw new Error('needs USER and PASSWORD, or AUTH=azure');
            }
            const readIntentInString = /applicationintent\s*=\s*readonly/i.test(r.CONNECTION_STRING ?? '');
            return {
                ...base,
                type: 'mssql',
                connectionString: r.CONNECTION_STRING,
                host: r.HOST,
                port: r.PORT ?? 1433,
                database: r.DATABASE,
                user: r.USER,
                password: r.PASSWORD,
                azureAuth: r.AUTH === 'azure',
                encrypt: r.ENCRYPT ?? true,
                trustServerCertificate: r.TRUST_SERVER_CERTIFICATE ?? false,
                readIntent: r.READ_INTENT ?? readIntentInString,
                allowRoutines: (r.ALLOW_ROUTINES ?? []).map((s) => s.toUpperCase()),
                allowLinkedServers: r.ALLOW_LINKED_SERVERS ?? false,
            };
        }
        case 'cosmos': {
            const r = raw as Raw<'cosmos'>;
            let endpoint = r.ENDPOINT;
            let key = r.KEY;
            if (r.CONNECTION_STRING) ({ endpoint, key } = parseCosmosConnectionString(r.CONNECTION_STRING));
            if (!endpoint) throw new Error('needs CONNECTION_STRING or ENDPOINT');
            if (!key && r.AUTH !== 'azure') throw new Error('needs KEY or AUTH=azure');
            return {
                ...base,
                type: 'cosmos',
                endpoint,
                key: r.AUTH === 'azure' ? undefined : key,
                azureAuth: r.AUTH === 'azure',
                database: r.DATABASE,
                maxRuPerSec: r.MAX_RU_PER_SEC,
                lowPriority: r.LOW_PRIORITY ?? false,
            };
        }
        case 'blob': {
            const r = raw as Raw<'blob'>;
            if (!r.CONNECTION_STRING && !r.ACCOUNT_URL) throw new Error('needs CONNECTION_STRING or ACCOUNT_URL');
            if (r.ACCOUNT_URL && !r.CONNECTION_STRING && !r.SAS && r.AUTH !== 'azure') {
                throw new Error('ACCOUNT_URL needs SAS or AUTH=azure');
            }
            return {
                ...base,
                type: 'blob',
                connectionString: r.CONNECTION_STRING,
                accountUrl: r.ACCOUNT_URL,
                sas: r.SAS,
                azureAuth: r.AUTH === 'azure',
                container: r.CONTAINER,
            };
        }
        case 'loganalytics': {
            const r = raw as Raw<'loganalytics'>;
            const discover = r.DISCOVER ?? false;
            if (discover && (r.WORKSPACE_ID || r.RESOURCE_ID)) {
                throw new Error('DISCOVER=true stands for every workspace; it excludes WORKSPACE_ID and RESOURCE_ID');
            }
            if (!discover && !r.WORKSPACE_ID === !r.RESOURCE_ID) {
                throw new Error('needs exactly one of WORKSPACE_ID or RESOURCE_ID, or DISCOVER=true');
            }
            if (!discover && r.DISCOVER_ENDPOINT) throw new Error('DISCOVER_ENDPOINT needs DISCOVER=true');
            const discoverEndpoint = new URL(r.DISCOVER_ENDPOINT ?? 'https://management.azure.com').origin;
            if (!takesTokens(discoverEndpoint)) {
                // the token for Resource Manager could write wherever the identity holds a write role
                throw new Error(`DISCOVER_ENDPOINT gets a token for Azure Resource Manager and must be https`);
            }
            const timespan = r.DEFAULT_TIMESPAN ?? 'P1D';
            parseIsoDuration(timespan);
            return {
                ...base,
                type: 'loganalytics',
                workspaceId: r.WORKSPACE_ID,
                resourceId: r.RESOURCE_ID,
                discovery: discover ? { endpoint: discoverEndpoint } : undefined,
                allowCrossResource: r.ALLOW_CROSS_RESOURCE ?? true,
                defaultTimespan: timespan,
                endpoint: (r.ENDPOINT ?? 'https://api.loganalytics.io').replace(/\/+$/, ''),
            };
        }
        case 'resourcegraph': {
            const r = raw as Raw<'resourcegraph'>;
            const subscriptions = r.SUBSCRIPTIONS ?? [];
            const managementGroups = r.MANAGEMENT_GROUPS ?? [];
            if (subscriptions.length > 0 && managementGroups.length > 0) {
                throw new Error('needs at most one of SUBSCRIPTIONS or MANAGEMENT_GROUPS');
            }
            return {
                ...base,
                type: 'resourcegraph',
                subscriptions,
                managementGroups,
                endpoint: new URL(r.ENDPOINT ?? 'https://management.azure.com').origin,
                secretsQuery: r.SECRETS_QUERY,
            };
        }
        case 'redis': {
            const r = raw as Raw<'redis'>;
            if (!r.URL && !r.HOST) throw new Error('needs URL or HOST');
            if (r.CLUSTER && r.DATABASE !== undefined && r.DATABASE !== 0) {
                throw new Error('DATABASE is not supported in cluster mode');
            }
            return {
                ...base,
                type: 'redis',
                url: r.URL,
                host: r.HOST,
                port: r.PORT,
                username: r.USERNAME,
                password: r.PASSWORD,
                tls: r.TLS ?? false,
                azureAuth: r.AUTH === 'azure',
                database: r.DATABASE,
                cluster: r.CLUSTER ?? false,
                readFromReplicas: r.READ_FROM_REPLICAS ?? false,
                maxOpsPerSec: r.MAX_OPS_PER_SEC,
            };
        }
        case 'kim': {
            const r = raw as Raw<'kim'>;
            const origin = (value: string): string => new URL(value).origin;
            return {
                ...base,
                type: 'kim',
                url: origin(r.URL),
                stage: r.STAGE,
                apiKey: r.API_KEY,
                identityUrl: origin(r.IDENTITY_URL ?? r.URL),
                allowReveal: r.ALLOW_REVEAL ?? false,
            };
        }
        case 'rest': {
            const r = raw as Raw<'rest'>;
            const baseUrl = r.BASE_URL.replace(/\/+$/, '');
            const allow = (r.ALLOW ?? 'GET /**')
                .split(/[,\n]/)
                .map((rule) => rule.trim())
                .filter((rule) => rule.length > 0);
            const rules = compileRules(baseUrl, allow);
            const allowHeaders = (r.ALLOW_HEADERS ?? []).map((name) => name.toLowerCase());
            return {
                ...base,
                type: 'rest',
                baseUrl,
                allow,
                allowHeaders,
                script: r.SCRIPT,
                guide: r.GUIDE,
                maxResponseBytes: r.MAX_RESPONSE_BYTES ?? 64 * 1024 * 1024,
                maxRequests: r.MAX_REQUESTS ?? 1000,
                vars,
                azureAuth: restAzureAuth(r, baseUrl, rules, allowHeaders),
            };
        }
        case 'sftp': {
            const r = raw as Raw<'sftp'>;
            return {
                ...base,
                type: 'sftp',
                ssh: sshEndpoint(r),
                root: r.ROOT ?? '.',
                maxDepth: r.MAX_DEPTH ?? 32,
                maxEntries: r.MAX_ENTRIES ?? 1_000_000,
            };
        }
        case 'mysql': {
            const r = raw as Raw<'mysql'>;
            const azureAuth = r.AUTH === 'azure';
            const ssl = r.SSL ?? 'verify-full';
            if (azureAuth && r.PASSWORD) throw new Error('AUTH=azure and PASSWORD exclude each other');
            // the token is the password and goes over the wire as it is
            if (azureAuth && (ssl === 'disable' || ssl === 'no-verify')) {
                throw new Error('AUTH=azure needs a verified TLS connection (SSL=require or verify-full)');
            }
            return {
                ...base,
                type: 'mysql',
                host: r.HOST,
                port: r.PORT ?? 3306,
                database: r.DATABASE,
                user: r.USER,
                password: r.PASSWORD,
                azureAuth,
                ssl,
                allowRoutines: (r.ALLOW_ROUTINES ?? []).map((s) => s.toUpperCase()),
                ssh: mysqlTunnel(r),
            };
        }
    }
};
