import type { CallToolResult } from '@modelcontextprotocol/server';
import { type ErrorCode, toPeriscopeError } from '../core/errors.ts';
import { toJson } from '../core/values.ts';
import type { Caller } from '../results/service.ts';
import type { ToolContext } from './context.ts';

/** How every tool answers and what it leaves in the logs. */

export const READ_ONLY = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
} as const;

export const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: toJson(value) }] });

/** An error as a caller sees it; what it hides of a foreign one goes to the log. */
export const reported = (context: ToolContext, error: unknown): { code: ErrorCode; message: string } => {
    const e = toPeriscopeError(error);
    if (e.cause !== undefined) context.loggers.log.warn({ err: e }, 'tool failed');
    return { code: e.code, message: e.message };
};

export const failure = (context: ToolContext, error: unknown): CallToolResult => ({
    isError: true,
    content: [{ type: 'text', text: toJson({ error: reported(context, error) }) }],
});

/** Clients fill in arguments they do not use with empty values, which count as left out. */
export const isGiven = (value: unknown): boolean =>
    value !== undefined &&
    value !== null &&
    value !== '' &&
    (typeof value !== 'object' || Object.keys(value).length > 0);

export const audit = (context: ToolContext, caller: Caller, tool: string, details: Record<string, unknown>): void => {
    context.loggers.audit.info({ tool, user: caller.oid, userName: caller.name, ...details }, 'tool');
};
