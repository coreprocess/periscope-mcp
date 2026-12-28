import type { KustoLibrary, SyntaxElement, SyntaxKinds } from './kusto.ts';
import type { ParsedCall, QueryReading } from './parser-protocol.ts';

/**
 * The parser layer of the cross-resource check (`guard.ts`): it reads a query with Kusto's own grammar and walks
 * the syntax tree. It runs in the worker thread of the parser, after the text layer (`guard-layers.ts`). It shares
 * no code and no list with the text layer (`guard-text.ts`); a unit test holds the two sets of lists against each
 * other.
 *
 * It answers with the calls of the seven functions that name another workspace, resource, cluster or service, for
 * `guard.ts` to judge, and it rejects by itself
 *
 * - what is no single query without a syntax error,
 * - every construct that reads from outside the workspace in another way, or sends something out
 *   (the table of decisions is in `docs/CONCEPT.md`, §7.3),
 * - a function called by a name that is not written plainly,
 * - one of the seven names where it is not called and no column can be meant.
 *
 * Names are read as Kusto reads them: it tells capital letters from small ones, so `Resource` is a column and not
 * the function `resource`. A function it does not know is one saved in the workspace, and passes: what such a
 * function does is not seen here.
 */

/** The functions of KQL that name another workspace, resource, cluster or service to read from. */
const CROSS_RESOURCE_FUNCTIONS = new Set(['workspace', 'app', 'resource', 'adx', 'arg', 'cluster', 'database']);

/**
 * The plugins that are not accepted behind `evaluate`: the ones that send a request or run code, and the ones
 * nobody reviewed. Kusto refuses a call of one as a plain function (`invoke http_request(…)`, `print python(…)`);
 * here such a call is rejected all the same, wherever it stands.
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

/** Functions that read what is stored elsewhere or under another name than a table of the workspace. */
const REJECTED_FUNCTIONS = new Map([
    ['external_table', 'external_table() reads from storage outside the workspace'],
    ['stored_query_result', 'stored_query_result() reads a result that was stored by another query'],
    ['graph', 'graph() reads a stored graph, which may span other places'],
    ['entity_group', 'entity_group() names a stored group of other clusters, databases or workspaces'],
    ['contextual_data_table', 'contextual_data_table() reads data that comes from outside the query'],
    ...REJECTED_PLUGINS.map((name): [string, string] => [
        name,
        `${name}() is the name of a plugin that sends a request, runs code or was not reviewed; a function of that name cannot be called here`,
    ]),
]);

/**
 * The functions that read a table or a view by the name in a string, each with what its second argument may be.
 * They are accepted with one plain name only: what another string names to them is not read here.
 */
const FUNCTIONS_OF_A_NAME = new Map([
    [
        'table',
        {
            kind: 'StringLiteralExpression',
            values: /^["'](?:all|default|hotcache)["']$/,
            second: 'a data scope ("all", "default" or "hotcache")',
        },
    ],
    [
        'materialized_view',
        { kind: 'TimespanLiteralExpression', values: /^[0-9][0-9A-Za-z.]*$/, second: 'a time span such as 10m' },
    ],
]);

/** Names that are rejected wherever they are referred to, called or not. */
const REJECTED_NAMES = new Map([
    ['entity_group', 'entity_group names a group of other clusters, databases or workspaces'],
]);

/** Kinds of syntax elements that are rejected wherever they stand, by their names in Kusto's `SyntaxKind`. */
const REJECTED_KINDS = new Map([
    ['ExternalDataExpression', 'externaldata reads from a storage address outside the workspace'],
    ['InlineExternalTableExpression', 'an inline external table reads from storage outside the workspace'],
    ['ContextualDataTableExpression', 'contextual_data_table reads data that comes from outside the query'],
    ['MacroExpandOperator', 'macro-expand runs a query over a group of other clusters, databases or workspaces'],
    ['EntityGroupExpression', 'entity_group names a group of other clusters, databases or workspaces'],
    ['AliasStatement', 'alias gives another database a name'],
    ['PatternStatement', 'declare pattern leaves it to the sender of a query what a name stands for'],
    ['ExecuteAndCacheOperator', 'execute_and_cache is not a documented operator'],
    ['MaterializedViewCombineExpression', 'materialized-view-combine is not a documented operator'],
    ['Directive', 'directives are not accepted'],
    ['DirectiveBlock', 'directives are not accepted'],
    ['CommandBlock', 'commands are not accepted'],
]);

/**
 * The plugins of `evaluate` that only compute on the rows and arguments they are given, each checked against
 * Microsoft's documentation of it. Every other plugin is rejected: the ones that send a request or run code
 * (`http_request`, `sql_request`, `execute_query`, `python`, `ai_embeddings`, …) and the ones nobody reviewed.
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

/** The lists of this layer, for the test that holds them against the lists of the text layer and of the library. */
export const PARSER_LAYER_LISTS = {
    crossResourceFunctions: [...CROSS_RESOURCE_FUNCTIONS],
    rejectedFunctions: [...REJECTED_FUNCTIONS.keys()].filter((name) => !REJECTED_PLUGINS.includes(name)),
    rejectedPlugins: REJECTED_PLUGINS,
    functionsOfAName: [...FUNCTIONS_OF_A_NAME.keys()],
    rejectedNames: [...REJECTED_NAMES.keys()],
    rejectedKinds: [...REJECTED_KINDS.keys()],
    allowedPlugins: [...ALLOWED_PLUGINS],
};

const kindOf = (kinds: SyntaxKinds, name: string): number => {
    const kind = kinds[name];
    if (kind === undefined) throw new Error(`the KQL parser knows no kind of syntax named ${name}`);
    return kind;
};

/** The kinds the walk tells apart. A library that lacks one of them is not the one that was reviewed. */
const walkedKinds = (kinds: SyntaxKinds) => ({
    FunctionCallExpression: kindOf(kinds, 'FunctionCallExpression'),
    NameReference: kindOf(kinds, 'NameReference'),
    TokenName: kindOf(kinds, 'TokenName'),
    BracketedName: kindOf(kinds, 'BracketedName'),
    ExpressionList: kindOf(kinds, 'ExpressionList'),
    List: kindOf(kinds, 'List'),
    SeparatedElement: kindOf(kinds, 'SeparatedElement'),
    StringLiteralExpression: kindOf(kinds, 'StringLiteralExpression'),
    ElementExpression: kindOf(kinds, 'ElementExpression'),
    PathExpression: kindOf(kinds, 'PathExpression'),
    PipeExpression: kindOf(kinds, 'PipeExpression'),
    ParenthesizedExpression: kindOf(kinds, 'ParenthesizedExpression'),
    EvaluateOperator: kindOf(kinds, 'EvaluateOperator'),
    secondArguments: new Map([...FUNCTIONS_OF_A_NAME].map(([name, { kind }]) => [name, kindOf(kinds, kind)])),
    rejected: new Map([...REJECTED_KINDS].map(([name, reason]) => [kindOf(kinds, name), reason])),
});

type WalkedKinds = ReturnType<typeof walkedKinds>;

/** A name in brackets, and a string, as everyone reads them alike: plain quotes and no backslash. */
const PLAINLY_QUOTED_NAME = /^\[(?:'([^'\\\r\n]*)'|"([^"\\\r\n]*)")\]$/;
const PLAIN_STRING = /^(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')$/;
/** Letters, digits and signs that every reader takes for the same characters, with none of them a blank at an end. */
const PRINTABLE_ASCII = /^(?:[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?)?$/;
/** The name of a table or a view as everyone reads it alike. */
const PLAIN_ENTITY_NAME = /^[A-Za-z0-9_]+$/;

/** Ends the walk: the query is not accepted, for this reason. */
class Rejection extends Error {}

const notAccepted = (what: string, at: number): Rejection =>
    new Rejection(`${what} (at character ${at + 1}); a query through this source stays within its workspace`);

const textOf = (kql: string, element: SyntaxElement): string => kql.slice(element.TextStart, element.End);

/** A name as Kusto reads it, which tells capital letters from small ones. */
const nameOf = (element: SyntaxElement | null): string => String(element?.SimpleName ?? '');

/** The arguments of a call; none where its list of arguments is not read as one. */
const argumentsOf = (call: SyntaxElement, kinds: WalkedKinds): (SyntaxElement | null)[] | undefined => {
    const argumentList = call.GetChild(1);
    const list = argumentList?.Kind === kinds.ExpressionList ? argumentList.GetChild(1) : null;
    if (list?.Kind !== kinds.List) return undefined;
    return Array.from({ length: list.ChildCount }, (_, index) => {
        const separated = list.GetChild(index);
        return separated?.Kind === kinds.SeparatedElement ? separated.GetChild(0) : null;
    });
};

/** What a string literal says, if it is written in plain quotes and without escapes: it reads the same to everyone. */
const plainString = (kql: string, argument: SyntaxElement | null, kinds: WalkedKinds): string | undefined => {
    if (argument?.Kind !== kinds.StringLiteralExpression) return undefined;
    const match = PLAIN_STRING.exec(textOf(kql, argument));
    const written = match?.[1] ?? match?.[2];
    return written !== undefined && written === argument.LiteralValue ? written : undefined;
};

/** The argument of a call, if it is exactly one string literal that reads the same to everyone. */
const literalArgument = (kql: string, call: SyntaxElement, kinds: WalkedKinds): string | undefined => {
    const given = argumentsOf(call, kinds);
    return given?.length === 1 ? plainString(kql, given[0] ?? null, kinds) : undefined;
};

/**
 * `table()` and `materialized_view()` read what a string names. Only a plain name in plain quotes is accepted,
 * with at most the second argument the function is documented with.
 */
const checkFunctionOfAName = (kql: string, call: SyntaxElement, name: string, at: number, kinds: WalkedKinds): void => {
    const second = FUNCTIONS_OF_A_NAME.get(name);
    if (!second) return;
    const [first, other, ...more] = argumentsOf(call, kinds) ?? [];
    const named = plainString(kql, first ?? null, kinds);
    const otherIsPlain =
        other === undefined ||
        (other !== null && other.Kind === kinds.secondArguments.get(name) && second.values.test(textOf(kql, other)));
    if (named !== undefined && PLAIN_ENTITY_NAME.test(named) && otherIsPlain && more.length === 0) return;
    throw notAccepted(
        `${name}() is accepted with one plain name in plain quotes only, in letters, digits and underscores, and besides it ${second.second}: ` +
            'what a name that is computed or handed in stands for is not known here',
        at
    );
};

/**
 * The name a function is called by, if it is written so that nobody reads another name: as a plain word, or as
 * `['name']` or `["name"]` without a backslash, in characters of ASCII, and the way the parser reads it.
 */
const calledName = (
    kql: string,
    call: SyntaxElement,
    kinds: WalkedKinds
): { written: string; at: number; bracketed: boolean } => {
    const reference = call.GetChild(0);
    const name = reference?.Kind === kinds.NameReference && reference.ChildCount === 1 ? reference.GetChild(0) : null;
    const text = name ? textOf(kql, name) : '';
    const quoted = name?.Kind === kinds.BracketedName ? PLAINLY_QUOTED_NAME.exec(text) : null;
    const written = name?.Kind === kinds.TokenName ? text : (quoted?.[1] ?? quoted?.[2]);
    if (!name || written === undefined || written !== reference?.SimpleName || !PRINTABLE_ASCII.test(written)) {
        throw new Rejection(
            `A function is called by a name that is not written plainly (at character ${call.TextStart + 1}); ` +
                'call a function by its plain name, or by [\'name\'] or ["name"] in letters of ASCII, without a backslash and without a blank at an end'
        );
    }
    return { written, at: name.TextStart + (quoted ? 2 : 0), bracketed: quoted !== null };
};

/** A function call: one of the seven as a call to judge, a rejected one as a rejection, any other as nothing. */
const readCall = (kql: string, call: SyntaxElement, kinds: WalkedKinds): ParsedCall | undefined => {
    const { written: name, at } = calledName(kql, call, kinds);
    const rejected = REJECTED_FUNCTIONS.get(name);
    if (rejected) throw notAccepted(rejected, at);
    // names with two underscores in front are Kusto's own internals, one of which calls any function by its name
    if (name.startsWith('__')) throw notAccepted(`${name}() is an internal function of Kusto`, at);
    checkFunctionOfAName(kql, call, name, at, kinds);
    if (!CROSS_RESOURCE_FUNCTIONS.has(name)) return undefined;
    return { name, literal: literalArgument(kql, call, kinds), at };
};

/** `evaluate` runs a plugin: only the ones that compute on what they are given are accepted. */
const checkPlugin = (kql: string, evaluate: SyntaxElement, kinds: WalkedKinds): void => {
    for (let index = 0; index < evaluate.ChildCount; index++) {
        const child = evaluate.GetChild(index);
        if (child?.Kind !== kinds.FunctionCallExpression) continue;
        const { written, at, bracketed } = calledName(kql, child, kinds);
        if (bracketed || !ALLOWED_PLUGINS.has(written)) {
            throw notAccepted(
                `evaluate ${written.slice(0, 60)}: only plugins that compute on the rows they are given are accepted, ` +
                    'such as bag_unpack, pivot and autocluster',
                at
            );
        }
        return;
    }
    throw notAccepted('evaluate without a plugin that can be read', evaluate.TextStart);
};

/** Whether an element refers to one of the seven functions by its name, as Kusto reads the name. */
const isCrossResourceName = (element: SyntaxElement | null, kinds: WalkedKinds): element is SyntaxElement =>
    element?.Kind === kinds.NameReference && CROSS_RESOURCE_FUNCTIONS.has(nameOf(element));

/** What an expression comes to without the parentheses around it. */
const withoutParentheses = (element: SyntaxElement | null, kinds: WalkedKinds): SyntaxElement | null => {
    let inner = element;
    while (inner?.Kind === kinds.ParenthesizedExpression) {
        let within: SyntaxElement | null = null;
        for (let index = 0; index < inner.ChildCount; index++) {
            const child = inner.GetChild(index);
            if (child && child.ChildCount > 0) within = child;
        }
        inner = within;
    }
    return inner;
};

/**
 * One of the seven names with an index behind it, in parentheses or not, and with a name in brackets behind a dot:
 * `workspace["…"]`, `(workspace)["…"]`, `workspace.["…"]`. That is rejected wherever it stands. A member of that
 * name is none of these: in `InitiatedBy.app["displayName"]` the index belongs to `InitiatedBy.app`.
 */
const checkIndexedName = (element: SyntaxElement, kinds: WalkedKinds): void => {
    if (element.Kind !== kinds.ElementExpression && element.Kind !== kinds.PathExpression) return;
    const base = withoutParentheses(element.GetChild(0), kinds);
    if (!isCrossResourceName(base, kinds)) return;
    if (element.Kind === kinds.PathExpression) {
        const selector = element.GetChild(2);
        const selected = selector?.Kind === kinds.NameReference ? selector.GetChild(0) : null;
        if (selected?.Kind !== kinds.BracketedName) return;
    }
    throw notAccepted(`${nameOf(base)} with an index in brackets may name another place`, element.TextStart);
};

/** Where an element stands, as far as it decides what one of the seven names may mean there. */
const BEHIND_A_PIPE = 1;
const CALLED = 2;

/**
 * One of the seven names that is not called. Behind a pipe it may be a column of the rows that come through
 * (`| where isnotempty(app)`), and passes. Anywhere else no column can be meant, and the name may stand for the
 * function: as the value of a `let`, as the body of a function, as an argument, in parentheses.
 */
const checkUncalledName = (element: SyntaxElement, where: number, kinds: WalkedKinds): void => {
    if (where !== 0 || !isCrossResourceName(element, kinds)) return;
    throw notAccepted(
        `${nameOf(element)} stands without a call where no column can be meant, which may give the function another name; ` +
            'a column or a value of that name is accepted behind a pipe only',
        element.TextStart
    );
};

/**
 * Makes the reader of queries for a loaded library. Throws if the library is not the one this layer was written
 * for. The reader itself throws only if the parser fails.
 */
export const parserReader = (library: KustoLibrary): ((kql: string) => QueryReading) => {
    const kinds = walkedKinds(library.kinds);
    return (kql) => {
        if (!library.isQuery(kql)) return { rejected: 'Only queries are accepted, no commands or directives' };
        const { root, problem } = library.parse(kql);
        if (problem !== undefined) return { rejected: `The query is not valid KQL: ${problem}` };
        const calls: ParsedCall[] = [];
        try {
            const open = [root];
            const standing = [0];
            for (let element = open.pop(); element; element = open.pop()) {
                const where = standing.pop() ?? 0;
                const rejected = kinds.rejected.get(element.Kind);
                if (rejected) throw notAccepted(rejected, element.TextStart);
                // a word with two underscores in front is one of Kusto's internals, as a keyword or as a name
                if (element.ChildCount === 0 && kql.startsWith('__', element.TextStart)) {
                    throw notAccepted(
                        'A word that starts with two underscores stands for an internal of Kusto',
                        element.TextStart
                    );
                }
                if (element.Kind === kinds.NameReference) {
                    const named = REJECTED_NAMES.get(nameOf(element));
                    if (named) throw notAccepted(named, element.TextStart);
                }
                if (element.Kind === kinds.EvaluateOperator) checkPlugin(kql, element, kinds);
                checkIndexedName(element, kinds);
                checkUncalledName(element, where, kinds);
                if (element.Kind === kinds.FunctionCallExpression) {
                    const call = readCall(kql, element, kinds);
                    if (call) calls.push(call);
                }
                const behindAPipe = where & BEHIND_A_PIPE;
                for (let index = 0; index < element.ChildCount; index++) {
                    const child = element.GetChild(index);
                    if (!child) continue;
                    open.push(child);
                    // the operator of a pipe has rows to take columns from; the name of a call is the function called
                    const operator = element.Kind === kinds.PipeExpression && index === 2 ? BEHIND_A_PIPE : 0;
                    const called = element.Kind === kinds.FunctionCallExpression && index === 0 ? CALLED : 0;
                    standing.push(behindAPipe | operator | called);
                }
            }
        } catch (error) {
            if (error instanceof Rejection) return { rejected: error.message };
            throw error;
        }
        return { calls: calls.sort((one, other) => one.at - other.at) };
    };
};
