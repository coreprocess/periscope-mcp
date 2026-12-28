/**
 * The limits of a configuration. The page checks them as a person types and the server when it reads a value, so
 * this file has no imports: the page's build takes it as it is.
 */

/** What a source group is named like: it becomes the name of a tool. */
export const GROUP_NAME_PATTERN = /^[a-z0-9_-]{1,64}$/;
export const MAX_GROUPS = 100;
export const MAX_ENTRIES_PER_GROUP = 200;
export const MAX_MEMBERS_PER_ENTRY = 1000;
export const MAX_DESCRIPTION_CHARS = 500;
export const MAX_MEMBER_ID_CHARS = 1024;
