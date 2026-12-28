/**
 * The names of the configuration extension's tools. The server lists them and its page calls one of them, so this
 * file has no imports: the page's build takes it as it is.
 */
export const CONFIGURATION_TOOLS = {
    /** Returns what a configuration can choose; the configuration page is its view. */
    options: 'get_configuration_options',
    /** Checks a configuration; the host keeps what it accepted. */
    validate: 'validate_configuration',
} as const;
