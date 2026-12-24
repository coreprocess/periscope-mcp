import { z } from 'zod';
import { DirectoryTarget } from '../artifacts/directory.ts';
import { resolveArtifactLink } from '../artifacts/hosts.ts';
import type { ArtifactTarget } from '../artifacts/target.ts';
import { UploadLink } from '../artifacts/upload-link.ts';
import type { Config } from '../config/env.ts';
import { PeriscopeError } from '../core/errors.ts';
import type { ExportState } from '../exports/state.ts';

/** How many original files one export takes. */
export const MAX_EXPORT_FILES = 200;

/**
 * Where a server exports to: over http only to an artifact, by link; started locally (stdio) to a directory of this
 * computer, and to an artifact if one of its hosts is configured. Without either there is no export.
 */
export const exportTargets = (config: Config): { link: boolean; directory: boolean } => ({
    link: config.artifactHosts.length > 0,
    directory: config.transport === 'stdio',
});

const targetSchemas = {
    link: z
        .string()
        .describe(
            'Upload link of a Lighttable artifact (https://<host>/l/<token>), exactly as Lighttable gave it. ' +
                'It is a secret, works for one export and for one hour at most, and must be made without keep_files'
        ),
    directory: z.string().describe('Absolute path of a directory on this computer that is empty or does not exist yet'),
};

export interface ExportArguments {
    resultId: string;
    link?: string | undefined;
    directory?: string | undefined;
    files?: string[] | undefined;
}

export const exportInputSchema = (config: Config): z.ZodType<ExportArguments> => {
    const targets = exportTargets(config);
    const { link, directory } = targetSchemas;
    const common = {
        resultId: z.string(),
        files: z
            .array(z.string())
            .max(MAX_EXPORT_FILES)
            .optional()
            .describe(
                'Original files to export instead of the rows: the `file` values of rows (files/…), verbatim. ' +
                    'Leave out to export the whole result'
            ),
    };
    if (!targets.link) return z.object({ ...common, directory });
    if (!targets.directory) return z.object({ ...common, link });
    return z.object({ ...common, link: link.optional(), directory: directory.optional() });
};

const TARGET_TEXT = {
    link:
        'an artifact in Lighttable: create an artifact there first, get an upload link for it, and pass that as link. ' +
        'Each export needs an upload link of its own, made without keep_files, and becomes one version of the artifact',
    directory: 'an empty or new directory on this computer, passed as directory',
};

export const exportDescription = (config: Config): string => {
    const { link, directory } = exportTargets(config);
    const where = [link && TARGET_TEXT.link, directory && TARGET_TEXT.directory].filter((text) => text !== false);
    return [
        `Writes a result as files to ${where.join('; or to ')}.`,
        'Exports the whole result with full values: every part exactly as stored (part-0000.parquet, … or part-0000.ndjson.gz, …) ' +
            'and a manifest.json with the columns, row counts and parts. Read them there with DuckDB ' +
            "(read_parquet('part-*.parquet'), read_json('part-*.ndjson.gz')), jq (zcat part-*.ndjson.gz | jq) or pandas.",
        'With files, exports the named original files of the source instead (documents, images, logs that the rows refer to), ' +
            'read from the source now, under their own names; `paths` of the answer names them in the order given.',
        'The query must have ended. A short export is done when the call returns; a longer one goes on in the background with status ' +
            '"running": follow it with get_result (exports), stop it with cancel_query. A failed export leaves nothing behind; ' +
            `start it again with ${link ? 'a new upload link' : 'the same directory'}. ` +
            'With status "unconfirmed" the files may have arrived all the same: look there first.',
    ].join(' ');
};

/** The place an export goes to, from what the caller named; exactly one of the two. */
export const exportTargetOf = (
    config: Config,
    { link, directory }: Pick<ExportArguments, 'link' | 'directory'>
): ArtifactTarget => {
    if (link && directory) throw new PeriscopeError('invalid_argument', 'Give either link or directory, not both');
    if (link) return new UploadLink(resolveArtifactLink(link, config.artifactHosts));
    if (directory) return new DirectoryTarget(directory);
    const expected = exportTargets(config);
    const names = [expected.link && 'link', expected.directory && 'directory'].filter((name) => name !== false);
    throw new PeriscopeError('invalid_argument', `Say where to export to: ${names.join(' or ')}`);
};

/** An export as callers see it. */
export const describeExport = (state: ExportState) => ({
    exportId: state.exportId,
    status: state.status,
    startedAt: state.startedAt,
    ...(state.completedAt ? { completedAt: state.completedAt } : {}),
    ...(state.status === 'succeeded' ? {} : { progress: state.progress }),
    ...(state.total ? { total: state.total } : {}),
    ...(state.paths ? { paths: state.paths } : {}),
    ...state.destination,
    ...(state.error ? { error: state.error } : {}),
});

/** How many names of original files `get_result` lists; the answer of `export_result` has them all. */
const MAX_LISTED_PATHS = 50;
/** How many exports are listed besides the running or latest one. */
const MAX_OLDER_EXPORTS = 10;

/** The exports of a result, sorted as the service does, in bounded size: the first in detail, some more in short. */
export const describeExports = ([current, ...others]: ExportState[]) => {
    if (!current) return {};
    const { paths = [], ...detailed } = describeExport(current);
    const listed = others.slice(0, MAX_OLDER_EXPORTS).map((state) => {
        const { paths: _paths, progress: _progress, total: _total, ...short } = describeExport(state);
        return short;
    });
    return {
        exports: [
            {
                ...detailed,
                ...(paths.length > 0 ? { paths: paths.slice(0, MAX_LISTED_PATHS) } : {}),
                ...(paths.length > MAX_LISTED_PATHS ? { morePaths: paths.length - MAX_LISTED_PATHS } : {}),
            },
            ...listed,
        ],
        ...(others.length > listed.length ? { moreExports: others.length - listed.length } : {}),
    };
};
