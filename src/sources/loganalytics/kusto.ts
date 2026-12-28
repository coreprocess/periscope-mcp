import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import { isMainThread } from 'node:worker_threads';

/**
 * Microsoft's own parser of KQL (`@kusto/language-service-next`, the grammar of Kusto compiled to JavaScript), for
 * the parser layer of the cross-resource check (`guard-parser.ts`). A query is read the way Kusto's grammar reads
 * it, not by a lexer of our own.
 *
 * The library is loaded in the worker thread of `parser-worker.ts` and nowhere else: parsing takes time and
 * memory (about 0.6 s to load, 150 to 260 MB), and the thread that serves requests has to stay free.
 *
 * The library is written for a browser page: it puts `Bridge`, `System` and `Kusto` into the global scope. Here it
 * is loaded into a context of its own, which cannot generate code from strings.
 */

const LIBRARY_FILES = ['bridge.min.js', 'Kusto.Language.Bridge.min.js'];

/** The kinds of syntax elements by their names in `Kusto.Language.Syntax.SyntaxKind`. */
export type SyntaxKinds = Readonly<Record<string, number>>;

/** What the guard uses of an element of the syntax tree (`Kusto.Language.Syntax.SyntaxElement`). */
export interface SyntaxElement {
    readonly Kind: number;
    /** Where the element's text starts in the query, after the blanks and comments in front of it. */
    readonly TextStart: number;
    readonly End: number;
    readonly ChildCount: number;
    GetChild(index: number): SyntaxElement | null;
    /** Of a name: the name without its quoting, as Kusto reads it. */
    readonly SimpleName?: string | null;
    /** Of a literal: its value. */
    readonly LiteralValue?: unknown;
}

/** A query as the parser read it. */
export interface ParsedKql {
    root: SyntaxElement;
    /** The first problem the parser found in the syntax, in its own words; none for a query it reads to the end. */
    problem: string | undefined;
}

export interface KustoLibrary {
    kinds: SyntaxKinds;
    /** Whether a text is a query: a control command and a lone directive are none, and are not parsed here. */
    isQuery(kql: string): boolean;
    parse(kql: string): ParsedKql;
}

/** Runs inside the library's context and hands out the little of it that is used. */
const LIBRARY_ACCESS = `(() => {
    const { KustoCode, Diagnostic, Syntax } = Kusto.Language;
    const kinds = {};
    for (const name of Object.keys(Syntax.SyntaxKind)) {
        if (typeof Syntax.SyntaxKind[name] === 'number') kinds[name] = Syntax.SyntaxKind[name];
    }
    return {
        kinds,
        isQuery: (kql) => KustoCode.GetKind(kql) === 'Query',
        parse: (kql) => {
            const code = KustoCode.Parse(kql);
            const problems = code.GetDiagnostics();
            const first = System.Array.getCount(problems, Diagnostic) > 0 && System.Array.getItem(problems, 0, Diagnostic);
            return {
                root: code.Syntax,
                problem: first ? String(first.Message) + ' (at character ' + (first.Start + 1) + ')' : undefined,
            };
        },
    };
})()`;

/** Loads the library and checks that it answers as the guard expects. Throws when it does not. */
export const loadKusto = (): KustoLibrary => {
    if (isMainThread) throw new Error('the KQL parser is loaded in its worker thread only');
    const require = createRequire(import.meta.url);
    // the library needs no code from strings; a context without it cannot be made to run any
    const context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
    for (const file of LIBRARY_FILES) {
        const path = require.resolve(`@kusto/language-service-next/${file}`);
        vm.runInContext(readFileSync(path, 'utf8'), context, { filename: path });
    }
    // what comes out of the context is untyped; the checks below are what the type rests on
    const library: KustoLibrary = vm.runInContext(LIBRARY_ACCESS, context);
    const kindsKnown =
        Object.keys(library.kinds).length > 0 && Object.values(library.kinds).every((kind) => Number.isInteger(kind));
    // the first parse builds the parser's tables, which takes longer than any query may
    const { root, problem } = library.parse('T | take 1');
    const tellsApart =
        library.isQuery('T | take 1') && !library.isQuery('.show tables') && library.parse('T |').problem !== undefined;
    if (!kindsKnown || !tellsApart || problem !== undefined || !(root.ChildCount > 0)) {
        throw new Error('the KQL parser does not answer as expected');
    }
    return library;
};
