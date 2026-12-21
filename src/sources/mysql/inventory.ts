import type { CredentialState } from '../adapter.ts';
import { BUILTIN_FUNCTIONS, PAREN_KEYWORDS } from './functions.ts';
import { checkFunctionCalls, type FunctionNames, type LexMode, lex } from './lexer.ts';

/**
 * What the guard has to know about one MySQL or MariaDB server before it reads a query: how the session reads
 * strings and names, which names are functions of the server itself, and which views lead to a function.
 */

/** Runs one statement and returns its rows as objects. */
export type Run = (sql: string) => Promise<Record<string, unknown>[]>;

export interface MysqlServer {
    flavor: 'mysql' | 'mariadb';
    version: string;
    /** The `sql_mode` every session is set to, so the lexer and the server read a query the same way. */
    sqlMode: string;
    lexMode: LexMode;
    /**
     * The reviewed functions and keywords this server answers to itself. In front of a parenthesis such a name
     * never means a stored function; every other name could, on this server.
     */
    natives: ReadonlySet<string>;
}

export interface MysqlInventory {
    /** The server's natives, without the names a loadable function of this server carries. */
    builtins: ReadonlySet<string>;
    /** Upper-cased names of views that call a function not allowed, or that cannot be read, or that read such a view. */
    blockedViews: ReadonlySet<string>;
    /** Whether the account could list the loadable functions (`mysql.func`). */
    loadableFunctionsListed: boolean;
    credential: CredentialState;
    credentialNote: string;
}

const MINIMUM = { mysql: [5, 7, 8], mariadb: [10, 1, 1] };

const atLeast = (version: number[], minimum: number[]): boolean => {
    for (let i = 0; i < minimum.length; i++) {
        const difference = (version[i] ?? 0) - (minimum[i] as number);
        if (difference !== 0) return difference > 0;
    }
    return true;
};

/** The number of an error the server answered with; undefined for an error of the connection. */
const serverErrorNumber = (error: unknown): number | undefined =>
    error instanceof Error && 'sqlState' in error && 'errno' in error && typeof error.errno === 'number'
        ? error.errno
        : undefined;

/** What the server says to `SELECT name()` when the name is its own: too few arguments, or a syntax of its own. */
const NATIVE_ERRORS = new Set([1582, 1064]);

/**
 * Asks the server about every reviewed name: `SELECT name()` runs or fails as above for a name of the server
 * itself, and fails with "does not exist" or "no database selected" for a name it would look up among the
 * stored functions. The session has no default database, so no stored function can run here.
 */
const loadNatives = async (run: Run): Promise<Set<string>> => {
    const [row] = await run('SELECT DATABASE() AS name');
    if (row?.name !== null) throw new Error('The functions of the server are read without a default database');
    const natives = new Set<string>();
    for (const name of new Set([...BUILTIN_FUNCTIONS, ...PAREN_KEYWORDS])) {
        const native = await run(`SELECT ${name}()`).then(
            () => true,
            (error: unknown) => {
                const number = serverErrorNumber(error);
                if (number === undefined) throw error;
                return NATIVE_ERRORS.has(number);
            }
        );
        if (native) natives.add(name);
    }
    return natives;
};

/**
 * Reads version, `sql_mode` and native functions over a new session without a default database. Throws for
 * servers the guard was not built for. The natives belong to the version: `known` of the same version keeps its.
 */
export const readServer = async (run: Run, known?: MysqlServer): Promise<MysqlServer> => {
    const [row] = await run('SELECT VERSION() AS version, @@SESSION.sql_mode AS mode');
    const version = String(row?.version ?? '');
    const mode = String(row?.mode ?? '');
    const flavor = /mariadb/i.test(version) ? 'mariadb' : 'mysql';
    // MariaDB behind an old replication protocol announces itself as `5.5.5-10.x.y-MariaDB`
    const numbers = /(\d+)\.(\d+)\.(\d+)/.exec(version.replace(/^5\.5\.5-(?=\d+\.\d+\.\d+-MariaDB)/i, ''));
    if (!numbers || !atLeast(numbers.slice(1).map(Number), MINIMUM[flavor])) {
        throw new Error(
            `Server version '${version}' is not supported: MySQL from ${MINIMUM.mysql.join('.')} or MariaDB from ${MINIMUM.mariadb.join('.')}`
        );
    }
    if (!/^[A-Z0-9_,]*$/.test(mode)) throw new Error(`Unexpected sql_mode '${mode}'`);
    const modes = new Set(mode.split(',').filter((part) => part.length > 0));
    if (flavor === 'mariadb' && modes.has('ORACLE')) {
        throw new Error('sql_mode ORACLE changes the language of queries and is not supported');
    }
    // with IGNORE_SPACE a built-in keeps its meaning with white space in front of its parenthesis; without it
    // `NOW ()` would call a stored function of that name
    modes.add('IGNORE_SPACE');
    return {
        flavor,
        version,
        sqlMode: [...modes].join(','),
        lexMode: { ansiQuotes: modes.has('ANSI_QUOTES'), noBackslashEscapes: modes.has('NO_BACKSLASH_ESCAPES') },
        natives: known?.version === version ? known.natives : await loadNatives(run),
    };
};

const visible = async (run: Run, schema: string, tables: string[]): Promise<boolean> => {
    const names = tables.map((table) => `'${table}'`).join(', ');
    const [row] = await run(
        `SELECT COUNT(*) AS found FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${schema}' AND TABLE_NAME IN (${names})`
    );
    return Number(row?.found) === tables.length;
};

const upperNames = (rows: Record<string, unknown>[]): string[] => rows.map((row) => String(row.name).toUpperCase());

/**
 * The names a query may put in front of a parenthesis without the operator's word. A loadable function is no
 * stored function: the server finds it without a database, so one that carries a reviewed name which this
 * server does not have itself is taken off where the account can list them.
 */
const loadBuiltins = async (
    run: Run,
    natives: ReadonlySet<string>
): Promise<{ names: Set<string>; listed: boolean }> => {
    const names = new Set(natives);
    // a table the account holds no privilege on is not in information_schema.TABLES
    const listed = await visible(run, 'mysql', ['func']);
    if (listed) for (const name of upperNames(await run('SELECT name FROM mysql.func'))) names.delete(name);
    if (await visible(run, 'performance_schema', ['user_defined_functions'])) {
        const components = await run('SELECT UDF_NAME AS name FROM performance_schema.user_defined_functions');
        for (const name of upperNames(components)) names.delete(name);
    }
    return { names, listed };
};

const LEX_MODES: LexMode[] = [
    { ansiQuotes: false, noBackslashEscapes: false },
    { ansiQuotes: false, noBackslashEscapes: true },
    { ansiQuotes: true, noBackslashEscapes: false },
    { ansiQuotes: true, noBackslashEscapes: true },
];

/**
 * The names a view definition uses, or undefined if it calls a function that is not allowed or cannot be read.
 * The server prints a definition in a form of its own, whatever the session's mode, so it has to pass in every
 * mode: a string that hides a call in one reading shows it in another.
 */
export const namesOfPlainView = (definition: string | null, names: FunctionNames): Set<string> | undefined => {
    if (!definition) return undefined;
    const identifiers = new Set<string>();
    try {
        for (const mode of LEX_MODES) {
            const tokens = lex(definition, mode);
            checkFunctionCalls(tokens, names);
            for (const token of tokens) {
                if (token.type === 'word' || token.type === 'quoted') identifiers.add(token.value.toUpperCase());
            }
        }
    } catch {
        // fail closed: a definition the lexer cannot read, or with a call it does not allow, blocks the view
        return undefined;
    }
    return identifiers;
};

const loadBlockedViews = async (run: Run, names: FunctionNames): Promise<Set<string>> => {
    const views = await run(
        "SELECT TABLE_SCHEMA AS `schema`, TABLE_NAME AS name, VIEW_DEFINITION AS definition FROM information_schema.VIEWS WHERE TABLE_SCHEMA <> 'information_schema'"
    );
    const blocked = new Set<string>();
    const plain = new Map<string, Set<string>>();
    for (const view of views) {
        const name = String(view.name).toUpperCase();
        if (names.allowRoutines.has(name) || names.allowRoutines.has(`${String(view.schema).toUpperCase()}.${name}`)) {
            continue;
        }
        const used = namesOfPlainView(view.definition === null ? null : String(view.definition), names);
        if (used) plain.set(name, used);
        else blocked.add(name);
    }
    // a view that reads a blocked view is blocked too
    for (let changed = true; changed; ) {
        changed = false;
        for (const [name, used] of plain) {
            if (![...blocked].some((other) => used.has(other))) continue;
            blocked.add(name);
            plain.delete(name);
            changed = true;
        }
    }
    return blocked;
};

const READ_PRIVILEGES = new Set(['USAGE', 'SELECT', 'SHOW VIEW', 'SHOW DATABASES']);

/** Reads `SHOW GRANTS`: privileges beyond reading, and grants (roles) whose privileges the list does not show. */
export const credentialOf = (grants: string[]): Pick<MysqlInventory, 'credential' | 'credentialNote'> => {
    let rolesHeld = false;
    for (const grant of grants) {
        const match = /^GRANT (.+?) ON /.exec(grant);
        if (!match) {
            rolesHeld = true;
            continue;
        }
        // column lists (`SELECT (a, b)`) carry commas of their own
        const privileges = (match[1] as string).replace(/\([^)]*\)/g, '').split(',');
        if (privileges.some((privilege) => !READ_PRIVILEGES.has(privilege.trim().toUpperCase()))) {
            return {
                credential: 'write-capable',
                credentialNote: 'account holds privileges beyond SELECT; read-only is enforced by Periscope',
            };
        }
    }
    return rolesHeld
        ? { credential: 'unverified', credentialNote: 'account holds roles whose privileges were not read' }
        : { credential: 'read-only verified', credentialNote: 'account holds no privileges beyond SELECT' };
};

export const loadMysqlInventory = async (
    run: Run,
    server: MysqlServer,
    allowRoutines: ReadonlySet<string>
): Promise<MysqlInventory> => {
    const builtins = await loadBuiltins(run, server.natives);
    const grants = (await run('SHOW GRANTS')).map((row) => String(Object.values(row)[0]));
    return {
        builtins: builtins.names,
        blockedViews: await loadBlockedViews(run, { builtins: builtins.names, allowRoutines }),
        loadableFunctionsListed: builtins.listed,
        ...credentialOf(grants),
    };
};
