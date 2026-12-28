import { z } from 'zod';
import { unlessAborted } from '../../core/abort.ts';
import { PeriscopeError, summaryOf, WireGuardError } from '../../core/errors.ts';
import type { MemberDiscovery, MemberList, SourceMember } from '../adapter.ts';
import type { SourceHttp } from '../http.ts';

/**
 * The members of a Log Analytics source that discovers them (`DISCOVER=true`): every workspace the server's identity
 * may read, listed through Azure Resource Graph. A workspace that is added later is a member without anyone
 * changing anything. The list is read at run time and held for a short while; nothing is stored.
 *
 * Resource Graph answers with what the identity may read, so the identity's rights decide what is found. That a
 * workspace is listed does not prove it can be queried: the query API says so when asked.
 *
 * The list holds the first {@link MAX_MEMBERS} workspaces. A member beyond it is still found when it is asked for
 * by its id, with a second query that names the ids.
 *
 * The token is one for Azure Resource Manager. It is sent to one address only, with one of these two queries
 * (concept §7.1 A).
 */

const API_VERSION = '2024-04-01';
const QUERY_PATH = '/providers/Microsoft.ResourceGraph/resources';
/** How many members a source lists; Resource Graph returns that many rows in one page. */
export const MAX_MEMBERS = 1000;
/** How long a list, and what was found for an id, is used before it is read again. */
const CACHE_MS = 60_000;
/** A list is shared by everyone who waits for it, so no caller's signal ends the request: a limit of its own. */
const REQUEST_TIMEOUT_MS = 30_000;
/** How many ids one query asks for. */
const IDS_PER_LOOKUP = 100;
/** How many ids are remembered at most between two lookups. */
const MAX_LOOKED_UP = 10_000;

const WORKSPACES = "resources | where type =~ 'microsoft.operationalinsights/workspaces'";
const COLUMNS =
    '| project id, name, location, resourceGroup, subscriptionId, customerId = tostring(properties.customerId) ' +
    '| order by id asc';
const LIST_QUERY = `${WORKSPACES} ${COLUMNS}`;

/**
 * A workspace's resource ID that may stand in the text of a query, between single quotes. Azure allows letters and
 * digits of every script in the name of a resource group, besides `-`, `_`, `.`, `(` and `)`; a workspace's name is
 * of ASCII letters, digits and hyphens. So the pattern takes letters, marks and digits of Unicode there and these
 * signs, and nothing else: no quote, backslash, blank, line end, control or format character gets past it, so no id
 * can end the string it stands in or change what the query says.
 */
const QUOTABLE_RESOURCE_ID =
    /^\/subscriptions\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\/resourcegroups\/[\p{L}\p{M}\p{N}._()-]{1,90}\/providers\/microsoft\.operationalinsights\/workspaces\/[a-z0-9-]{1,63}$/u;

/** Whether an id may be asked for by a query: in lower case, as the ids of members are, and quotable. */
const isQuotable = (id: string): boolean => QUOTABLE_RESOURCE_ID.test(id) && id === id.toLowerCase();

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKSPACE_RESOURCE_ID =
    /^\/subscriptions\/[0-9a-f-]{36}\/resourcegroups\/[^/]+\/providers\/microsoft\.operationalinsights\/workspaces\/[^/]+$/;

/** Whether a resource ID, in lower case, is the one of a Log Analytics workspace. */
export const isWorkspaceResourceId = (id: string): boolean => WORKSPACE_RESOURCE_ID.test(id);

const rowSchema = z.object({
    id: z.string(),
    name: z.string().min(1),
    location: z.string().nullish(),
    resourceGroup: z.string().nullish(),
    subscriptionId: z.string().nullish(),
    customerId: z.string(),
});
type WorkspaceRow = z.infer<typeof rowSchema>;

const pageSchema = z.object({
    data: z.array(z.unknown()),
    totalRecords: z.number().nullish(),
    $skipToken: z.string().nullish(),
});

/** A workspace as a member: its resource ID in lower case is its id, its workspace ID (a GUID) what it is queried by. */
export interface Workspace extends SourceMember {
    workspaceId: string;
}

/**
 * The names of the members: the name of the workspace where no other member has it, otherwise with its resource
 * group in front, and with its subscription where that is not enough either.
 */
const uniqueNames = (rows: WorkspaceRow[]): string[] => {
    const count = (names: string[]): Map<string, number> => {
        const counts = new Map<string, number>();
        for (const name of names) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
        return counts;
    };
    const short = rows.map((row) => row.name);
    const medium = rows.map((row) => `${row.resourceGroup ?? ''}/${row.name}`);
    const shortCounts = count(short);
    const mediumCounts = count(medium);
    return rows.map((row, index) => {
        if (shortCounts.get((short[index] as string).toLowerCase()) === 1) return short[index] as string;
        if (mediumCounts.get((medium[index] as string).toLowerCase()) === 1) return medium[index] as string;
        return fullName(row);
    });
};

/** The name of a member that is unique whatever else there is: with its subscription and its resource group. */
const fullName = (row: WorkspaceRow): string => `${row.subscriptionId ?? ''}/${row.resourceGroup ?? ''}/${row.name}`;

/** The rows that can be read in full, each workspace once. Any other row is no member: nothing is queried by a guess. */
const readableRows = (rows: unknown[]): WorkspaceRow[] => {
    const readable: WorkspaceRow[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const parsed = rowSchema.safeParse(row);
        if (!parsed.success) continue;
        const id = parsed.data.id.toLowerCase();
        const workspaceId = parsed.data.customerId.toLowerCase();
        if (!isWorkspaceResourceId(id) || !GUID.test(workspaceId) || seen.has(id)) continue;
        seen.add(id);
        readable.push({ ...parsed.data, id, customerId: workspaceId });
    }
    return readable;
};

const memberOf = (row: WorkspaceRow, name: string): Workspace => ({
    id: row.id,
    name,
    description:
        `Log Analytics workspace ${row.name}, workspace ID ${row.customerId}` +
        (row.resourceGroup ? `, resource group ${row.resourceGroup}` : '') +
        (row.location ? `, ${row.location}` : ''),
    aliases: [row.customerId],
    workspaceId: row.customerId,
});

/** Rows as members, with names that are unique among them. */
export const workspacesOf = (rows: unknown[]): Workspace[] => {
    const readable = readableRows(rows);
    const names = uniqueNames(readable);
    return readable.map((row, index) => memberOf(row, names[index] as string));
};

export interface WorkspaceList extends MemberList {
    members: Workspace[];
}

export class WorkspaceDiscovery implements MemberDiscovery {
    readonly #source: string;
    readonly #endpoint: string;
    readonly #http: SourceHttp;
    readonly #token: () => Promise<string>;
    #held: { list: WorkspaceList; until: number } | undefined;
    #pending: Promise<WorkspaceList> | undefined;
    /** What was found for an id that was looked up; no row for an id that names no workspace. */
    readonly #lookedUp = new Map<string, { row: WorkspaceRow | undefined; until: number }>();

    constructor(options: { source: string; endpoint: string; http: SourceHttp; token: () => Promise<string> }) {
        this.#source = options.source;
        this.#endpoint = options.endpoint;
        this.#http = options.http;
        this.#token = options.token;
    }

    /** The only network call of the discovery: one page of one of its two queries. */
    async #ask(query: string): Promise<{ rows: unknown[]; more: boolean }> {
        const url = new URL(`${this.#endpoint}${QUERY_PATH}?api-version=${API_VERSION}`);
        if (
            url.origin !== this.#endpoint ||
            url.pathname !== QUERY_PATH ||
            url.search !== `?api-version=${API_VERSION}`
        ) {
            throw new WireGuardError(this.#source, `POST ${url}`);
        }
        const response = await this.#http.fetch(url, {
            method: 'POST',
            headers: { authorization: `Bearer ${await this.#token()}`, 'content-type': 'application/json' },
            body: JSON.stringify({ query, options: { resultFormat: 'objectArray', $top: MAX_MEMBERS } }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            // the token goes to the configured address and nowhere it points to
            redirect: 'error',
        });
        const body: unknown = await response.json().catch(() => undefined);
        const page = pageSchema.safeParse(body);
        if (!response.ok || !page.success) {
            const message = z.object({ error: z.object({ message: z.string() }) }).safeParse(body).data?.error.message;
            throw new PeriscopeError(
                'source_error',
                `The workspaces of source '${this.#source}' could not be listed: ` +
                    (message ? summaryOf(message) : `Resource Graph returned ${response.status}`)
            );
        }
        const { data, totalRecords, $skipToken } = page.data;
        return {
            rows: data.slice(0, MAX_MEMBERS),
            more: Boolean($skipToken) || data.length > MAX_MEMBERS || (totalRecords ?? 0) > data.length,
        };
    }

    async list(signal: AbortSignal): Promise<WorkspaceList> {
        if (this.#held && Date.now() < this.#held.until) return this.#held.list;
        this.#pending ??= this.#ask(LIST_QUERY)
            .then(({ rows, more }) => {
                const list = { members: workspacesOf(rows), truncated: more };
                this.#held = { list, until: Date.now() + CACHE_MS };
                return list;
            })
            .finally(() => {
                this.#pending = undefined;
            });
        return unlessAborted(this.#pending, signal);
    }

    /** The query that asks for workspaces by their ids. Only ids that cannot change what it says get into it. */
    #lookupQuery(ids: string[]): string {
        if (ids.length === 0 || ids.length > IDS_PER_LOOKUP || !ids.every(isQuotable)) {
            throw new WireGuardError(this.#source, 'a lookup of workspaces by ids that may not stand in a query');
        }
        return `${WORKSPACES} | where id in~ (${ids.map((id) => `'${id}'`).join(', ')}) ${COLUMNS}`;
    }

    /** Asks Resource Graph for the workspaces with these ids, as far as it was not asked a moment ago. */
    async #lookUp(ids: string[]): Promise<Map<string, Workspace>> {
        if (this.#lookedUp.size + ids.length > MAX_LOOKED_UP) this.#lookedUp.clear();
        const now = Date.now();
        const open = ids.filter((id) => (this.#lookedUp.get(id)?.until ?? 0) <= now);
        for (let from = 0; from < open.length; from += IDS_PER_LOOKUP) {
            const asked = open.slice(from, from + IDS_PER_LOOKUP);
            const { rows } = await this.#ask(this.#lookupQuery(asked));
            const found = new Map(readableRows(rows).map((row) => [row.id, row]));
            const until = Date.now() + CACHE_MS;
            for (const id of asked) this.#lookedUp.set(id, { row: found.get(id), until });
        }
        const workspaces = new Map<string, Workspace>();
        for (const id of ids) {
            const row = this.#lookedUp.get(id)?.row;
            // beyond the list nothing says which names are taken, so the name is the one that is always unique
            if (row) workspaces.set(id, memberOf(row, fullName(row)));
        }
        return workspaces;
    }

    /**
     * The members with these ids as they are now, in the order asked; an id that names none is left out. A list
     * that is complete says what exists. One that was cut off does not, so what it does not hold is looked up.
     */
    async find(ids: string[], signal: AbortSignal): Promise<Workspace[]> {
        const wanted = [...new Set(ids)];
        const list = await this.list(signal);
        const listed = new Map(list.members.map((member) => [member.id, member]));
        const beyond = list.truncated ? wanted.filter((id) => !listed.has(id) && isQuotable(id)) : [];
        const lookedUp = beyond.length > 0 ? await unlessAborted(this.#lookUp(beyond), signal) : undefined;
        return wanted.flatMap((id) => listed.get(id) ?? lookedUp?.get(id) ?? []);
    }

    /** The member with this id as it is now; one that is gone, or was never there, is unknown. */
    async get(id: string, signal: AbortSignal): Promise<Workspace> {
        const [workspace] = await this.find([id], signal);
        if (!workspace) {
            throw new PeriscopeError('not_found', `Source '${this.#source}' has no member '${id.slice(0, 200)}'`);
        }
        return workspace;
    }
}
