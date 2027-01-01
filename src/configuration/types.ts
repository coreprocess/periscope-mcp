/**
 * What the server and its configuration page exchange: the configuration itself and the answer of
 * `get_configuration_options`. Like `limits.ts`, this file has no imports, so the page's build takes it as it is.
 */

/** One source of a group. */
export interface GroupEntry {
    source: string;
    /**
     * For a source that discovers its members: `all` for the source as a whole, with the members it finds later,
     * or the ids of single members. A fixed source has none.
     */
    members?: 'all' | string[];
}

/**
 * A rule by which a group takes sources without naming them: every source of the server that fits, with the ones
 * that are added later. It says which sources to take (`types`, `labels`), or which not to (`exceptTypes`,
 * `exceptLabels`), or neither for every source. A source that discovers its members is taken as a whole.
 */
export interface GroupRule {
    /** Only sources of these types, and the ones `labels` takes. */
    types?: string[];
    /** Only sources that carry one of these labels, and the ones `types` takes. */
    labels?: string[];
    /** Not the sources of these types. Not together with `types` or `labels`. */
    exceptTypes?: string[];
    /** Not the sources that carry one of these labels. Not together with `types` or `labels`. */
    exceptLabels?: string[];
    /** The names of sources the rule leaves out. */
    except: string[];
}

/** A group of sources. It becomes one tool, named as the group. */
export interface SourceGroup {
    name: string;
    description: string;
    /** The sources the group names. */
    entries: GroupEntry[];
    /** The sources the group takes by a rule, beside the ones it names; an entry decides for its source. */
    all?: GroupRule;
}

export interface Configuration {
    version: 1;
    groups: SourceGroup[];
}

export interface MemberOption {
    id: string;
    name: string;
    description: string;
}

/** A source a configuration can name. One that discovers its members has them here, as far as they are listed. */
export interface SourceOption {
    name: string;
    type: string;
    description: string;
    /** The labels the server's settings give the source. */
    labels: string[];
    discovers: boolean;
    members?: MemberOption[];
    /** Set when the source stands for more members than it lists. */
    truncated?: boolean;
    /** Why the members could not be listed; the source can still be chosen as a whole. */
    error?: string;
}

/** An entry of the stored configuration that names something this caller cannot choose (any more). */
export interface MissingEntry {
    group: string;
    source: string;
    /** The member that is gone; left out when it is the source itself, or its kind, that does not fit. */
    member?: string;
}

export type StoredConfiguration =
    /** The host has none. */
    | { state: 'none' }
    | { state: 'readable'; configuration: Configuration; missing: MissingEntry[] }
    /** The stored value is no configuration this server reads; a person has to make a new one. */
    | { state: 'unreadable'; problems: string[] };

/** The answer of `get_configuration_options`. */
export interface ConfigurationOptions {
    sources: SourceOption[];
    /** The types of source this server knows, for the rule of a group. */
    types: string[];
    stored: StoredConfiguration;
}

/** The answer of `validate_configuration` for a configuration it accepts. */
export interface AcceptedConfiguration {
    configuration: Configuration;
    summary: string;
}
