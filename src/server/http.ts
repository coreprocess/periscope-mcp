import { AsyncLocalStorage } from 'node:async_hooks';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostHeaderValidation, originValidation, requireBearerAuth } from '@modelcontextprotocol/express';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, ProtocolErrorCode } from '@modelcontextprotocol/server';
import express, { type NextFunction, type Request, type Response } from 'express';
import { EntraBroker } from '../auth/broker.ts';
import { authEndpoints, claimsOf, createEntraVerifier, protectedResourceMetadata } from '../auth/entra.ts';
import type { Config } from '../config/env.ts';
import { markerData, type RequestedConfiguration, readRequestedConfiguration } from '../configuration/extension.ts';
import { PeriscopeError } from '../core/errors.ts';
import type { ToolContext } from '../tools/context.ts';
import { callerOf, createMcpServer } from '../tools/tools.ts';

const MAX_BODY = 1024 * 1024;

/**
 * What the request that is being served says about its configuration. If that did not travel with the call, the
 * request fails: taken for a request without a configuration, it would be offered every source its caller's roles
 * allow.
 */
export const configurationOfRequest = (
    requested: AsyncLocalStorage<RequestedConfiguration>,
    context: ToolContext
): RequestedConfiguration => {
    const configuration = requested.getStore();
    if (!configuration) {
        context.loggers.log.error('what a request says about its configuration was lost on the way to its server');
        throw new PeriscopeError('internal', 'The configuration of the request is not known');
    }
    return configuration;
};

/**
 * Builds the Express app: RFC 9728 metadata, the MCP endpoint (stateless Streamable HTTP,
 * POST only) behind Entra bearer auth (or Periscope's own Entra-backed authorization server) and
 * a health check. No compression middleware: SSE must pass through unbuffered.
 */
export const createHttpApp = (config: Config, context: ToolContext) => {
    const app = express();
    app.disable('x-powered-by');
    app.set('etag', false);
    app.set('trust proxy', true);

    if (config.auth.mode === 'none') {
        // No authorization (localhost only): reject requests a web page sends through DNS rebinding or cross-site.
        const local = ['localhost', '127.0.0.1', '[::1]', new URL(config.publicUrl).hostname];
        app.use(hostHeaderValidation(local), originValidation(local));
    }

    app.get('/healthz', (_req, res) => {
        res.json({ status: 'ok' });
    });

    // The server of a request is built for the configuration that request carries. The factory is not given the
    // body, so what the body says about it travels with the call that serves the request.
    const requested = new AsyncLocalStorage<RequestedConfiguration>();
    const mcp = toNodeHandler(
        createMcpHandler(
            ({ authInfo }) => {
                const configuration = configurationOfRequest(requested, context);
                return createMcpServer(context, callerOf(context, authInfo), configuration);
            },
            { legacy: 'stateless' }
        ),
        {
            maxRequestBodySize: MAX_BODY,
        }
    );
    const serve = (req: Request, res: Response): void => {
        const configuration = readRequestedConfiguration(req.body);
        if (configuration.kind === 'batch') {
            res.status(400).json({
                jsonrpc: '2.0',
                error: {
                    code: ProtocolErrorCode.InvalidParams,
                    message: 'A batch must not carry a configuration; send each request on its own',
                    data: markerData('invalid'),
                },
                id: null,
            });
            return;
        }
        void requested.run(configuration, () => mcp(req, res, req.body));
    };
    const handlers: express.RequestHandler[] = [];
    const requireRole = (req: Request, res: Response, next: NextFunction) => {
        const claims = claimsOf((req as Request & { auth?: Parameters<typeof claimsOf>[0] }).auth);
        if (!claims?.roles.includes(config.auth.requiredRole)) {
            res.status(403).json({
                error: 'insufficient_role',
                error_description: `The app role '${config.auth.requiredRole}' is required`,
            });
            return;
        }
        next();
    };
    if (config.auth.mode === 'entra') {
        const endpoints = authEndpoints(config.auth, config.publicUrl);
        app.get('/.well-known/oauth-protected-resource/mcp', (_req, res) => {
            res.json(protectedResourceMetadata(endpoints));
        });
        app.get('/.well-known/oauth-protected-resource', (_req, res) => {
            res.json(protectedResourceMetadata(endpoints));
        });
        handlers.push(
            requireBearerAuth({
                verifier: createEntraVerifier(config.auth, endpoints),
                requiredScopes: [endpoints.scope],
                resourceMetadataUrl: endpoints.metadataUrl,
            }) as express.RequestHandler,
            requireRole
        );
    }
    if (config.auth.mode === 'entra-broker') {
        const broker = new EntraBroker(config.auth, config.publicUrl, config.signingKey, context.loggers);
        app.use(broker.router());
        handlers.push(
            requireBearerAuth({
                verifier: broker.verifier(),
                requiredScopes: [],
                resourceMetadataUrl: broker.metadataUrl,
            }) as express.RequestHandler,
            requireRole
        );
    }
    app.post('/mcp', ...handlers, express.json({ limit: MAX_BODY }), serve);
    app.all('/mcp', (_req, res) => {
        res.status(405)
            .set('Allow', 'POST')
            .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
    });

    app.use((_req, res) => {
        res.status(404).json({ error: 'not found' });
    });
    return app;
};

export const listen = (app: express.Express, host: string, port: number): Promise<{ server: Server; port: number }> =>
    new Promise((resolve, reject) => {
        const server = app.listen(port, host, (error?: Error) => {
            if (error) reject(error);
            else resolve({ server, port: (server.address() as AddressInfo).port });
        });
        server.keepAliveTimeout = 10_000;
        server.headersTimeout = 15_000;
        server.requestTimeout = 0;
    });
