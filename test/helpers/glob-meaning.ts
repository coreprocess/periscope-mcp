/**
 * What a glob and a `describe` filter mean, written down a second time and in another way than `src/core/glob.ts`
 * does it: no positions and nothing made simpler, each piece of the pattern is tried at every place of the name
 * where it could end. The tests hold the matcher against it.
 */

type Piece = 'segments' | 'anything' | 'within a segment' | 'one in a segment' | 'any one' | { char: string };

const fits = (pieces: Piece[], name: string): boolean => {
    const chars = [...name];
    const known = new Map<number, boolean>();
    const from = (piece: number, at: number): boolean => {
        if (piece === pieces.length) return at === chars.length;
        const key = piece * (chars.length + 1) + at;
        const before = known.get(key);
        if (before !== undefined) return before;
        const answer = tried(pieces[piece] as Piece, piece + 1, at);
        known.set(key, answer);
        return answer;
    };
    const tried = (piece: Piece, next: number, at: number): boolean => {
        if (piece === 'one in a segment') return at < chars.length && chars[at] !== '/' && from(next, at + 1);
        if (piece === 'any one') return at < chars.length && from(next, at + 1);
        if (typeof piece === 'object') return chars[at] === piece.char && from(next, at + 1);
        if (piece === 'segments') {
            // no segment, or any number of whole ones: whatever ends with a slash
            if (from(next, at)) return true;
            for (let end = at + 1; end <= chars.length; end++) {
                if (chars[end - 1] === '/' && from(next, end)) return true;
            }
            return false;
        }
        for (let end = at; end <= chars.length; end++) {
            if (from(next, end)) return true;
            if (piece === 'within a segment' && chars[end] === '/') return false;
        }
        return false;
    };
    return from(0, 0);
};

/** Whether a glob matches a name: `**` with its slash is any number of whole segments, `**` anything, `*` and `?` stay in a segment. */
export const globMeans = (pattern: string, name: string): boolean => {
    const normalized = pattern.replace(/^\/+/, '');
    // without wildcards a pattern is a prefix
    if (!/[*?]/.test(normalized)) return name.startsWith(normalized);
    const chars = [...normalized];
    const pieces: Piece[] = [];
    for (let i = 0; i < chars.length; i++) {
        const char = chars[i] as string;
        if (char === '*' && chars[i + 1] === '*') {
            const segments = chars[i + 2] === '/';
            pieces.push(segments ? 'segments' : 'anything');
            i += segments ? 2 : 1;
        } else if (char === '*') pieces.push('within a segment');
        else if (char === '?') pieces.push('one in a segment');
        else pieces.push({ char });
    }
    return fits(pieces, name);
};

/** Whether a `describe` filter matches a name: `*` is anything, `?` any one character, and case does not count. */
export const filterMeans = (filter: string, name: string): boolean => {
    if (!filter) return true;
    const pieces = [...filter.toLowerCase()].map((char): Piece => {
        if (char === '*') return 'anything';
        if (char === '?') return 'any one';
        return { char };
    });
    return fits(pieces, name.toLowerCase());
};
