import { QueryRejectedError } from '../../core/errors.ts';

/**
 * The check of a Log Analytics source that must stay within its own workspace or resource
 * (`ALLOW_CROSS_RESOURCE=false`, concept §7.3). KQL names another place to read from with a function call:
 * `workspace("…")`, `app("…")` and `resource("…")` for other workspaces and resources, `adx("…")` and `arg("")` for
 * Azure Data Explorer and Resource Graph, `cluster("…")` and `database("…")` in Kusto proper. A query that calls one
 * of them is rejected, wherever in its text; one the lexer cannot read to its end is rejected too.
 */

const CROSS_RESOURCE_FUNCTIONS = new Set(['workspace', 'app', 'resource', 'adx', 'arg', 'cluster', 'database']);

interface Token {
    kind: 'name' | 'text' | 'other';
    value: string;
}

const MULTI_LINE_QUOTES = ['```', '~~~'];

/** Splits KQL into names, string literals and everything else; comments and blanks are left out. */
export const lexKql = (kql: string): Token[] => {
    const tokens: Token[] = [];
    let at = 0;
    while (at < kql.length) {
        const char = kql[at] as string;
        if (/\s/.test(char)) {
            at++;
        } else if (kql.startsWith('//', at)) {
            const end = kql.indexOf('\n', at);
            at = end === -1 ? kql.length : end;
        } else if (MULTI_LINE_QUOTES.some((quote) => kql.startsWith(quote, at))) {
            const end = kql.indexOf(kql.slice(at, at + 3), at + 3);
            if (end === -1) throw new QueryRejectedError('Unterminated multi-line string');
            tokens.push({ kind: 'text', value: kql.slice(at + 3, end) });
            at = end + 3;
        } else if (char === '"' || char === "'") {
            // after @ a quote is written twice inside the string; otherwise a backslash escapes the next character
            const verbatim = kql[at - 1] === '@';
            let end = at + 1;
            let value = '';
            for (;;) {
                const next = kql[end];
                if (next === undefined || next === '\n' || next === '\r') {
                    throw new QueryRejectedError('Unterminated string');
                }
                if (next === char && verbatim && kql[end + 1] === char) {
                    value += char;
                    end += 2;
                } else if (next === char) {
                    break;
                } else if (next === '\\' && !verbatim) {
                    value += kql[end + 1] ?? '';
                    end += 2;
                } else {
                    value += next;
                    end++;
                }
            }
            tokens.push({ kind: 'text', value });
            at = end + 1;
        } else if (/[A-Za-z_]/.test(char)) {
            const name = /^[A-Za-z0-9_]+/.exec(kql.slice(at))?.[0] as string;
            tokens.push({ kind: 'name', value: name });
            at += name.length;
        } else {
            tokens.push({ kind: 'other', value: char });
            at++;
        }
    }
    return tokens;
};

/** The first function a query calls that reads from another workspace, resource, cluster or service. */
export const crossResourceCall = (kql: string): string | undefined => {
    const tokens = lexKql(kql);
    const is = (index: number, value: string): boolean =>
        tokens[index]?.kind === 'other' && tokens[index]?.value === value;
    for (const [index, token] of tokens.entries()) {
        // a name may also be written in brackets and quotes: ['workspace']
        const quoted = token.kind === 'text' && is(index - 1, '[') && is(index + 1, ']');
        const called = token.kind === 'name' ? is(index + 1, '(') : quoted && is(index + 2, '(');
        const name = token.value.trim().toLowerCase();
        if (called && CROSS_RESOURCE_FUNCTIONS.has(name)) return name;
    }
    return undefined;
};

/** Rejects a query that names another place to read from. */
export const checkOwnResourceOnly = (kql: string): void => {
    const call = crossResourceCall(kql);
    if (call) {
        throw new QueryRejectedError(
            `${call}() reads from another workspace, resource or service; this source is limited to its own (ALLOW_CROSS_RESOURCE=false)`
        );
    }
};
