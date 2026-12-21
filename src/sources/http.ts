import { Agent, fetch, type RequestInit, type Response } from 'undici';

/**
 * The HTTP client of a source that queries over HTTP. Node's own `fetch` gives up after 300 s without response
 * headers, and after 300 s without body bytes, whatever the source allows: a service that answers a long query late
 * (Log Analytics waits up to ten minutes) would end in an unexplained "fetch failed". Here both limits are the
 * source's `MAX_QUERY_DURATION`, so a query ends by its own timeout, and a call without a signal still ends.
 */
export interface SourceHttp {
    fetch(url: string | URL, init?: RequestInit): Promise<Response>;
    /** Closes the client's connections, with whatever is still in flight. */
    close(): Promise<void>;
}

export const createSourceHttp = (maxQueryDurationMs: number): SourceHttp => {
    const dispatcher = new Agent({ headersTimeout: maxQueryDurationMs, bodyTimeout: maxQueryDurationMs });
    return {
        fetch: (url, init) => fetch(url, { ...init, dispatcher }),
        close: () => dispatcher.destroy(),
    };
};
