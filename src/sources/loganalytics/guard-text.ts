import { QueryRejectedError } from '../../core/errors.ts';

/**
 * The text layer of the cross-resource check (`guard.ts`): it reads a query as plain text, without any grammar,
 * so that it holds where the parser of the other layer and Log Analytics should ever read a query differently. It
 * shares no code and no list with the parser layer (`guard-parser.ts`); a unit test holds the two sets of lists
 * against each other. It runs in the worker thread of the parser, before the parser (`guard-layers.ts`).
 *
 * It rejects text that readers are known to split differently, and text that looks like one of the constructs
 * which read from outside the workspace or send something out. For the seven functions that name another
 * workspace, resource, cluster or service it says where the text looks like a call of one; `guard-layers.ts`
 * compares that with the calls the parser found.
 *
 * It does not know what is a string or a comment. So it also turns down harmless queries: one with `workspace(`
 * in a string or a comment, one with the word `evaluate` in a comment, one with a column named like one of the
 * functions right before a parenthesis or a bracket. And it looks for its words in any case of their letters:
 * Kusto tells capital letters from small ones, and this layer is there for a reader that does not.
 *
 * Its cost grows with the length of the text and no faster. Every part passes over the text once, or looks at
 * each place once for all the places it starts from together; the comment of each part says why.
 */

/** The functions of KQL that name another workspace, resource, cluster or service to read from. */
const CROSS_RESOURCE_FUNCTIONS = ['workspace', 'app', 'resource', 'adx', 'arg', 'cluster', 'database'];

/** Words that read from outside the workspace when a parenthesis follows them, whatever signs stand in between. */
const REJECTED_BEFORE_PARENTHESIS = [
    'externaldata',
    'external_data',
    'inline_external_table',
    'external_table',
    'stored_query_result',
    'graph',
];

/**
 * The plugins that are not accepted behind `evaluate`. Here they are rejected as the name of a call, wherever it
 * stands (`invoke http_request(…)`, `print python(…)`): Kusto refuses such a call, another reader may not.
 */
const REJECTED_PLUGINS = [
    'ai_chat_completion',
    'ai_chat_completion_prompt',
    'ai_embed_text',
    'ai_embeddings',
    'azure_digital_twins_query_request',
    'cosmosdb_sql_request',
    'csharp',
    'dax_request',
    'estimate_rows_count',
    'execute_query',
    'execute_show_command',
    'external_datatable',
    'http_request',
    'http_request_post',
    'identity',
    'identity_v3',
    'infer_storage_schema',
    'infer_storage_schema_with_suggestions',
    'mysql_request',
    'postgresql_request',
    'python',
    'r',
    'sql_request',
];

/** Words that are rejected wherever they stand. */
const REJECTED_WORDS = [
    'entity_group',
    'macro-expand',
    'contextual_data_table',
    'execute_and_cache',
    'materialized-view-combine',
];

/** Statements that are rejected: the first word with the second right behind it. */
const REJECTED_STATEMENTS = [
    { first: 'alias', second: 'database', does: 'gives another database a name' },
    { first: 'declare', second: 'pattern', does: 'leaves it to the sender of a query what a name stands for' },
];

/**
 * The functions that read a table or a view by the name in a string, each with what its second argument looks
 * like: a data scope in quotes (`"hotcache"`), a time span (`10m`).
 */
const FUNCTIONS_OF_A_NAME = [
    { name: 'table', second: `"[A-Za-z]+"|'[A-Za-z]+'` },
    { name: 'materialized_view', second: '[0-9][0-9A-Za-z.]*' },
];

/**
 * The plugins that may follow `evaluate`: the ones that only compute on the rows and arguments they are given.
 * Every other word after `evaluate` rejects the query.
 */
const ALLOWED_PLUGINS = new Set([
    'active_users_count',
    'activity_counts_metrics',
    'activity_engagement',
    'activity_metrics',
    'autocluster',
    'bag_unpack',
    'basket',
    'dcount_intersect',
    'diffpatterns',
    'diffpatterns_text',
    'funnel_sequence',
    'funnel_sequence_completion',
    'geo_line_lookup',
    'geo_polygon_lookup',
    'ipv4_lookup',
    'ipv6_lookup',
    'narrow',
    'new_activity_metrics',
    'pivot',
    'preview',
    'rolling_percentile',
    'rows_near',
    'schema_merge',
    'sequence_detect',
    'session_count',
    'sliding_window_counts',
]);

/** The lists of this layer, for the test that holds them against the lists of the parser layer. */
export const TEXT_LAYER_LISTS = {
    crossResourceFunctions: CROSS_RESOURCE_FUNCTIONS,
    rejectedBeforeParenthesis: REJECTED_BEFORE_PARENTHESIS,
    rejectedPlugins: REJECTED_PLUGINS,
    rejectedWords: REJECTED_WORDS,
    rejectedStatements: REJECTED_STATEMENTS.map(({ first, second }) => `${first} ${second}`),
    functionsOfAName: FUNCTIONS_OF_A_NAME.map(({ name }) => name),
    allowedPlugins: [...ALLOWED_PLUGINS],
};

/**
 * Characters that cannot be seen, or that one reader takes for a blank or the end of a line and another does not:
 * control and format characters (a lone carriage return, U+0085, U+200B, U+180E, U+FEFF, …), the line and
 * paragraph separators, every space but the plain one, and half a surrogate pair.
 */
const UNSEEN_CHARACTER = /(?![\t\n ]|\r\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Zs}\p{Cs}]/u;

/** A line that starts with `#` is a directive to Kusto's tools, and read to its end without regard to quotes. */
const DIRECTIVE_LINE = /^[ \t]*#/m;

const LINE_FEED = 10;
const SLASH = 47;

const isBlank = (code: number): boolean => code === 32 || code === 9 || code === LINE_FEED || code === 13;

const isWordCharacter = (code: number): boolean =>
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

/**
 * One of some words as a word of its own, in any case. A search with it passes over the text once: a word can
 * start only where no letter, digit or underscore stands before, and the words are a fixed list.
 */
const wordOf = (words: string[]): RegExp => new RegExp(`(?<![A-Za-z0-9_])(?:${words.join('|')})(?![A-Za-z0-9_])`, 'gi');

const FUNCTION_NAME = wordOf(CROSS_RESOURCE_FUNCTIONS);
/** Names with two underscores in front are Kusto's own internals; one of them calls any function by its name. */
const REJECTED_CALL = wordOf([...REJECTED_BEFORE_PARENTHESIS, '__[A-Za-z0-9_]*']);
const REJECTED_PLUGIN = wordOf(REJECTED_PLUGINS);
const REJECTED_WORD = wordOf(REJECTED_WORDS);
const STATEMENTS = REJECTED_STATEMENTS.map((statement) => ({ ...statement, word: wordOf([statement.first]) }));
const EVALUATE = wordOf(['evaluate']);
const FUNCTION_OF_A_NAME = wordOf(FUNCTIONS_OF_A_NAME.map(({ name }) => name));
/**
 * A word from its first character outside ASCII on: Kusto has no such names, and some readers fold such letters
 * to plain ones.
 */
const WORD_BEYOND_ASCII = /[\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*/g;

/**
 * A name in brackets as everyone reads it alike: one string in plain quotes, of ASCII and without a backslash. A
 * search reads no character twice for the same kind of quote: what it reads behind a bracket ends at the next such
 * quote, and no later than 200 characters on.
 */
const PLAINLY_QUOTED_NAME = /\[(?:'[\x20-\x26\x28-\x5b\x5d-\x7e]{0,200}'|"[\x20\x21\x23-\x5b\x5d-\x7e]{0,200}")\]/g;

/**
 * How a regular expression says how often something repeats: `{3}`, `{2,}`, `{2,5}`. Such braces hold no name. A
 * search reads the digits behind a brace once: no brace stands among them.
 */
const REPETITION = /\{[0-9]+(?:,[0-9]*)?\}/g;

/**
 * What stands behind `table` or `materialized_view` where it is accepted, by the name of the function: one string
 * in plain quotes that holds a plain name, and at most the second argument of that function. Tried at one place,
 * it reads the blanks and the name behind it and nothing further.
 */
const ARGUMENTS_OF_A_PLAIN_NAME = new Map(
    FUNCTIONS_OF_A_NAME.map(({ name, second }) => [
        name,
        new RegExp(
            `(?:'\\]|"\\])?[ \\t\\r\\n]*\\([ \\t\\r\\n]*(?:"[A-Za-z0-9_]+"|'[A-Za-z0-9_]+')[ \\t\\r\\n]*(?:,[ \\t\\r\\n]*(?:${second})[ \\t\\r\\n]*)?\\)`,
            'y'
        ),
    ])
);
/** A blank, a parenthesis and a letter, as in a comment that says `the table (see below)`. */
const PARENTHESIS_IN_PROSE = /[ \t\r\n]+\([ \t\r\n]*[A-Za-z]/y;

/** The longest word that is read behind `evaluate`: longer than every plugin's name. */
const MAX_PLUGIN_CHARS = 60;

const WITHIN_THE_WORKSPACE = 'a query through this source stays within its workspace';

/**
 * Said where a word before a parenthesis is refused: the name of a resource group may hold parentheses and letters
 * outside ASCII, so the resource ID of a workspace the query may well name can read like a call. The workspace ID
 * holds neither.
 */
export const BY_WORKSPACE_ID =
    'Where this text is part of the resource ID of a workspace, name the workspace by its workspace ID (the GUID) instead';

const codePoint = (character: string): string =>
    `U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`;

const matchesAt = (pattern: RegExp, kql: string, at: number): boolean => {
    pattern.lastIndex = at;
    return pattern.test(kql);
};

/** Where the line of each place ends: at its line break, or at the end of the text. */
type LineEnds = (at: number) => number;

/** One pass from the end of the text, made when the first place is asked for. */
const lineEndsOf = (kql: string): LineEnds => {
    let ends: Int32Array | undefined;
    const read = (): Int32Array => {
        const found = new Int32Array(kql.length + 1);
        let end = kql.length;
        for (let at = kql.length; at >= 0; at--) {
            if (kql.charCodeAt(at) === LINE_FEED) end = at;
            found[at] = end;
        }
        return found;
    };
    return (at) => {
        ends ??= read();
        return ends[at] ?? kql.length;
    };
};

/**
 * Tells whether a character follows a place in the text, with nothing in between but characters that `skipped`
 * accepts, and comments. Whether `//` starts a comment depends on what stands around it, which is not known here,
 * so both readings count: the rest of the line as a comment, and as text like any other.
 *
 * The answers for all places are found in one pass from the end of the text, made when the first is asked for:
 * each place takes its answer from the place behind it, or from the end of its line.
 */
const finderOf = (kql: string, sought: string, skipped: (code: number) => boolean): ((from: number) => boolean) => {
    const soughtCode = sought.charCodeAt(0);
    const commentIsText = skipped(SLASH);
    const read = (): Uint8Array => {
        // with every `//` read as text, and in both readings
        const asText = new Uint8Array(kql.length + 1);
        const follows = new Uint8Array(kql.length + 1);
        let lineEnd = kql.length;
        for (let at = kql.length - 1; at >= 0; at--) {
            const code = kql.charCodeAt(at);
            if (code === LINE_FEED) lineEnd = at;
            if (code === soughtCode) {
                asText[at] = 1;
                follows[at] = 1;
                continue;
            }
            const next = skipped(code) ? at + 1 : kql.length;
            asText[at] = asText[next] ?? 0;
            if (code === SLASH && kql.charCodeAt(at + 1) === SLASH) {
                follows[at] = (commentIsText && asText[at] === 1) || follows[lineEnd] === 1 ? 1 : 0;
            } else {
                follows[at] = follows[next] ?? 0;
            }
        }
        return follows;
    };
    let follows: Uint8Array | undefined;
    return (from) => {
        follows ??= read();
        return follows[from] === 1;
    };
};

/** The finders of one text. Each is made once, however many checks ask it. */
const findersOf = (kql: string) => ({
    /** A parenthesis follows, after blanks. */
    opens: finderOf(kql, '(', isBlank),
    /** A parenthesis follows, after characters that are no letter, digit or underscore. */
    opensAfterSigns: finderOf(kql, '(', (code) => !isWordCharacter(code)),
    /** A parenthesis follows, after blanks and what closes a name in brackets: `name(`, `['name'] (`. */
    opensAfterQuoting: finderOf(kql, '(', (code) => isBlank(code) || code === 39 || code === 34 || code === 93),
    /** A bracket follows, after blanks, closing parentheses and dots. */
    indexed: finderOf(kql, '[', (code) => isBlank(code) || code === 41 || code === 46),
    /** A statement ends, after blanks and closing parentheses. */
    ends: finderOf(kql, ';', (code) => isBlank(code) || code === 41),
    /** A brace closes, after blanks and closing parentheses. */
    closes: finderOf(kql, '}', (code) => isBlank(code) || code === 41),
});

type Finders = ReturnType<typeof findersOf>;

/**
 * Where the last character before a place stands that is no blank, and with `pastParentheses` no opening
 * parenthesis either; -1 where there is none. Where it stands on an earlier line that holds `//`, it is not known
 * what is a comment there, and the answer is `undefined`.
 *
 * It reads the blanks before the place, and once the line it arrives at. It is asked for places with other
 * characters between them, so no blank is read for two places, and a line for at most one place in each way of
 * asking.
 */
const lastBefore = (kql: string, place: number, pastParentheses: boolean): number | undefined => {
    let at = place - 1;
    let onEarlierLine = false;
    for (; at >= 0; at--) {
        const code = kql.charCodeAt(at);
        if (code === LINE_FEED) onEarlierLine = true;
        else if (!isBlank(code) && !(pastParentheses && code === 40)) break;
    }
    if (at < 0 || !onEarlierLine) return at;
    const lineStart = kql.lastIndexOf('\n', at) + 1;
    return kql.slice(lineStart, at + 1).includes('//') ? undefined : at;
};

/**
 * Whether the bracket that closes at a place may hold a name: a string ends right before it (with a quote, a
 * backtick or a tilde, as Kusto's strings do), or it holds one plain word. The character class of a regular
 * expression (`[a-z]`, `[^/]`) is neither. It reads the blanks and the word before the bracket, which stand before
 * no other.
 */
const mayHoldAName = (kql: string, closing: number): boolean => {
    const last = lastBefore(kql, closing, false);
    if (last === undefined) return true;
    const code = kql.charCodeAt(last);
    if (code === 39 || code === 34 || code === 96 || code === 126) return true;
    if (!isWordCharacter(code)) return false;
    let start = last;
    while (start > 0 && isWordCharacter(kql.charCodeAt(start - 1))) start--;
    const opening = lastBefore(kql, start, false);
    return opening === undefined || kql.charAt(opening) === '[';
};

/**
 * Rejects a call of a function by a name in brackets or braces, unless the name is written as `['name']` or
 * `["name"]`: Kusto also takes prefixed strings, several strings in a row and names in braces there, and what such
 * a name comes to is not read here. Each closing bracket and brace is looked at once.
 */
const checkCallsByQuotedName = (kql: string, { opens }: Finders): void => {
    const holdsNoName = new Set<number>();
    for (const match of kql.matchAll(PLAINLY_QUOTED_NAME)) {
        const end = match.index + match[0].length;
        holdsNoName.add(end - 1);
        // names with two underscores in front are Kusto's own internals, whatever follows the underscores
        if (match[0].slice(2).trimStart().startsWith('__') && opens(end)) {
            throw new QueryRejectedError(
                `The text reads like a call of an internal function of Kusto, by a name in brackets that starts with two underscores (at character ${match.index + 1}); ` +
                    `${WITHIN_THE_WORKSPACE}`
            );
        }
    }
    for (const match of kql.matchAll(REPETITION)) holdsNoName.add(match.index + match[0].length - 1);
    for (const { index } of kql.matchAll(/[\]}]/g)) {
        if (holdsNoName.has(index) || !opens(index + 1)) continue;
        if (kql[index] === ']' && !mayHoldAName(kql, index)) continue;
        throw new QueryRejectedError(
            `A parenthesis follows a name in brackets or braces (at character ${index + 1}), which may call a function; ` +
                'call a function by its plain name, or by [\'name\'] or ["name"] in letters of ASCII and without a backslash'
        );
    }
};

/**
 * Rejects a word with a character outside ASCII in it right before a parenthesis: it may call a function. The
 * words do not overlap, so the search passes over the text once.
 */
const checkCallsBeyondAscii = (kql: string, { opens }: Finders): void => {
    for (const match of kql.matchAll(WORD_BEYOND_ASCII)) {
        if (!opens(match.index + match[0].length)) continue;
        throw new QueryRejectedError(
            `A parenthesis follows a word with a character outside ASCII (at character ${match.index + 1}), which may call a function; ` +
                `the names of functions are written in letters of ASCII. ${BY_WORKSPACE_ID}`
        );
    }
};

/** Rejects the words that stand for a construct which reads from outside the workspace or sends something out. */
const checkRejectedWords = (kql: string, { opensAfterSigns, opensAfterQuoting }: Finders): void => {
    for (const match of kql.matchAll(REJECTED_WORD)) {
        throw new QueryRejectedError(
            `The query holds ${match[0].toLowerCase()} (at character ${match.index + 1}), which reads from outside the query, runs it over other clusters, databases or workspaces, or is no documented part of KQL; ` +
                `${WITHIN_THE_WORKSPACE}, and so does one that only holds the word`
        );
    }
    for (const match of kql.matchAll(REJECTED_CALL)) {
        if (!opensAfterSigns(match.index + match[0].length)) continue;
        throw new QueryRejectedError(
            `The text reads like ${match[0].toLowerCase()}(…) at character ${match.index + 1}, which reads from outside the workspace or is an internal function of Kusto; ` +
                `${WITHIN_THE_WORKSPACE}, and so does one that only holds this text, for example in a string or a comment. ${BY_WORKSPACE_ID}`
        );
    }
    for (const match of kql.matchAll(REJECTED_PLUGIN)) {
        if (!opensAfterQuoting(match.index + match[0].length)) continue;
        throw new QueryRejectedError(
            `The text reads like a call of ${match[0].toLowerCase()}(…) at character ${match.index + 1}, which is the name of a plugin that sends a request, runs code or was not reviewed; ` +
                `${WITHIN_THE_WORKSPACE}. A function of that name cannot be called here. ${BY_WORKSPACE_ID}`
        );
    }
};

/**
 * Finds where the words start that may follow a place: what stands next in the text after blanks, in both
 * readings of every `//` on the way (the comment as text, and the line after it). A place at the end of the text
 * stands for no word at all.
 *
 * Asked for several places of one text, it answers with a start only the first time it arrives there, and it stops
 * where it has been before: what follows was answered then. So every place of the text is read once, for all the
 * places asked together.
 */
const followingWords = (kql: string, lineEnd: LineEnds): ((from: number) => number[]) => {
    const seen = new Uint8Array(kql.length + 1);
    return (from) => {
        const starts: number[] = [];
        const open = [from];
        for (let at = open.pop(); at !== undefined; at = open.pop()) {
            while (at < kql.length && seen[at] === 0 && isBlank(kql.charCodeAt(at))) seen[at++] = 1;
            if (seen[at] === 1) continue;
            seen[at] = 1;
            if (kql.startsWith('//', at)) open.push(at + 2, lineEnd(at));
            else starts.push(at);
        }
        return starts;
    };
};

/**
 * Rejects `alias database` and `declare pattern`, with nothing between the two words but blanks and comments.
 * Each statement has its own search for the words that follow, which reads every place once.
 */
const checkStatements = (kql: string, lineEnd: LineEnds): void => {
    for (const { first, second, does, word } of STATEMENTS) {
        const wordsAfter = followingWords(kql, lineEnd);
        for (const match of kql.matchAll(word)) {
            for (const start of wordsAfter(match.index + match[0].length)) {
                const next = start + second.length;
                if (kql.slice(start, next).toLowerCase() !== second || isWordCharacter(kql.charCodeAt(next))) continue;
                throw new QueryRejectedError(
                    `The text reads like ${first} ${second} at character ${match.index + 1}, which ${does}; ` +
                        `${WITHIN_THE_WORKSPACE}, and so does one that only holds this text, for example in a comment`
                );
            }
        }
    }
};

/**
 * The word that starts at a place and may be the plugin of an `evaluate`: up to the next blank, parenthesis or
 * `//`. So a sign in front of a name or inside it belongs to the word (`$bag_unpack`, `['pivot']`), as it may to
 * Kusto. It is read no further than a plugin's name can reach.
 */
const pluginAt = (kql: string, start: number): string => {
    let end = start;
    while (end < kql.length && end - start <= MAX_PLUGIN_CHARS) {
        const code = kql.charCodeAt(end);
        if (isBlank(code) || code === 40 || kql.startsWith('//', end)) break;
        end++;
    }
    return kql.slice(start, end);
};

/**
 * Rejects `evaluate` with a word behind it that is not one of the allowed plugins. A hint between the two
 * (`evaluate hint.distribution=… plugin()`) is such a word as well. One search finds the words behind every
 * `evaluate` of the text, and reads every place once.
 */
const checkPlugins = (kql: string, lineEnd: LineEnds): void => {
    const wordsAfter = followingWords(kql, lineEnd);
    for (const match of kql.matchAll(EVALUATE)) {
        for (const start of wordsAfter(match.index + match[0].length)) {
            const word = pluginAt(kql, start);
            if (ALLOWED_PLUGINS.has(word)) continue;
            throw new QueryRejectedError(
                `The text reads like evaluate ${word} at character ${match.index + 1}: only plugins that compute on the rows they are given are accepted, ` +
                    'such as bag_unpack, pivot and autocluster, written right after evaluate. ' +
                    'A query that only holds the word evaluate, for example in a string or a comment, is not accepted either'
            );
        }
    }
};

/**
 * Rejects `table(…)` and `materialized_view(…)` with anything but a plain name in plain quotes: these functions
 * read what a string names, and only a plain name says the same to everyone. Where a blank stands before the
 * parenthesis and a letter behind it, the text reads like prose in a comment and is left to the parser layer. What
 * is read behind one name stands behind no other.
 */
const checkFunctionsOfAName = (kql: string, { opensAfterQuoting }: Finders): void => {
    for (const match of kql.matchAll(FUNCTION_OF_A_NAME)) {
        const end = match.index + match[0].length;
        const name = match[0].toLowerCase();
        const accepted = ARGUMENTS_OF_A_PLAIN_NAME.get(name);
        if (!opensAfterQuoting(end) || (accepted && matchesAt(accepted, kql, end))) continue;
        if (matchesAt(PARENTHESIS_IN_PROSE, kql, end)) continue;
        throw new QueryRejectedError(
            `The text reads like ${name}(…) at character ${match.index + 1} with something else than one plain name in plain quotes: ` +
                `write ${name}("Name") with the name of a table or view of the workspace, in letters, digits and underscores. ` +
                `A name that is computed or handed in is not accepted, because it is not known here what it names. ${BY_WORKSPACE_ID}`
        );
    }
};

/** Whether the character at a place is `=` as an assignment: no part of `==`, `!=`, `<=` or `>=`. */
const assigns = (text: string, at: number): boolean =>
    text[at] === '=' && !['=', '!', '<', '>'].includes(text.charAt(at - 1));

/** Whether a name stands in plain quotes and brackets: `['name']` or `["name"]`. */
const isQuoted = (kql: string, start: number, end: number): boolean => {
    const quote = kql.charAt(start - 1);
    return (quote === "'" || quote === '"') && kql[start - 2] === '[' && kql[end] === quote && kql[end + 1] === ']';
};

/**
 * Whether a name is a member of what stands right before it: behind a dot (`InitiatedBy.app`, `a[0].app`,
 * `f(x).app`), or in quotes as an index (`InitiatedBy["app"]`). `start` is where the name starts, with its bracket
 * if it has one.
 */
const isMember = (kql: string, start: number, quoted: boolean): boolean => {
    const owner = kql.charCodeAt(start - (quoted ? 1 : 2));
    return (quoted || kql[start - 1] === '.') && (isWordCharacter(owner) || owner === 93 || owner === 41);
};

/**
 * Rejects one of the seven names where it is not called and still may stand for the function: with a bracket
 * behind it (`workspace["…"]`, `(workspace)["…"]`, `workspace.["…"]`), alone as the value of a `let`
 * (`let w = workspace;`) and alone as the body of a function (`{workspace}`). A member of that name may have a
 * bracket behind it: `InitiatedBy.app["displayName"]`, `InitiatedBy["app"]["displayName"]`. Each name is looked at
 * once.
 */
const checkUncalledNames = (kql: string, { indexed, ends, closes }: Finders): void => {
    for (const match of kql.matchAll(FUNCTION_NAME)) {
        const name = match[0].toLowerCase();
        const quoting = isQuoted(kql, match.index, match.index + name.length) ? 2 : 0;
        const start = match.index - quoting;
        const end = match.index + name.length + quoting;
        if (indexed(end) && !isMember(kql, start, quoting > 0)) {
            throw new QueryRejectedError(
                `A bracket follows ${name} (at character ${match.index + 1}), which may name another place; ${WITHIN_THE_WORKSPACE}. ` +
                    'A column of that name cannot be indexed here; give it another name first'
            );
        }
        const before = lastBefore(kql, start, true);
        if (ends(end) && (before === undefined || assigns(kql, before))) {
            throw new QueryRejectedError(
                `${name} is the value of a let or of a column (at character ${match.index + 1}), which may give the function another name; ` +
                    WITHIN_THE_WORKSPACE
            );
        }
        if (closes(end) && (before === undefined || kql.charAt(before) === '{')) {
            throw new QueryRejectedError(
                `${name} is all that stands in braces (at character ${match.index + 1}), which may be a function that gives the function another name; ` +
                    WITHIN_THE_WORKSPACE
            );
        }
    }
};

/**
 * Checks the text of a query and returns where it looks like a call of one of the seven functions that name
 * another place: the name as a word of its own, in any case, and then a parenthesis, with nothing in between but
 * comments and characters that are no letter, digit or underscore. Each place is where the name starts.
 */
export const writtenCrossResourceCalls = (kql: string): number[] => {
    const unseen = UNSEEN_CHARACTER.exec(kql)?.[0];
    if (unseen !== undefined) {
        throw new QueryRejectedError(
            `The query holds the character ${codePoint(unseen)}, which is invisible or not a blank or line break to every reader. ` +
                'Besides visible characters a query may hold only spaces, tabs and line breaks (LF, or CR LF)'
        );
    }
    if (DIRECTIVE_LINE.test(kql)) {
        throw new QueryRejectedError('A line of the query starts with #; directives are not accepted');
    }
    const finders = findersOf(kql);
    const lineEnd = lineEndsOf(kql);
    checkCallsByQuotedName(kql, finders);
    checkCallsBeyondAscii(kql, finders);
    checkRejectedWords(kql, finders);
    checkStatements(kql, lineEnd);
    checkPlugins(kql, lineEnd);
    checkFunctionsOfAName(kql, finders);
    checkUncalledNames(kql, finders);
    const places: number[] = [];
    for (const match of kql.matchAll(FUNCTION_NAME)) {
        if (finders.opensAfterSigns(match.index + match[0].length)) places.push(match.index);
    }
    return places;
};
