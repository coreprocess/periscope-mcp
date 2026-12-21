import { QueryRejectedError } from '../../core/errors.ts';
import { BUILTIN_FUNCTIONS } from './functions.ts';

/**
 * Strict lexer and statement filter for MySQL and MariaDB. It reads a query the way the server's own lexer does,
 * and where the two could differ it rejects: executable comments, optimizer hints, identifiers that start with a
 * digit, characters it does not know. A query is one SELECT; every function it calls is a built-in
 * that only computes (`functions.ts`) or one the operator allowed.
 */

/** The two parts of the session's `sql_mode` that change where a string or a name ends. */
export interface LexMode {
    /** `ANSI_QUOTES`: `"…"` is a name, not a string. */
    ansiQuotes: boolean;
    /** `NO_BACKSLASH_ESCAPES`: a backslash in a string is a plain character. */
    noBackslashEscapes: boolean;
}

export type TokenType = 'word' | 'quoted' | 'string' | 'number' | 'variable' | 'param' | 'punct';

export interface Token {
    type: TokenType;
    /** Words are upper-cased; quoted names carry the name without its quotes. */
    value: string;
    depth: number;
    start: number;
    end: number;
    /** A comment stands between the token in front and this one. */
    afterComment: boolean;
}

const WHITESPACE = new Set([' ', '\t', '\n', '\r', '\v', '\f']);
const WORD_START = /[A-Za-z_$\p{L}]/u;
const WORD_PART = /[A-Za-z0-9_$\p{L}\p{M}\p{Nd}]/u;
const NUMBER = /(?:0x[0-9A-Fa-f]+|0b[01]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/y;
const VARIABLE = /@@?[A-Za-z0-9_$.]+/y;
const PUNCTUATION = new Set(['(', ')', ',', '.', '*', '+', '-', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', ';']);
/** Line breaks other than LF. The server ends a line comment at LF only, so one of these in a comment is rejected. */
const OTHER_LINE_BREAK = /\r(?!\n)|[\v\f\u0085\u2028\u2029]/;

/** End (exclusive) of a quoted run that starts at `start`; the quote doubles to escape itself. */
const quotedEnd = (sql: string, start: number, quote: string, backslashEscapes: boolean, what: string): number => {
    let i = start + 1;
    while (i < sql.length) {
        const ch = sql[i];
        if (ch === '\\' && backslashEscapes) {
            i += 2;
            continue;
        }
        if (ch === quote) {
            if (sql[i + 1] !== quote) return i + 1;
            i += 2;
            continue;
        }
        i++;
    }
    throw new QueryRejectedError(`Unterminated ${what}`);
};

const lineCommentEnd = (sql: string, start: number): number => {
    const newline = sql.indexOf('\n', start);
    const end = newline === -1 ? sql.length : newline;
    if (OTHER_LINE_BREAK.test(sql.slice(start, end + 1))) {
        throw new QueryRejectedError('Unsupported line break character in a comment');
    }
    return end;
};

export const lex = (sql: string, mode: LexMode): Token[] => {
    if (sql.includes('\0')) throw new QueryRejectedError('The query contains a NUL character');
    const tokens: Token[] = [];
    const n = sql.length;
    let depth = 0;
    let i = 0;
    let afterComment = false;
    const push = (type: TokenType, value: string, end: number): void => {
        tokens.push({ type, value, depth, start: i, end, afterComment });
        afterComment = false;
        i = end;
    };
    while (i < n) {
        const ch = sql[i] as string;
        const next = sql[i + 1];
        if (WHITESPACE.has(ch)) {
            i++;
            continue;
        }
        if (ch === '#') {
            i = lineCommentEnd(sql, i);
            afterComment = true;
            continue;
        }
        if (ch === '-' && next === '-') {
            // `--` starts a comment only in front of white space; `1--1` is two minus signs
            const after = sql[i + 2];
            if (after === undefined || WHITESPACE.has(after)) {
                i = lineCommentEnd(sql, i);
                afterComment = true;
                continue;
            }
            if (after < ' ') throw new QueryRejectedError(`Unexpected control character at position ${i + 2}`);
        }
        if (ch === '/' && next === '*') {
            const marker = sql[i + 2];
            if (marker === '!' || marker === '+' || (marker === 'M' && sql[i + 3] === '!')) {
                throw new QueryRejectedError(
                    'Executable comments (/*! … */) and optimizer hints (/*+ … */) are not allowed'
                );
            }
            const end = sql.indexOf('*/', i + 2);
            if (end === -1) throw new QueryRejectedError('Unterminated comment');
            i = end + 2;
            afterComment = true;
            continue;
        }
        if (ch === "'" || (ch === '"' && !mode.ansiQuotes)) {
            const end = quotedEnd(sql, i, ch, !mode.noBackslashEscapes, 'string literal');
            push('string', sql.slice(i, end), end);
            continue;
        }
        if (ch === '`' || ch === '"') {
            const end = quotedEnd(sql, i, ch, false, 'quoted identifier');
            push('quoted', sql.slice(i + 1, end - 1).replaceAll(ch + ch, ch), end);
            continue;
        }
        if (ch === '@') {
            VARIABLE.lastIndex = i;
            const match = VARIABLE.exec(sql);
            if (!match) throw new QueryRejectedError(`Unexpected '@' at position ${i}`);
            push('variable', match[0], i + match[0].length);
            continue;
        }
        if (ch === '?') {
            push('param', ch, i + 1);
            continue;
        }
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(next ?? ''))) {
            // after `name.` the server reads digits as a name (`db.1e5(…)` calls a function)
            if (ch === '.' && tokens.at(-1)?.end === i && ['word', 'quoted'].includes(tokens.at(-1)?.type ?? '')) {
                throw new QueryRejectedError(`A name that starts with a digit must be quoted (position ${i + 1})`);
            }
            NUMBER.lastIndex = i;
            const end = i + (NUMBER.exec(sql)?.[0].length ?? 1);
            // the server reads `1abc` as one name
            if (end < n && WORD_PART.test(sql[end] as string)) {
                throw new QueryRejectedError(`A name that starts with a digit must be quoted (position ${i})`);
            }
            push('number', sql.slice(i, end), end);
            continue;
        }
        if (WORD_START.test(ch)) {
            let end = i + 1;
            while (end < n && WORD_PART.test(sql[end] as string)) end++;
            push('word', sql.slice(i, end).toUpperCase(), end);
            continue;
        }
        if (PUNCTUATION.has(ch)) {
            if (ch === ')') {
                depth--;
                if (depth < 0) throw new QueryRejectedError('Unbalanced parentheses');
            }
            push('punct', ch, i + 1);
            if (ch === '(') depth++;
            continue;
        }
        throw new QueryRejectedError(`Unexpected character '${ch}' at position ${i}`);
    }
    if (depth !== 0) throw new QueryRejectedError('Unbalanced parentheses');
    return tokens;
};

/**
 * Words that have no place in a reading query. All are reserved, so a column of that name is written in backticks
 * and never reaches this list.
 */
const DENIED_WORDS = new Set([
    // results that leave the result set: files of the server host, variables of the session
    'INTO',
    'OUTFILE',
    'DUMPFILE',
    'INFILE',
    'LOAD',
    // statements that may follow a WITH clause, and their kin
    'UPDATE',
    'DELETE',
    'CREATE',
    'ALTER',
    'DROP',
    'RENAME',
    'GRANT',
    'REVOKE',
    'CALL',
    'KILL',
    // locking reads (LOCK IN SHARE MODE; FOR UPDATE falls to UPDATE, FOR SHARE is checked below)
    'LOCK',
    'UNLOCK',
    'HIGH_PRIORITY',
    // PROCEDURE ANALYSE()
    'PROCEDURE',
]);

/** Sequence access of MariaDB, also as `sequence.nextval`. Not reserved words, but nothing a reading query needs. */
const SEQUENCE_WORDS = new Set(['NEXTVAL', 'SETVAL']);

const isName = (token: Token | undefined): token is Token => token?.type === 'word' || token?.type === 'quoted';
const isPunct = (token: Token | undefined, value: string): boolean => token?.type === 'punct' && token.value === value;
const isWord = (token: Token | undefined, value: string): boolean => token?.type === 'word' && token.value === value;

/** Index of the `)` that closes the `(` at `open`. The lexer has balanced them. */
const closing = (tokens: Token[], open: number): number => {
    const depth = (tokens[open] as Token).depth;
    let i = open + 1;
    while (!(isPunct(tokens[i], ')') && (tokens[i] as Token).depth === depth)) i++;
    return i;
};

/**
 * `name (a, b)` that names columns instead of calling a function: after AS (`… AS t (a, b)`) or in front of
 * `AS (` (`WITH t (a, b) AS (…)`). Neither position can hold a function call.
 */
const namesColumns = (tokens: Token[], name: number): boolean => {
    const close = closing(tokens, name + 1);
    const inside = tokens.slice(name + 2, close);
    if (!inside.every((token, i) => (i % 2 === 0 ? isName(token) : isPunct(token, ',')))) return false;
    if (inside.length % 2 === 0) return false;
    return isWord(tokens[name - 1], 'AS') || (isWord(tokens[close + 1], 'AS') && isPunct(tokens[close + 2], '('));
};

/**
 * AGAINST of a full-text search, `MATCH (a, b) AGAINST (…)`: after MATCH and its columns nothing else can follow,
 * so the name is no function call even where the server has no function of that name (MariaDB).
 */
const closesMatch = (tokens: Token[], name: number): boolean => {
    if (!isWord(tokens[name], 'AGAINST') || !isPunct(tokens[name - 1], ')')) return false;
    const depth = (tokens[name - 1] as Token).depth;
    let open = name - 2;
    while (!(isPunct(tokens[open], '(') && (tokens[open] as Token).depth === depth)) open--;
    return isWord(tokens[open - 1], 'MATCH');
};

/** The dotted name that ends at token `last`, upper-cased: `db.fn` gives `DB.FN`. */
const qualifiedName = (tokens: Token[], last: number): string => {
    const parts = [(tokens[last] as Token).value.toUpperCase()];
    let i = last;
    while (isPunct(tokens[i - 1], '.') && isName(tokens[i - 2])) {
        i -= 2;
        parts.unshift((tokens[i] as Token).value.toUpperCase());
    }
    return parts.join('.');
};

export interface FunctionNames {
    /**
     * The reviewed functions and keywords (`functions.ts`) that this server answers to itself, as the inventory
     * found them: in front of a parenthesis none of them can mean a stored function.
     */
    builtins: ReadonlySet<string>;
    /** Upper-cased names of functions and views the operator allowed, with or without schema. */
    allowRoutines: ReadonlySet<string>;
}

/**
 * Rejects every function call that is neither a built-in that only computes nor allowed by the operator. An
 * allowed name without a schema allows the function in every schema; one with a schema only that call.
 */
export const checkFunctionCalls = (tokens: Token[], names: FunctionNames): void => {
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i] as Token;
        if (!isPunct(tokens[i + 1], '(')) continue;
        if (token.type === 'number') throw new QueryRejectedError(`Unexpected '(' after '${token.value}'`);
        if (!isName(token)) continue;
        const qualified = isPunct(tokens[i - 1], '.');
        const name = token.value.toUpperCase();
        if (token.type === 'word' && !qualified && names.builtins.has(name)) {
            // white space in front of the parenthesis keeps the built-in (the session has IGNORE_SPACE); a comment
            // there makes the server look for a stored function of that name
            if (BUILTIN_FUNCTIONS.has(name) && (tokens[i + 1] as Token).afterComment) {
                throw new QueryRejectedError(
                    `A comment between '${name}' and its parenthesis is not allowed: write ${name}(…)`
                );
            }
            continue;
        }
        if (names.allowRoutines.has(name) || names.allowRoutines.has(qualifiedName(tokens, i))) continue;
        if (!qualified && (namesColumns(tokens, i) || closesMatch(tokens, i))) continue;
        throw new QueryRejectedError(
            `'${qualifiedName(tokens, i)}' is not a function this source lets a query call: it is no built-in function of this server that only computes. A stored or loadable function may do more than read, and so may a built-in like GET_LOCK, SLEEP or LOAD_FILE. The operator can allow a reviewed function with ALLOW_ROUTINES`
        );
    }
};

export interface CheckOptions extends LexMode, FunctionNames {}

export interface CheckedStatement {
    /** The SQL around its `?` placeholders, without the trailing `;`: one part more than there are placeholders. */
    parts: string[];
    /** Upper-cased names (every part of qualified names), for matching blocked views. */
    identifiers: Set<string>;
}

export const checkReadOnlyStatement = (input: string, options: CheckOptions): CheckedStatement => {
    const tokens = lex(input, options);
    const last = tokens.at(-1);
    const trailing = last && isPunct(last, ';') ? tokens.pop() : undefined;
    if (tokens.length === 0) throw new QueryRejectedError('Empty statement');
    if (tokens.some((token) => isPunct(token, ';'))) {
        throw new QueryRejectedError('Only one statement is allowed (no ";" inside the statement)');
    }
    const first = tokens.find((token) => !isPunct(token, '('));
    if (!isWord(first, 'SELECT') && !isWord(first, 'WITH')) {
        throw new QueryRejectedError(`Only SELECT queries are allowed (statement starts with '${first?.value ?? ''}')`);
    }

    const identifiers = new Set<string>();
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i] as Token;
        if (isName(token)) identifiers.add(token.value.toUpperCase());
        if (token.type !== 'word') continue;
        const next = tokens[i + 1];
        if (DENIED_WORDS.has(token.value) || SEQUENCE_WORDS.has(token.value)) {
            throw new QueryRejectedError(`'${token.value}' is not allowed in a read-only query`);
        }
        if (token.value === 'SET' && !isWord(tokens[i - 1], 'CHARACTER') && !isWord(tokens[i - 1], 'CHAR')) {
            throw new QueryRejectedError("'SET' is not allowed in a read-only query");
        }
        if ((token.value === 'INSERT' || token.value === 'REPLACE') && !isPunct(next, '(')) {
            throw new QueryRejectedError(`'${token.value}' is not allowed in a read-only query`);
        }
        if (token.value === 'FOR' && isWord(next, 'SHARE')) {
            throw new QueryRejectedError('Locking reads (FOR SHARE, FOR UPDATE) are not allowed');
        }
        if (token.value === 'VALUE' && isWord(next, 'FOR')) {
            throw new QueryRejectedError('NEXT VALUE FOR changes the sequence and is not allowed');
        }
    }
    checkFunctionCalls(tokens, options);

    const parts: string[] = [];
    let from = 0;
    for (const token of tokens) {
        if (token.type !== 'param') continue;
        parts.push(input.slice(from, token.start));
        from = token.end;
    }
    parts.push(trailing ? input.slice(from, trailing.start) + input.slice(trailing.end) : input.slice(from));
    return { parts, identifiers };
};

/**
 * A value as a literal for a session of that mode. The connection speaks utf8mb4, where no byte of a character
 * looks like a quote or a backslash, so doubling the two is all it takes to keep text inside its quotes.
 */
export const literal = (value: string | number | boolean | null, mode: LexMode): string => {
    if (value === null) return 'NULL';
    if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
    if (typeof value === 'string') {
        if (value.includes('\0')) throw new QueryRejectedError('A text parameter must not contain a NUL character');
        const escaped = mode.noBackslashEscapes ? value : value.replaceAll('\\', '\\\\');
        return `'${escaped.replaceAll("'", "''")}'`;
    }
    if (!Number.isFinite(value)) throw new QueryRejectedError('A number parameter must be finite');
    // in parentheses, so a minus sign cannot join one in front of it to start a comment
    return `(${value})`;
};

/** The statement with its placeholders filled in. */
export const bindParameters = (
    parts: string[],
    values: (string | number | boolean | null)[],
    mode: LexMode
): string => {
    if (values.length !== parts.length - 1) {
        throw new QueryRejectedError(
            `The query has ${parts.length - 1} placeholder(s) but params has ${values.length} value(s)`
        );
    }
    return parts.map((part, i) => (i === 0 ? part : ` ${literal(values[i - 1] ?? null, mode)} ${part}`)).join('');
};
