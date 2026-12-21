import { DefaultAzureCredential } from '@azure/identity';

/** How long before its expiry a token is replaced. */
const RENEW_MARGIN_MS = 5 * 60_000;
/** A token request is shared by every query waiting for it, so no query's signal ends it: a limit of its own. */
const REQUEST_TIMEOUT_MS = 60_000;

export interface IssuedToken {
    token: string;
    expiresOnTimestamp: number;
    refreshAfterTimestamp?: number;
}

/** Requests a token for a scope. `fresh` asks the issuer again instead of returning a token already handed out. */
export type TokenRequest = (scope: string, fresh: boolean) => Promise<IssuedToken>;

/** Tokens of the server's own identity (`DefaultAzureCredential`). */
export const serverIdentityTokens = (): TokenRequest => {
    let credential = new DefaultAzureCredential();
    return async (scope, fresh) => {
        // a credential returns the token it holds until that is about to expire; only a new one asks again
        if (fresh) credential = new DefaultAzureCredential();
        return credential.getToken(scope, { abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    };
};

/**
 * One Entra token for one scope, held until five minutes before it expires. Concurrent callers share one request.
 */
export class AzureToken {
    readonly #scope: string;
    readonly #request: TokenRequest;
    #held: { value: string; renewAt: number } | undefined;
    #pending: Promise<string> | undefined;

    constructor(scope: string, request: TokenRequest) {
        this.#scope = scope;
        this.#request = request;
    }

    #acquire(fresh: boolean): Promise<string> {
        this.#pending ??= this.#request(this.#scope, fresh)
            .then((issued) => {
                const renewAt = Math.min(
                    issued.refreshAfterTimestamp ?? Number.POSITIVE_INFINITY,
                    issued.expiresOnTimestamp - RENEW_MARGIN_MS
                );
                this.#held = { value: issued.token, renewAt };
                return issued.token;
            })
            .finally(() => {
                this.#pending = undefined;
            });
        return this.#pending;
    }

    async get(): Promise<string> {
        if (this.#held && Date.now() < this.#held.renewAt) return this.#held.value;
        return this.#acquire(false);
    }

    /** A token other than `rejected`, which the API answered with 401: one another caller got since, or a new one. */
    async replace(rejected: string): Promise<string> {
        if (this.#pending) {
            const token = await this.#pending;
            if (token !== rejected) return token;
        }
        if (this.#held && this.#held.value !== rejected) return this.#held.value;
        return this.#acquire(true);
    }
}
