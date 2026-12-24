import type { Config } from '../config/env.ts';
import type { SourceConfig } from '../config/sources.ts';
import type { Loggers } from '../core/logger.ts';
import type { Signer } from '../core/signing.ts';
import type { ExportService } from '../exports/service.ts';
import type { Caller, ResultService } from '../results/service.ts';
import type { SourceRegistry } from '../sources/registry.ts';

/** Everything the tools need. One instance per server. */
export interface ToolContext {
    config: Config;
    service: ResultService;
    exports: ExportService;
    registry: SourceRegistry;
    signer: Signer;
    loggers: Loggers;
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
