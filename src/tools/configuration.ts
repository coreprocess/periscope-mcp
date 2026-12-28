import {
    type CallToolResult,
    type Implementation,
    type McpServer,
    ProtocolError,
    ProtocolErrorCode,
    Server,
    type ServerCapabilities,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { SourceConfig } from '../config/sources.ts';
import {
    CONFIGURATION_EXTENSION,
    CONFIGURATION_PAGE_MIME_TYPE,
    CONFIGURATION_PAGE_URI,
    CONFIGURATION_TOOL_TIMEOUT_MS,
    type ConfigurationMarker,
    markerData,
} from '../configuration/extension.ts';
import { CONFIGURATION_TOOLS } from '../configuration/names.ts';
import { describeOptions, fitted, optionsSummary, validateConfiguration } from '../configuration/options.ts';
import { configurationPage } from '../configuration/page.ts';
import type { Caller } from '../results/service.ts';
import type { ToolContext } from './context.ts';
import { audit, failure, READ_ONLY } from './respond.ts';

/**
 * The server's side of the configuration extension (`docs/configuration-extension.md`): how it declares the
 * extension, the two tools and the page a configuring host asks for, and the server that refuses a request.
 */

/** What the server says about the extension in its capabilities. Only a request over http carries a configuration. */
export const configurationCapabilities = (context: ToolContext): ServerCapabilities => {
    if (context.config.transport !== 'http') return {};
    return {
        tools: {},
        resources: {},
        extensions: {
            [CONFIGURATION_EXTENSION]: {
                options: CONFIGURATION_TOOLS.options,
                validate: CONFIGURATION_TOOLS.validate,
                required: context.config.configuration === 'required',
            },
        },
    };
};

/** Tools of the page, which no model sees or calls (MCP Apps: visibility `app`). */
const APP_ONLY = { visibility: ['app'] };

const configurationArgument = z.object({
    configuration: z.unknown().describe('A configuration of this server, or null if there is none'),
});

/**
 * The two tools of the extension and the page, for a host that is configuring: nothing else is offered to it. The
 * tools read and check; neither stores anything, and neither keeps anything between two calls.
 */
export const registerConfigurationTools = (
    server: McpServer,
    context: ToolContext,
    caller: Caller,
    usable: SourceConfig[]
): void => {
    server.registerTool(
        CONFIGURATION_TOOLS.options,
        {
            title: 'What a configuration can choose',
            description:
                'For the configuration page: the sources that can be put into groups, with the members of the sources that discover ' +
                'theirs, and what the stored configuration names that can no longer be chosen. Changes nothing.',
            inputSchema: configurationArgument,
            annotations: READ_ONLY,
            _meta: {
                ui: { resourceUri: CONFIGURATION_PAGE_URI, ...APP_ONLY },
                'ui/resourceUri': CONFIGURATION_PAGE_URI,
            },
        },
        async ({ configuration }): Promise<CallToolResult> => {
            try {
                const signal = AbortSignal.timeout(CONFIGURATION_TOOL_TIMEOUT_MS);
                const options = fitted(await describeOptions(context.registry, usable, configuration, signal));
                audit(context, caller, CONFIGURATION_TOOLS.options, { sources: options.sources.length });
                // the data once, in the structured part the page reads: with many members it is large
                return {
                    content: [{ type: 'text', text: optionsSummary(options) }],
                    structuredContent: { ...options },
                };
            } catch (error) {
                return failure(context, error);
            }
        }
    );

    server.registerTool(
        CONFIGURATION_TOOLS.validate,
        {
            title: 'Check a configuration',
            description:
                'For the configuration page: checks a configuration and returns it in its normal form with one line that says what it ' +
                'holds, or says what is wrong and where. Stores nothing: the host keeps what this tool accepted.',
            inputSchema: configurationArgument,
            annotations: READ_ONLY,
            _meta: { ui: APP_ONLY },
        },
        async ({ configuration }): Promise<CallToolResult> => {
            try {
                const signal = AbortSignal.timeout(CONFIGURATION_TOOL_TIMEOUT_MS);
                const validated = await validateConfiguration(context.registry, usable, configuration, signal);
                audit(context, caller, CONFIGURATION_TOOLS.validate, { accepted: validated.ok });
                if (!validated.ok) {
                    return { isError: true, content: [{ type: 'text', text: validated.problems.join('\n') }] };
                }
                const { configuration: normal, summary } = validated;
                return {
                    content: [{ type: 'text', text: summary }],
                    structuredContent: { configuration: normal, summary },
                };
            } catch (error) {
                return failure(context, error);
            }
        }
    );

    server.registerResource(
        'configuration-page',
        CONFIGURATION_PAGE_URI,
        {
            title: 'Configuration of Periscope',
            description: 'The page on which a person forms the source groups of a configuration',
            mimeType: CONFIGURATION_PAGE_MIME_TYPE,
        },
        async (uri) => ({
            contents: [{ uri: uri.href, mimeType: CONFIGURATION_PAGE_MIME_TYPE, text: await configurationPage() }],
        })
    );
};

/**
 * A server that offers nothing, for a request whose configuration cannot be read (`invalid`) or that has none where
 * one is required (`required`). The refusal is an answer of the request handlers, with the marker of the extension
 * in the error's data. A request without a configuration is one a client may send in good faith, so its lists are
 * empty instead; a configuration that cannot be read is refused wherever it arrives.
 */
export const createRefusingServer = (
    info: Implementation,
    capabilities: ServerCapabilities,
    marker: ConfigurationMarker,
    reason: string
): Server => {
    const server = new Server(info, { capabilities: { ...capabilities, tools: {}, resources: {} } });
    const refuse = (): never => {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, reason, markerData(marker));
    };
    const empty = <T>(list: T): (() => T) => (marker === 'required' ? () => list : refuse);
    server.setRequestHandler('tools/list', empty({ tools: [] }));
    server.setRequestHandler('resources/list', empty({ resources: [] }));
    server.setRequestHandler('resources/templates/list', empty({ resourceTemplates: [] }));
    server.setRequestHandler('tools/call', refuse);
    server.setRequestHandler('resources/read', refuse);
    return server;
};
