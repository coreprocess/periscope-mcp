import { PeriscopeError } from '../../core/errors.ts';
import { compileGlob, type Matcher } from '../../core/glob.ts';

/**
 * A query of a file tree source: a glob or prefix relative to the root, as for blobs. `**` matches across `/`, `*`
 * and `?` within one path segment; a pattern without wildcards is a prefix.
 */
export interface TreePattern {
    /** The directory the walk starts in: the pattern's literal part up to its last `/`. */
    start: string;
    /** Whether an entry's path matches. */
    matches: Matcher;
    /** Whether anything below a directory can match, so the walk enters it. */
    enters: Matcher;
}

/** Rejects paths that could leave the root or that no server stores: `.`/`..` segments and NUL. */
export const checkTreePath = (path: string): void => {
    if (path.includes('\0')) throw new PeriscopeError('invalid_argument', 'The path must not contain NUL');
    if (path.split('/').some((segment) => segment === '.' || segment === '..')) {
        throw new PeriscopeError('invalid_argument', "The path must not contain '.' or '..' segments");
    }
};

const segmentMatcher = (segment: string): Matcher =>
    /[*?]/.test(segment) ? compileGlob(segment).matches : (name) => name === segment;

export const compileTreePattern = (query: string): TreePattern => {
    const pattern = query
        .trim()
        .replace(/^\/+/, '')
        .replace(/\/{2,}/g, '/');
    checkTreePath(pattern);
    const glob = compileGlob(pattern);
    const lastSlash = glob.prefix.lastIndexOf('/');
    const start = lastSlash === -1 ? '' : glob.prefix.slice(0, lastSlash);
    if (!/[*?]/.test(pattern)) {
        const enters: Matcher = (directory) =>
            `${directory}/`.startsWith(pattern) || pattern.startsWith(`${directory}/`);
        return { start, matches: glob.matches, enters };
    }
    const segments = pattern.split('/');
    const matchers = segments.map(segmentMatcher);
    const anyDepthFrom = segments.findIndex((segment) => segment.includes('**'));
    const enters: Matcher = (directory) => {
        const names = directory === '' ? [] : directory.split('/');
        for (let i = 0; i < names.length; i++) {
            if (anyDepthFrom !== -1 && i >= anyDepthFrom) return true;
            // the last segment of the pattern names the entries themselves, so no directory that deep is entered
            if (i >= segments.length - 1 || !matchers[i]?.(names[i] as string)) return false;
        }
        return true;
    };
    return { start, matches: glob.matches, enters };
};
