import { Readable } from 'node:stream';
import type { OutgoingFile } from '../artifacts/target.ts';
import { unlessAborted } from '../core/abort.ts';
import { isPeriscopeError, PeriscopeError, toPeriscopeError } from '../core/errors.ts';
import { extensionFor } from '../core/media.ts';
import type { ResultStore } from '../results/store/store.ts';
import { MANIFEST_PATH, type Manifest } from '../results/types.ts';
import type { FileContent, FileProvider, FileReference } from '../sources/adapter.ts';

/** What an export consists of: the parts of a result as they are stored, or original files of its source. */

/** The description that goes out beside the parts: what the result is, without what only Periscope needs. */
const describeParts = (manifest: Manifest): Buffer => {
    const { version, source, status, format, compression, rowCount, bytes, schema, createdAt, completedAt } = manifest;
    const description = {
        version,
        source,
        status,
        format,
        compression,
        rowCount,
        bytes,
        schema,
        files: manifest.files.map(({ path, rowStart, rowCount, bytes, sha256 }) => ({
            path,
            rowStart,
            rowCount,
            bytes,
            sha256,
        })),
        blobCount: manifest.blobCount,
        blobBytes: manifest.blobBytes,
        mayContainDuplicates: manifest.mayContainDuplicates,
        limitReached: manifest.limitReached,
        createdAt,
        completedAt,
        error: manifest.error,
    };
    return Buffer.from(`${JSON.stringify(description, null, 1)}\n`);
};

/** All parts of a result and their description. */
export const partsOf = (store: ResultStore, manifest: Manifest): OutgoingFile[] => {
    const description = describeParts(manifest);
    return [
        ...manifest.files.map(({ path, bytes, sha256 }) => ({
            path,
            size: bytes,
            sha256,
            open: () =>
                store.stream(`${manifest.resultId}/${path}`).catch((error: unknown) => {
                    if (!isPeriscopeError(error) || error.code !== 'not_found') throw error;
                    throw new PeriscopeError(
                        'expired',
                        'The result expired before it was exported; run the query again'
                    );
                }),
        })),
        { path: MANIFEST_PATH, size: description.length, open: async () => Readable.from([description]) },
    ];
};

const MAX_NAME_BYTES = 200;

/** Splits a name before its extension, which is short and has no blanks; `.profile` has none. */
const splitName = (name: string): [string, string] => {
    const [, stem = name, extension = ''] = /^(.+?)((?:\.tar)?\.[^.\s]{1,10})$/.exec(name) ?? [];
    return [stem, extension];
};

/** The last part of a file's name at its source, as a name every file system and the artifact service take. */
const readableName = (name: string, contentType: string): string => {
    const last = (name.split('/').pop() ?? '')
        .toWellFormed()
        .replace(/[\p{Cc}\\]/gu, '_')
        .trim();
    const [stem, extension] = splitName(/^\.*$/.test(last) ? 'file' : last);
    let short = stem;
    while (Buffer.byteLength(short) > MAX_NAME_BYTES) short = [...short].slice(0, -1).join('');
    return `${short}${extension || extensionFor(contentType)}`;
};

/** Gives every file a name of its own: the second `report.pdf` becomes `report (2).pdf`. */
const distinct = (names: string[]): string[] => {
    // some file systems tell neither case nor the composition of characters apart
    const keyOf = (name: string): string => name.normalize('NFC').toLowerCase();
    const taken = new Set<string>();
    return names.map((name) => {
        const [stem, extension] = splitName(name);
        let candidate = name;
        for (let i = 2; taken.has(keyOf(candidate)); i++) candidate = `${stem} (${i})${extension}`;
        taken.add(keyOf(candidate));
        return candidate;
    });
};

const openFile = async (
    provider: FileProvider,
    reference: FileReference,
    signal: AbortSignal,
    range?: { offset: number; length: number }
): Promise<FileContent> => {
    const opening = provider.openFile(reference, range);
    try {
        return await unlessAborted(opening, signal);
    } catch (error) {
        // what the source still opens after an abort has no taker
        void opening.then(
            (content) => content.stream.destroy(),
            () => undefined
        );
        throw toPeriscopeError(error, 'source_error');
    }
};

/** Original files, read from their source when they go out. Asks the source for the size and type of each first. */
export const originalsOf = async (
    provider: FileProvider,
    references: FileReference[],
    signal: AbortSignal
): Promise<OutgoingFile[]> => {
    const heads: { size: number; name: string }[] = [];
    for (const reference of references) {
        const { size, contentType, stream } = await openFile(provider, reference, signal, { offset: 0, length: 1 });
        stream.destroy();
        heads.push({ size, name: readableName(reference.name, contentType) });
    }
    const paths = distinct(heads.map((head) => head.name));
    return references.map((reference, i) => ({
        path: paths[i] as string,
        size: (heads[i] as { size: number }).size,
        open: async (opening) => (await openFile(provider, reference, opening)).stream,
    }));
};
