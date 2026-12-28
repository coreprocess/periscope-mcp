/**
 * Glob matching for blob names: `**` matches across `/`, `*` and `?` stay within one segment.
 * A pattern without wildcards (or ending in `/`) is treated as a prefix.
 *
 * Patterns come from callers, so matching never uses a backtracking regex: the matcher tracks the set of
 * pattern positions reachable after each character, which takes O(name × pattern) time for any pattern. That
 * is paid for every name, on the thread that serves requests. So a pattern has a longest length, wildcards that
 * say together what one of them says are made one, and a name that is shorter than what the pattern asks for is
 * not read: of a pattern that can match a name, a few positions are left for each character of the name.
 * Whoever holds a pattern against many names lets other requests have their turn in between (`turns.ts`).
 */

import { PeriscopeError } from './errors.ts';

/** The longest glob and the longest filter. Patterns people and agents write stay below a few hundred characters. */
export const MAX_PATTERN_CHARS = 4096;

const checkLength = (pattern: string, what: 'glob' | 'filter'): void => {
    if (pattern.length <= MAX_PATTERN_CHARS) return;
    throw new PeriscopeError(
        'invalid_argument',
        `The ${what} is ${pattern.length} characters long; a ${what} may have at most ${MAX_PATTERN_CHARS} characters`
    );
};

/** Refuses a `describe` filter that is longer than a filter may be, wherever it is turned into a pattern. */
export const checkFilterLength = (filter: string | undefined): void => {
    if (filter) checkLength(filter, 'filter');
};

type WildcardToken =
    | { kind: 'char'; value: string }
    | { kind: 'one'; crossesSlash: boolean }
    | { kind: 'star'; crossesSlash: boolean }
    /** Consumes nothing: continues both at the next position and at `skipTo` (an optional group). */
    | { kind: 'split'; skipTo: number };

export type Matcher = (name: string) => boolean;

const ANY_SEGMENTS: WildcardToken[] = [
    { kind: 'star', crossesSlash: true },
    { kind: 'char', value: '/' },
];

/**
 * The same pattern in fewer positions. Stars in a row match what the widest of them matches; any number of whole
 * segments (`**` with its slash) twice is what it is once; and beside a `**`, which matches anything, it adds nothing.
 */
const simplified = (tokens: WildcardToken[]): WildcardToken[] => {
    const kept: WildcardToken[] = [];
    // a `**/` is three positions: the split, its star and its slash
    const endsWithSegments = (): boolean => kept.at(-3)?.kind === 'split';
    const endsWithAnything = (): boolean => {
        const last = kept.at(-1);
        return last?.kind === 'star' && last.crossesSlash;
    };
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i] as WildcardToken;
        if (token.kind === 'split') {
            if (!endsWithAnything() && !endsWithSegments()) {
                kept.push({ kind: 'split', skipTo: kept.length + 3 }, ...ANY_SEGMENTS);
            }
            i += 2;
            continue;
        }
        if (token.kind !== 'star') {
            kept.push(token);
            continue;
        }
        if (token.crossesSlash) while (endsWithSegments()) kept.length -= 3;
        const last = kept.at(-1);
        if (last?.kind !== 'star') kept.push(token);
        else if (token.crossesSlash) kept[kept.length - 1] = token;
    }
    return kept;
};

/** How many characters a name has at least that the pattern matches: one for each position that takes one. */
const shortestMatch = (tokens: WildcardToken[]): number => {
    let characters = 0;
    for (let i = 0; i < tokens.length; i++) {
        const { kind } = tokens[i] as WildcardToken;
        // a `**/` may match nothing
        if (kind === 'split') i += 2;
        else if (kind !== 'star') characters++;
    }
    return characters;
};

const matcherOf = (pattern: WildcardToken[], ignoreCase: boolean): Matcher => {
    const tokens = simplified(pattern);
    const end = tokens.length;
    const shortest = shortestMatch(tokens);
    const close = (states: Uint8Array): void => {
        for (let i = 0; i < end; i++) {
            if (!states[i]) continue;
            const token = tokens[i] as WildcardToken;
            if (token.kind === 'star' || token.kind === 'split') states[i + 1] = 1;
            if (token.kind === 'split') states[token.skipTo] = 1;
        }
    };
    return (input) => {
        const name = ignoreCase ? input.toLowerCase() : input;
        // a position takes a whole character, which is one or two units of the name's length
        if (shortest > name.length) return false;
        let states = new Uint8Array(end + 1);
        states[0] = 1;
        close(states);
        for (const char of name) {
            const next = new Uint8Array(end + 1);
            let alive = false;
            for (let i = 0; i < end; i++) {
                if (!states[i]) continue;
                const token = tokens[i] as WildcardToken;
                if (token.kind === 'split') continue;
                const fits = token.kind === 'char' ? char === token.value : token.crossesSlash || char !== '/';
                if (!fits) continue;
                next[token.kind === 'star' ? i : i + 1] = 1;
                alive = true;
            }
            if (!alive) return false;
            close(next);
            states = next;
        }
        return states[end] === 1;
    };
};

export interface CompiledGlob {
    /** Longest literal prefix, used to narrow the server-side listing. */
    prefix: string;
    matches: Matcher;
}

export const compileGlob = (pattern: string): CompiledGlob => {
    checkLength(pattern, 'glob');
    const normalized = pattern.replace(/^\/+/, '');
    const firstWildcard = normalized.search(/[*?]/);
    if (firstWildcard === -1) {
        return { prefix: normalized, matches: (name) => name.startsWith(normalized) };
    }
    const tokens: WildcardToken[] = [];
    const chars = [...normalized];
    for (let i = 0; i < chars.length; i++) {
        const char = chars[i] as string;
        if (char === '*' && chars[i + 1] === '*') {
            // `**/` matches zero or more whole segments, a bare `**` anything
            const slashAfter = chars[i + 2] === '/';
            if (slashAfter) tokens.push({ kind: 'split', skipTo: tokens.length + 3 });
            tokens.push({ kind: 'star', crossesSlash: true });
            if (slashAfter) tokens.push({ kind: 'char', value: '/' });
            i += slashAfter ? 2 : 1;
        } else if (char === '*') {
            tokens.push({ kind: 'star', crossesSlash: false });
        } else if (char === '?') {
            tokens.push({ kind: 'one', crossesSlash: false });
        } else {
            tokens.push({ kind: 'char', value: char });
        }
    }
    return { prefix: normalized.slice(0, firstWildcard), matches: matcherOf(tokens, false) };
};

/** A `describe` filter: `*` and `?` match any characters, case-insensitive; no filter matches everything. */
export const compileFilter = (filter: string | undefined): Matcher => {
    if (!filter) return () => true;
    checkLength(filter, 'filter');
    const tokens = [...filter.toLowerCase()].map((char): WildcardToken => {
        if (char === '*') return { kind: 'star', crossesSlash: true };
        if (char === '?') return { kind: 'one', crossesSlash: true };
        return { kind: 'char', value: char };
    });
    return matcherOf(tokens, true);
};
