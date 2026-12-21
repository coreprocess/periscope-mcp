import { loadModule, parseSync } from 'libpg-query';
import { QueryRejectedError } from '../../core/errors.ts';

/**
 * Syntax-tree guard for Postgres (concept §7.1 B). Uses the Postgres parser itself
 * (libpg-query, WASM) and accepts exactly one SELECT, or EXPLAIN of one.
 */

/**
 * Functions with side effects that a READ ONLY transaction does not prevent, functions that run a query given as
 * text or read a relation given by name (the guard never sees that query or relation), and functions that hand out
 * what the closed system relations hold: settings, statement texts, connection strings.
 */
const DENIED_FUNCTIONS = [
    /^query_to_xml/,
    /^cursor_to_xml/,
    /^table_to_xml/,
    /^schema_to_xml/,
    /^database_to_xml/,
    /^ts_stat$/,
    /^ts_rewrite$/,
    /^crosstab/,
    /^connectby$/,
    /^xpath_table$/,
    /^get_raw_page$/,
    /^pg_get_wal_/,
    /^pg_show_all_/,
    /^pg_hba_file_rules$/,
    /^pg_ident_file_mappings$/,
    /^pg_stat_get_activity$/,
    /^pg_stat_get_backend_activity$/,
    /^pg_stat_get_wal_receiver$/,
    /^pg_stat_statements/,
    /^pg_prepared_statement$/,
    /^pg_cursor$/,
    /^dblink/,
    /^oracle_execute$/,
    /^pg_background/,
    /^pg_advisory/,
    /^pg_try_advisory/,
    /^pg_notify$/,
    /^pg_terminate_backend$/,
    /^pg_cancel_backend$/,
    /^pg_reload_conf$/,
    /^pg_rotate_logfile/,
    /^pg_logical_emit_message$/,
    /^pg_stat_reset/,
    /^pg_switch_wal$/,
    /^pg_create_.*_replication_slot$/,
    /^pg_drop_replication_slot$/,
    /^pg_replication_slot_advance$/,
    /^pg_copy_.*_replication_slot$/,
    /^pg_sync_replication_slots$/,
    /^pg_logical_slot_/,
    /^pg_replication_origin_/,
    /^pg_create_restore_point$/,
    /^pg_log_standby_snapshot$/,
    /^pg_backup_/,
    /^pg_wal_replay_/,
    /^pg_promote$/,
    /^pg_log_backend_memory_contexts$/,
    /^pg_read_file$/,
    /^pg_read_binary_file$/,
    /^pg_ls_/,
    /^pg_file_/,
    /^set_config$/,
    /^lo_/,
    /^nextval$/,
    /^setval$/,
    /^txid_current$/,
    /^pg_current_xact_id$/,
    /^pg_import_system_collations$/,
    /^pg_sleep/,
];

/**
 * Denied to a query only: the caller picks the setting, and settings carry secrets. A view that calls it shows
 * the setting its author chose and stays readable.
 */
const DENIED_IN_QUERIES = [/^current_setting$/];

/** Schemas of extensions that keep secrets: a query calls none of their functions and reads none of their relations. */
export const SECRET_SCHEMAS = ['azure_ai'];

/** Schemas whose functions are denied whatever their name. */
const DENIED_SCHEMAS = new Set(['cron', 'dblink', ...SECRET_SCHEMAS]);

const matches = (patterns: RegExp[], name: string): boolean => {
    const bare = name.toLowerCase().split('.').pop() as string;
    return patterns.some((pattern) => pattern.test(bare));
};

/** Whether a function, named as it is written (`name` or `schema.name`), is denied to queries and views alike. */
export const isDeniedFunction = (name: string): boolean =>
    matches(DENIED_FUNCTIONS, name) ||
    name
        .toLowerCase()
        .split('.')
        .slice(0, -1)
        .some((schema) => DENIED_SCHEMAS.has(schema));

const namesOf = (list: string): Set<string> => new Set(list.trim().split(/\s+/));

/**
 * The relations of the server's own schemas that a query may read: what describes the structure of the data, and
 * counters of activity. Every other relation of these schemas is closed, a new one of a later server version
 * included. Closed on purpose: role passwords and settings (pg_authid, pg_shadow, pg_roles, pg_user,
 * pg_db_role_setting), foreign data wrappers, servers, tables and user mappings (their options carry connection
 * details and passwords), subscriptions (connection strings), settings and configuration files, large objects,
 * statistics that hold column contents (pg_statistic, pg_stats, extended statistics data), and what shows the
 * statements of sessions (pg_stat_activity, prepared statements, cursors).
 */
const OPEN_SYSTEM_RELATIONS = new Map([
    [
        'pg_catalog',
        namesOf(`
        pg_aggregate pg_am pg_amop pg_amproc pg_attrdef pg_attribute pg_available_extension_versions
        pg_available_extensions pg_cast pg_class pg_collation pg_constraint pg_conversion pg_database
        pg_depend pg_description pg_enum pg_event_trigger pg_extension pg_index pg_indexes pg_inherits
        pg_language pg_locks pg_matviews pg_namespace pg_opclass pg_operator pg_opfamily
        pg_partitioned_table pg_policies pg_policy pg_proc pg_publication pg_publication_namespace
        pg_publication_rel pg_publication_tables pg_range pg_rules pg_sequence pg_sequences pg_shdepend
        pg_shdescription pg_stat_all_indexes pg_stat_all_tables pg_stat_archiver pg_stat_bgwriter
        pg_stat_checkpointer pg_stat_database pg_stat_database_conflicts pg_stat_io pg_stat_progress_analyze
        pg_stat_progress_basebackup pg_stat_progress_cluster pg_stat_progress_copy
        pg_stat_progress_create_index pg_stat_progress_vacuum pg_stat_slru pg_stat_sys_indexes
        pg_stat_sys_tables pg_stat_user_functions pg_stat_user_indexes pg_stat_user_tables pg_stat_wal
        pg_stat_xact_all_tables pg_stat_xact_sys_tables pg_stat_xact_user_functions pg_stat_xact_user_tables
        pg_statio_all_indexes pg_statio_all_sequences pg_statio_all_tables pg_statio_sys_indexes
        pg_statio_sys_sequences pg_statio_sys_tables pg_statio_user_indexes pg_statio_user_sequences
        pg_statio_user_tables pg_statistic_ext pg_tables pg_tablespace pg_timezone_abbrevs pg_timezone_names
        pg_transform pg_trigger pg_ts_config pg_ts_config_map pg_ts_dict pg_ts_parser pg_ts_template pg_type
        pg_views`),
    ],
    [
        'information_schema',
        namesOf(`
        attributes character_sets check_constraint_routine_usage check_constraints
        collation_character_set_applicability collations column_column_usage column_domain_usage
        column_privileges column_udt_usage columns constraint_column_usage constraint_table_usage
        domain_constraints domain_udt_usage domains element_types information_schema_catalog_name
        key_column_usage parameters referential_constraints role_column_grants role_routine_grants
        role_table_grants routine_column_usage routine_privileges routine_routine_usage
        routine_sequence_usage routine_table_usage routines schemata sequences sql_features
        sql_implementation_info sql_parts sql_sizing table_constraints table_privileges tables
        triggered_update_columns triggers user_defined_types view_column_usage view_routine_usage
        view_table_usage views`),
    ],
]);

/**
 * The schemas whose relations a query reaches by a bare name and may not read in full: the inventory reads their
 * relation names from the server. The other schemas of the server itself (pg_toast, pg_temp_…) are closed as a
 * whole and only reached by their name.
 */
export const GUARDED_SCHEMAS = [...OPEN_SYSTEM_RELATIONS.keys(), ...SECRET_SCHEMAS];

const isOpenIn = (schema: string, name: string): boolean => {
    const open = OPEN_SYSTEM_RELATIONS.get(schema);
    if (open) return open.has(name);
    // every schema whose name starts with pg_ is the server's own: user schemas cannot take such a name
    return !schema.startsWith('pg_') && !SECRET_SCHEMAS.includes(schema);
};

/**
 * Whether a query may not read `relation`, named as it is written (`name` or `schema.name`). Which relation a bare
 * name means is decided by the server's search path, so it is closed as soon as one guarded schema of the server
 * (`guardedRelations`, lowercased `schema.name`) has a closed relation of that name. Names are compared in lower
 * case: a quoted name in upper case is another relation and is closed with its namesake.
 */
export const isClosedRelation = (relation: string, guardedRelations: ReadonlySet<string>): boolean => {
    const lowered = relation.toLowerCase();
    const dot = lowered.indexOf('.');
    if (dot >= 0) return !isOpenIn(lowered.slice(0, dot), lowered.slice(dot + 1));
    return GUARDED_SCHEMAS.some((schema) => guardedRelations.has(`${schema}.${lowered}`) && !isOpenIn(schema, lowered));
};

export interface ParsedQuery {
    kind: 'select' | 'explain';
    /** The SELECT text to run (for EXPLAIN, the inner statement is still sent as written). */
    functions: string[];
    relations: string[];
    analyze: boolean;
}

let loaded: Promise<void> | undefined;
export const ensureParser = (): Promise<void> => {
    loaded ??= loadModule();
    return loaded;
};

type Node = Record<string, unknown>;

const FORBIDDEN_NODES = new Set([
    'InsertStmt',
    'UpdateStmt',
    'DeleteStmt',
    'MergeStmt',
    'CopyStmt',
    'CallStmt',
    'DoStmt',
    'VariableSetStmt',
    'TransactionStmt',
    'LockStmt',
    'NotifyStmt',
    'ListenStmt',
    'CreateTableAsStmt',
]);

const nameOf = (parts: unknown): string =>
    ((parts as Node[] | undefined) ?? [])
        .map((p) => ((p.String as Node | undefined)?.sval as string | undefined) ?? '')
        .join('.');

/** A relation as the statement names it: `name` or `schema.name`. */
const relationOf = (range: Node): string => [range.schemaname, range.relname].filter(Boolean).join('.');

/** Walks the parse tree, rejecting forbidden constructs and collecting functions and relations. */
const walk = (value: unknown, found: { functions: string[]; relations: string[] }): void => {
    if (Array.isArray(value)) {
        for (const item of value) walk(item, found);
        return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value as Node)) {
        if (FORBIDDEN_NODES.has(key)) {
            throw new QueryRejectedError(`Only reading queries are allowed (found ${key.replace(/Stmt$/, '')})`);
        }
        if (key === 'SelectStmt') {
            const select = child as Node;
            if (select.intoClause) throw new QueryRejectedError('SELECT … INTO creates a table and is not allowed');
            if (Array.isArray(select.lockingClause) && select.lockingClause.length > 0) {
                throw new QueryRejectedError('Row locking (FOR UPDATE/SHARE) is not allowed');
            }
        }
        if (key === 'FuncCall') {
            const name = nameOf((child as Node).funcname);
            if (isDeniedFunction(name) || matches(DENIED_IN_QUERIES, name)) {
                throw new QueryRejectedError(
                    `Function '${name}' is not allowed (side effects, a query or relation the guard cannot check, or settings and statement texts, which can carry secrets)`
                );
            }
            found.functions.push(name);
        }
        if (key === 'RangeVar') found.relations.push(relationOf(child as Node));
        walk(child, found);
    }
};

/** Collects function calls and relations of any statement without judging it (used for view definitions). */
export const collectReferences = (sql: string): { functions: string[]; relations: string[] } => {
    const found = { functions: [] as string[], relations: [] as string[] };
    const visit = (value: unknown): void => {
        if (Array.isArray(value)) {
            for (const item of value) visit(item);
            return;
        }
        if (value === null || typeof value !== 'object') return;
        for (const [key, child] of Object.entries(value as Node)) {
            if (key === 'FuncCall') found.functions.push(nameOf((child as Node).funcname));
            if (key === 'RangeVar') found.relations.push(relationOf(child as Node));
            visit(child);
        }
    };
    visit(parseSync(sql));
    return found;
};

export const parseReadOnlyQuery = (sql: string): ParsedQuery => {
    let tree: { stmts?: { stmt?: Node }[] };
    try {
        tree = parseSync(sql) as unknown as { stmts?: { stmt?: Node }[] };
    } catch (error) {
        throw new QueryRejectedError(`SQL syntax error: ${error instanceof Error ? error.message : String(error)}`);
    }
    const statements = tree.stmts ?? [];
    if (statements.length !== 1) throw new QueryRejectedError('Exactly one statement is allowed');
    const statement = statements[0]?.stmt ?? {};
    const [type] = Object.keys(statement);
    const found = { functions: [] as string[], relations: [] as string[] };

    if (type === 'SelectStmt') {
        walk(statement, found);
        return { kind: 'select', ...found, analyze: false };
    }
    if (type === 'ExplainStmt') {
        const explain = statement.ExplainStmt as Node;
        const inner = explain.query as Node | undefined;
        if (!inner || Object.keys(inner)[0] !== 'SelectStmt') {
            throw new QueryRejectedError('EXPLAIN is only allowed for SELECT statements');
        }
        walk(inner, found);
        const options = ((explain.options as Node[] | undefined) ?? []).map(
            (o) => ((o.DefElem as Node | undefined)?.defname as string | undefined) ?? ''
        );
        return { kind: 'explain', ...found, analyze: options.includes('analyze') };
    }
    throw new QueryRejectedError(`Only SELECT queries are allowed (got ${type?.replace(/Stmt$/, '') ?? 'nothing'})`);
};
