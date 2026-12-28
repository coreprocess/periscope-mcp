/**
 * The MCP extension "server configuration" (`docs/configuration-extension.md`): the host keeps a configuration the
 * server defined and sends it with every request; the server stores nothing and reads only that field.
 */

export const CONFIGURATION_EXTENSION = 'io.github.coreprocess/configuration';

/** The page a host shows to configure this server, as the resource of an MCP App. */
export const CONFIGURATION_PAGE_URI = 'ui://periscope/configuration';
export const CONFIGURATION_PAGE_MIME_TYPE = 'text/html;profile=mcp-app';

/** How large a configuration may be, serialised; a host stores none that is larger. */
export const MAX_CONFIGURATION_BYTES = 256_000;
/**
 * How long the two tools of the extension take at most. A host gives a step of the page 45 seconds, counted from
 * before the request leaves it; the answer for a source whose members cannot be listed in time has to arrive
 * within that, with room for the way there and back.
 */
export const CONFIGURATION_TOOL_TIMEOUT_MS = 35_000;
/** How long the one line may be that a host shows next to the server. */
export const MAX_SUMMARY_CHARS = 200;

/** The marker in `error.data` of a refusal: why a host has to configure (again). */
export type ConfigurationMarker = 'invalid' | 'required';

/** What a request says about its configuration, before anything of it is believed. */
export type RequestedConfiguration =
    | { kind: 'none' }
    | { kind: 'configuring' }
    | { kind: 'value'; value: unknown }
    /** The field cannot be read: every request handler refuses with the reason. */
    | { kind: 'invalid'; reason: string }
    /** A batch that carries the field: refused as a whole. */
    | { kind: 'batch' };

const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** The requests that carry no configuration: they come before a client knows whether the server takes one. */
const WITHOUT_CONFIGURATION = new Set(['initialize', 'server/discover']);

const fieldOf = (message: unknown): unknown => {
    if (!isObject(message) || !isObject(message.params) || !isObject(message.params._meta)) return undefined;
    return message.params._meta[CONFIGURATION_EXTENSION];
};

/**
 * Reads the field of the extension from the body of a request: `_meta["io.github.coreprocess/configuration"]` of
 * its params, an object with exactly one of `value` and `configuring: true`.
 */
export const readRequestedConfiguration = (body: unknown): RequestedConfiguration => {
    if (Array.isArray(body)) {
        return body.some((message) => fieldOf(message) !== undefined) ? { kind: 'batch' } : { kind: 'none' };
    }
    const field = fieldOf(body);
    if (field === undefined) return { kind: 'none' };
    if (isObject(body) && typeof body.method === 'string' && WITHOUT_CONFIGURATION.has(body.method)) {
        return { kind: 'none' };
    }
    if (!isObject(field)) return { kind: 'invalid', reason: 'The configuration field must be an object' };
    const keys = Object.keys(field);
    if (keys.length === 1 && keys[0] === 'configuring' && field.configuring === true) return { kind: 'configuring' };
    if (keys.length === 1 && keys[0] === 'value') return { kind: 'value', value: field.value };
    return {
        kind: 'invalid',
        reason: 'The configuration field must hold exactly one of "value" and "configuring": true',
    };
};

/** `error.data` of a refusal, as the extension defines it. */
export const markerData = (marker: ConfigurationMarker): Record<string, ConfigurationMarker> => ({
    [CONFIGURATION_EXTENSION]: marker,
});
