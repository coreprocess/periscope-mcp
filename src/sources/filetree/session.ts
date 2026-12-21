/**
 * What the file tree sources (`sftp`, `smb`) have in common: a tree of directories and files under a configured
 * root, of which a session can list a directory, say where a link leads, and read a file. Nothing else: the
 * interface has no way to write (concept §7.1 A). Paths are relative to the root, with `/` between segments and
 * `''` for the root itself.
 */

import { PeriscopeError } from '../../core/errors.ts';

export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';

export interface TreeEntry {
    name: string;
    /** false: the server's bytes for the name are not valid text, so it is listed but cannot be asked for again. */
    addressable: boolean;
    kind: EntryKind;
    size: number;
    /** Milliseconds since the epoch, where the server reports a time. */
    modified: number | undefined;
}

/** What a path leads to once links are followed: always under the root. */
export interface TreeTarget {
    path: string;
    kind: EntryKind;
    size: number;
    modified: number | undefined;
}

export interface OpenTreeFile {
    size: number;
    modified: number | undefined;
    /** The bytes `[offset, offset + length)`; fails if the file ends before them. */
    read(offset: number, length: number): AsyncIterable<Buffer>;
    close(): Promise<void>;
}

/** A directory cannot be listed: it is gone since it was seen, or the server's user may not read it. */
export class DirectoryUnreadableError extends PeriscopeError {
    readonly gone: boolean;

    constructor(path: string, gone: boolean) {
        super(
            gone ? 'not_found' : 'source_error',
            gone
                ? `The directory '${path}' does not exist`
                : `The directory '${path}' cannot be listed: permission denied`
        );
        this.gone = gone;
    }
}

/** One connection to the server. Calls may overlap. */
export interface TreeSession {
    /** False once the connection is gone. */
    readonly alive: boolean;
    /**
     * The entries of a directory, in the pages the server sends; `.` and `..` are left out. The path must be free of
     * links (a path `follow` returned, or one built from such a path and the names listed below it); a directory
     * that is gone or may not be read fails with `DirectoryUnreadableError`.
     */
    list(path: string): AsyncIterable<TreeEntry[]>;
    /** Where a path leads, or undefined if that is nowhere, outside the root, or cannot be verified. */
    follow(path: string): Promise<TreeTarget | undefined>;
    /** Opens a file for reading, after following links like `follow`. */
    open(path: string): Promise<OpenTreeFile>;
    /** Ends the connection at once, with whatever is in flight. */
    destroy(): void;
}

/** The pin of a file's state at query time: reading it later fails if size or modification time differ. */
export const pinOf = (file: { size: number; modified: number | undefined }): string =>
    `"${file.modified ?? 0}-${file.size}"`;
