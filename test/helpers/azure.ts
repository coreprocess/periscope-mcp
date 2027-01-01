import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for the two Azure services a Log Analytics source talks to: Resource Graph, which lists the workspaces
 * an identity may read, and the query API. Everything in it is made up.
 */

export interface FakeWorkspace {
    subscriptionId: string;
    resourceGroup: string;
    name: string;
    /** The GUID the query API knows the workspace by (`customerId`). */
    workspaceId: string;
    location?: string;
}

/** The resource ID as Azure writes it, in mixed case. */
export const resourceIdOf = ({ subscriptionId, resourceGroup, name }: FakeWorkspace): string =>
    `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.OperationalInsights/workspaces/${name}`;

/** The id Periscope gives the member: the resource ID in lower case. */
export const memberIdOf = (workspace: FakeWorkspace): string => resourceIdOf(workspace).toLowerCase();

export const ARM_TOKEN = 'arm-token';
export const QUERY_TOKEN = 'query-token';

export interface FakeAzure {
    url: string;
    /** What Resource Graph lists; a test changes it to let workspaces come and go. */
    workspaces: FakeWorkspace[];
    /** Set to answer the listing with this status instead. */
    graphStatus: number | undefined;
    /** Set to answer every request with a redirect to the same path at this address. */
    redirectTo: string | undefined;
    /** How many requests were answered with a redirect. */
    redirected: number;
    /** Set to let Resource Graph take this long for every answer, in milliseconds. */
    graphDelayMs: number;
    /** Set to claim that there are more workspaces than the page holds. */
    graphSkipToken: string | undefined;
    /** Set to answer every query as the service answers one whose result is too large for it. */
    resultsTooLarge: boolean;
    graphRequests: { path: string; authorization: string | undefined; body: unknown }[];
    queries: { workspaceId: string; authorization: string | undefined; query: string }[];
    close(): Promise<void>;
}

const bodyOf = async (request: IncomingMessage): Promise<unknown> => {
    let text = '';
    for await (const chunk of request) text += chunk;
    return JSON.parse(text || 'null');
};

export const startFakeAzure = async (workspaces: FakeWorkspace[]): Promise<FakeAzure> => {
    const azure: FakeAzure = {
        url: '',
        workspaces: [...workspaces],
        graphStatus: undefined,
        redirectTo: undefined,
        redirected: 0,
        graphDelayMs: 0,
        graphSkipToken: undefined,
        resultsTooLarge: false,
        graphRequests: [],
        queries: [],
        close: () =>
            new Promise((resolve) => {
                server.close(() => resolve());
                server.closeAllConnections();
            }),
    };
    const server = createServer(async (request, response) => {
        const url = new URL(request.url ?? '/', 'http://localhost');
        const body = await bodyOf(request);
        const authorization = request.headers.authorization;
        response.setHeader('content-type', 'application/json');
        if (azure.redirectTo !== undefined) {
            azure.redirected++;
            // 307 keeps the method and the body, and a client that follows it would carry its token along
            response.writeHead(307, { location: `${azure.redirectTo}${request.url}` }).end('{}');
            return;
        }
        if (url.pathname === '/providers/Microsoft.ResourceGraph/resources') {
            azure.graphRequests.push({ path: `${request.method} ${request.url}`, authorization, body });
            if (azure.graphDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, azure.graphDelayMs));
            if (azure.graphStatus !== undefined) {
                response.statusCode = azure.graphStatus;
                response.end(JSON.stringify({ error: { code: 'Failed', message: 'Resource Graph is not available' } }));
                return;
            }
            // the stand-in knows the two queries of the discovery: all workspaces, or the ones with given ids
            const { query, options } = body as { query: string; options?: { $top?: number } };
            const asked = /\| where id in~ \((.*)\) \| project /.exec(query)?.[1];
            const ids = asked?.split(', ').map((quoted) => quoted.slice(1, -1));
            const matching = azure.workspaces
                .filter((workspace) => !ids || ids.includes(memberIdOf(workspace)))
                .sort((one, other) => (memberIdOf(one) < memberIdOf(other) ? -1 : 1));
            const data = matching.slice(0, options?.$top ?? 100).map((workspace) => ({
                id: resourceIdOf(workspace),
                name: workspace.name,
                location: workspace.location ?? 'westeurope',
                resourceGroup: workspace.resourceGroup,
                subscriptionId: workspace.subscriptionId,
                customerId: workspace.workspaceId,
            }));
            const skipToken = azure.graphSkipToken ?? (matching.length > data.length ? 'next-page' : undefined);
            response.end(
                JSON.stringify({
                    totalRecords: matching.length,
                    count: data.length,
                    data,
                    resultTruncated: 'false',
                    ...(skipToken ? { $skipToken: skipToken } : {}),
                })
            );
            return;
        }
        const workspaceId = /^\/v1\/workspaces\/([^/]+)\/query$/.exec(url.pathname)?.[1];
        if (workspaceId && request.method === 'POST') {
            const { query } = body as { query: string };
            azure.queries.push({ workspaceId, authorization, query });
            if (azure.resultsTooLarge) {
                // as the service answers: a part of the rows, and the reason in the inner error of a detail
                response.end(
                    JSON.stringify({
                        tables: [{ name: 'PrimaryResult', columns: [], rows: [] }],
                        error: {
                            code: 'PartialError',
                            message: 'There were some errors when processing your query.',
                            details: [
                                {
                                    code: 'EngineError',
                                    message: 'Something went wrong processing your query on the server.',
                                    innererror: {
                                        code: '-2133196797',
                                        message:
                                            'The results of this query exceed the set limit of 500000 records, so not all records were returned (E_QUERY_RESULT_SET_TOO_LARGE, 0x80DA0003). See https://aka.ms/kustoquerylimits for more information and possible solutions.',
                                    },
                                },
                            ],
                        },
                    })
                );
                return;
            }
            const describing = query.startsWith('union withsource=_Table');
            response.end(
                JSON.stringify({
                    tables: [
                        {
                            name: 'PrimaryResult',
                            columns: describing
                                ? [
                                      { name: '_Table', type: 'string' },
                                      { name: 'rows', type: 'long' },
                                  ]
                                : [{ name: 'Workspace', type: 'string' }],
                            // the workspace that answered, so that a test sees where a query went
                            rows: describing ? [[`Table_of_${workspaceId}`, 1]] : [[workspaceId]],
                        },
                    ],
                })
            );
            return;
        }
        response.statusCode = 404;
        response.end(JSON.stringify({ error: { code: 'NotFound', message: 'not found' } }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    azure.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return azure;
};
