import type { Config } from '../config/env.ts';
import type { SourceConfig } from '../config/sources.ts';
import { PeriscopeError } from '../core/errors.ts';
import type { Loggers } from '../core/logger.ts';
import type { Signer } from '../core/signing.ts';
import type { Caller, ResultService } from '../results/service.ts';
import type { SourceRegistry } from '../sources/registry.ts';

/** Everything the tools need. One instance per server. */
export interface ToolContext {
    config: Config;
    service: ResultService;
    registry: SourceRegistry;
    signer: Signer;
    loggers: Loggers;
    /** Base URL for download links; may be resolved after the HTTP listener starts. */
    publicUrl: () => string;
}

/** Callers without a token (stdio, or http with auth disabled on localhost) hold every role. */
export const LOCAL_CALLER: Caller = { oid: 'local', name: 'local user', roles: new Set(['*']) };

/**
 * Whether a caller may see and use a source (concept §7.3). The app role that opens the server
 * (PERISCOPE_AUTH_REQUIRED_ROLE) opens every source that names no roles of its own; a source with `ROLES` needs one
 * of them as well.
 */
export const mayUse = (caller: Caller, source: SourceConfig): boolean =>
    source.roles.length === 0 || caller.roles.has('*') || source.roles.some((role) => caller.roles.has(role));

/** The source of that name, if the caller may use it. One it may not use is as unknown to it as one that is not there. */
export const requireSource = (context: ToolContext, caller: Caller, name: string): SourceConfig => {
    const source = context.registry.configs().find((c) => c.name === name);
    if (!source || !mayUse(caller, source)) {
        throw new PeriscopeError('unknown_source', `Unknown source '${name}'; call list_sources`);
    }
    return source;
};

/** Signed, expiring base URL for one result: `<public>/r/<token>`. */
export const downloadBase = (
    context: ToolContext,
    caller: Caller,
    resultId: string,
    resultExpiresAt: string
): { base: string; expiresAt: string } => {
    const expires = Math.min(Date.now() + context.config.download.urlTtlMs, Date.parse(resultExpiresAt));
    const token = context.signer.signToken({ r: resultId, u: caller.oid, e: Math.floor(expires / 1000) });
    return { base: `${context.publicUrl()}/r/${token}`, expiresAt: new Date(expires).toISOString() };
};
