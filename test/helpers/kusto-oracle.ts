import { createRequire } from 'node:module';

/**
 * Microsoft's KQL parser, read a second time and in another way than the guard reads it (`src/sources/loganalytics/`):
 * loaded into the process itself from the library's readable files, and asked by the names of its own types and
 * their properties. The tests hold the guard against what this reader sees.
 *
 * It is the same parser the guard uses. So it shows whether the guard reads the parser's tree right, and nothing
 * about whether the parser reads a query the way Log Analytics does.
 */

const CROSS_RESOURCE = /^(workspace|app|resource|adx|arg|cluster|database)$/;

const FUNCTIONS_OF_A_NAME = /^(table|materialized_view)$/;
const PLAIN_ENTITY_NAME = /^[A-Za-z0-9_]+$/;

interface OracleElement {
    TextStart: number;
    ChildCount: number;
    GetChild(index: number): OracleElement | null;
    SimpleName?: string | null;
    Name?: OracleElement | null;
    Expression?: OracleElement | null;
    Selector?: OracleElement | null;
    Operator?: OracleElement | null;
    ArgumentList?: OracleElement | null;
    FunctionCall?: OracleElement | null;
    LiteralValue?: unknown;
}

/** The names the library holds, each list as the library gives it. */
export interface LibraryNames {
    functions: string[];
    aggregates: string[];
    plugins: string[];
    kinds: string[];
}

interface OracleLibrary {
    typeNameOf(element: OracleElement): string;
    parse(kql: string): { root: OracleElement; problems: number };
    names(): LibraryNames;
}

const load = (): OracleLibrary => {
    const require = createRequire(import.meta.url);
    // the library puts itself into the global scope
    require('@kusto/language-service-next/bridge.js');
    require('@kusto/language-service-next/Kusto.Language.Bridge.js');
    return new Function(`
        const namesOf = (list, type) => {
            const names = [];
            for (let index = 0; index < System.Array.getCount(list, type); index++) {
                names.push(System.Array.getItem(list, index, type).Name);
            }
            return names;
        };
        return {
            typeNameOf: (element) => Bridge.getTypeName(element),
            parse: (kql) => {
                const code = Kusto.Language.KustoCode.Parse(kql);
                return {
                    root: code.Syntax,
                    problems: System.Array.getCount(code.GetDiagnostics(), Kusto.Language.Diagnostic),
                };
            },
            names: () => ({
                functions: namesOf(Kusto.Language.Functions.All, Kusto.Language.Symbols.FunctionSymbol),
                aggregates: namesOf(Kusto.Language.Aggregates.All, Kusto.Language.Symbols.FunctionSymbol),
                plugins: namesOf(Kusto.Language.PlugIns.All, Kusto.Language.Symbols.FunctionSymbol),
                kinds: Object.keys(Kusto.Language.Syntax.SyntaxKind).filter(
                    (name) => typeof Kusto.Language.Syntax.SyntaxKind[name] === 'number'
                ),
            }),
        };
    `)() as OracleLibrary;
};

let library: OracleLibrary | undefined;

export const libraryNames = (): LibraryNames => {
    library ??= load();
    return library.names();
};

export interface OracleReading {
    /** Whether the parser read the query without a syntax error. */
    valid: boolean;
    /** Whether the parser itself failed on the query: it threw instead of reading it. Nothing is known of such a query. */
    failed: boolean;
    /** The functions that name another place and are called, in the order written. */
    calls: string[];
    /** Every function that is called, by its name as Kusto reads it. */
    called: string[];
    /** The plugin of every `evaluate`. */
    plugins: string[];
    /** The kinds of syntax in the query, by the names of their types. */
    types: Set<string>;
    /**
     * Whether one of these functions stands uncalled where it may stand for the function: with an index behind it,
     * or anywhere but behind a pipe, where it may be a column.
     */
    uncalled: boolean;
    /** Whether `table()` or `materialized_view()` is called with anything but a plain name and one more argument. */
    unnamed: boolean;
    /** What every string literal says, in the order written. */
    literals: string[];
}

export const kustoReads = (kql: string): OracleReading => {
    library ??= load();
    const { typeNameOf, parse } = library;
    const found: { name: string; at: number }[] = [];
    const reading: OracleReading = {
        valid: false,
        failed: false,
        calls: [],
        called: [],
        plugins: [],
        types: new Set(),
        uncalled: false,
        unnamed: false,
        literals: [],
    };
    let parsed: ReturnType<OracleLibrary['parse']>;
    try {
        parsed = parse(kql);
    } catch {
        // the library throws on a few texts (a fault of its own, seen about once in 100,000 mutated queries)
        return { ...reading, failed: true };
    }
    const { root, problems } = parsed;
    reading.valid = problems === 0;
    const literals: { value: string; at: number }[] = [];
    const typeOf = (element: OracleElement | null | undefined): string =>
        element ? (typeNameOf(element).split('.').pop() ?? '') : '';
    const isSuchAName = (element: OracleElement | null | undefined): boolean =>
        typeOf(element) === 'NameReference' && CROSS_RESOURCE.test(String(element?.SimpleName));
    const unwrapped = (element: OracleElement | null | undefined): OracleElement | null | undefined =>
        typeOf(element) === 'ParenthesizedExpression' ? unwrapped(element?.Expression) : element;
    /** The arguments of a call: the elements of the list between its parentheses. */
    const argumentsOf = (call: OracleElement): (OracleElement | null | undefined)[] => {
        const list = call.ArgumentList?.GetChild(1);
        return Array.from({ length: list?.ChildCount ?? 0 }, (_, index) => list?.GetChild(index)?.GetChild(0));
    };
    const open: { element: OracleElement; behindAPipe: boolean; called: boolean }[] = [
        { element: root, behindAPipe: false, called: false },
    ];
    for (let next = open.pop(); next; next = open.pop()) {
        const { element, behindAPipe, called } = next;
        const type = typeOf(element);
        reading.types.add(type);
        if (type === 'FunctionCallExpression') {
            const name = String(element.Name?.SimpleName);
            reading.called.push(name);
            if (CROSS_RESOURCE.test(name)) found.push({ name, at: element.TextStart });
            if (FUNCTIONS_OF_A_NAME.test(name)) {
                const [first, ...others] = argumentsOf(element);
                const named = typeOf(first) === 'LiteralExpression' ? first?.LiteralValue : undefined;
                if (typeof named !== 'string' || !PLAIN_ENTITY_NAME.test(named) || others.length > 1) {
                    reading.unnamed = true;
                }
            }
        }
        if (type === 'LiteralExpression' && typeof element.LiteralValue === 'string') {
            literals.push({ value: element.LiteralValue, at: element.TextStart });
        }
        if (type === 'EvaluateOperator') reading.plugins.push(String(element.FunctionCall?.Name?.SimpleName));
        if (type === 'ElementExpression' && isSuchAName(unwrapped(element.Expression))) reading.uncalled = true;
        if (
            type === 'PathExpression' &&
            isSuchAName(unwrapped(element.Expression)) &&
            typeOf(element.Selector?.Name) === 'BracketedName'
        ) {
            reading.uncalled = true;
        }
        if (isSuchAName(element) && !behindAPipe && !called) reading.uncalled = true;
        for (let index = 0; index < element.ChildCount; index++) {
            const child = element.GetChild(index);
            if (!child) continue;
            open.push({
                element: child,
                behindAPipe: behindAPipe || (type === 'PipeExpression' && child === element.Operator),
                called: type === 'FunctionCallExpression' && child === element.Name,
            });
        }
    }
    reading.literals = literals.sort((one, other) => one.at - other.at).map(({ value }) => value);
    reading.calls = found.sort((one, other) => one.at - other.at).map(({ name }) => name);
    return reading;
};
