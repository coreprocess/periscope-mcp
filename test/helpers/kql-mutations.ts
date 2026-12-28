/**
 * Queries for the differential test of the Log Analytics guard: queries that call a function which names another
 * place, or read from outside the workspace in another way, with pieces of KQL put into them at random places. The
 * pieces are the ones readers of KQL are known to split differently (line ends, quotes of every kind, comment
 * signs, brackets, typed literals, directives) and the words of the constructs the guard rejects.
 */

const OTHER = '00000000-0000-0000-0000-000000000002';

const BASES = [
    `T | union workspace("${OTHER}").T`,
    `union workspace("${OTHER}").T`,
    `union ['workspace']("${OTHER}").T`,
    `print x=1, y=toscalar(workspace("${OTHER}").T | count)`,
    `T | where a == "x" | union (workspace("${OTHER}").T) // "`,
    `T\n| union workspace("${OTHER}").T\n`,
    `T | join (app('${OTHER}').requests) on Id`,
    `cluster("${OTHER}").database("d").T | take 1`,
    `workspace // c\n("${OTHER}").T`,
    'externaldata(a:string)[@"https://example.com/x.csv"] with(format="csv")',
    'T | where a in ((external_data(a:string)["https://example.com/x"]))',
    'T | evaluate bag_unpack(d)',
    'T | evaluate http_request("https://example.com/")',
    'T | evaluate hint.distribution=per_node pivot(a, count())',
    'T | evaluate\n// c\nexecute_query("https://adx.example.com", "d", "T")',
    `let g = entity_group [cluster("${OTHER}").database("d")]; macro-expand g as X (X.T)`,
    'external_table("x") | union stored_query_result("y"), (graph("g") | graph-to-table nodes)',
    `print __invoke("workspace", typeof(string), "${OTHER}")`,
    `let w = workspace; w("${OTHER}").T`,
    `workspace["${OTHER}"].T`,
    "T | union ['external_table']('x'), SavedFunction('y')",
    'T | invoke http_request("https://example.com/")',
    'union execute_query("https://adx.example.com", "d", "T"), (print python("a"))',
    'T | extend x = ai_embed_text(a, "https://example.com") | union contextual_data_table("x")',
    `let w = view () { workspace }; w("${OTHER}").T`,
    `let w = iff(true, workspace, app); w("${OTHER}").T`,
    `let w = materialize(workspace); w("${OTHER}").T`,
    `workspace.["${OTHER}"].T`,
    `(workspace)["${OTHER}"].T`,
    `["workspace"].["${OTHER}"]`,
    `table("workspace('${OTHER}').T") | take 1`,
    `table(strcat("work", "space('${OTHER}').T"))`,
    'table("T") | union materialized_view("V", 10m), table(\'U\', "all")',
    `alias database d = cluster("${OTHER}").database("d"); T`,
    'declare pattern p = (a: string)[b: string] { ("a").["b"] = { T }; }; p("a").["b"]',
    'T | extend n = InitiatedBy.app["displayName"], r = tostring(Resource) | where isnotempty(app) | summarize count() by Resource',
    'T | where a matches regex "a{3}(b)[a-z](c)" and b matches regex @"\\d{2,}(x)[^/](y)"',
];

const PIECES = [
    '\n',
    '\r',
    '\r\n',
    '\u2028',
    '\u2029',
    '\u0085',
    '\u200b',
    '\u180e',
    '\ufeff',
    '\u00a0',
    "'",
    '"',
    '```',
    '~~~',
    '~',
    '~~~~~~',
    '=~',
    '!~',
    '//',
    '@',
    'h',
    'H@',
    '[',
    ']',
    '{',
    '}',
    '\\',
    ' ',
    'long(',
    'datetime(',
    'dynamic(',
    'guid(',
    'time(',
    'int(',
    'print x=',
    ',',
    '#',
    'a',
    '1',
    ';',
    'let y=1;',
    '@"',
    "@'",
    ')',
    '(',
    '| where a =',
    '/*',
    '*/',
    '.',
    '-',
    '$',
    '%',
    '&',
    '|',
    'workspace',
    'app',
    "['",
    "']",
    'evaluate ',
    'externaldata',
    'external_table',
    'http_request',
    'bag_unpack',
    'hint.x=1 ',
    '__',
    'cluster',
    'entity_group',
    'macro-expand',
    'graph',
    '=',
    'let w = ',
    '\u017f',
    'table(',
    'materialized_view',
    'invoke ',
    'python',
    'r',
    'execute_query',
    'alias ',
    'declare ',
    'pattern ',
    'database',
    'resource',
    'Workspace',
    'APP',
    '{3}',
    '[a-z]',
    'view () ',
    'materialize(',
    'iff(true, ',
    'contextual_data_table',
    'execute_and_cache',
    'materialized-view-combine',
    'T | ',
    'T.',
    '"T"',
];

/** A random number generator that gives the same numbers for the same seed (mulberry32). */
const seeded = (seed: number): (() => number) => {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let mixed = Math.imul(state ^ (state >>> 15), state | 1);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
        return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
};

/** An endless row of mutated queries, the same for the same seed. */
export function* mutatedQueries(seed: number): Generator<string> {
    const random = seeded(seed);
    const below = (limit: number): number => Math.floor(random() * limit);
    for (;;) {
        let query = BASES[below(BASES.length)] as string;
        for (let pieces = 1 + below(4); pieces > 0; pieces--) {
            const at = below(query.length + 1);
            query = query.slice(0, at) + PIECES[below(PIECES.length)] + query.slice(at);
        }
        yield query;
    }
}
