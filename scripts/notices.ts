/**
 * Writes `dist/THIRD-PARTY-NOTICES.txt`: the licence of every package the server runs with and of every package
 * built into the configuration page, with the licence texts. It is part of `pnpm build`.
 *
 * It reads two lists that maintained tools make: the production dependencies from `pnpm licenses list --prod --json`
 * (standard input) and the packages in the page's bundle from Vite (`build.license` in `page/vite.config.ts`).
 * The text of a licence comes from the package itself: its licence and notice files, or else the licence section of
 * its README. A package that publishes its licence only in its repository has the text in `third-party/<package>/`
 * (where each comes from: `third-party/SOURCES.md`).
 *
 * It fails when a package has no licence text at all, and when `third-party/` holds texts for a package that is
 * not part of the build any more: a notices file with a gap is not written.
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { z } from 'zod';

const ROOT = join(import.meta.dirname, '..');
const SUPPLIED_DIRECTORY = join(ROOT, 'third-party');
const PAGE_LICENCES_FILE = join(ROOT, 'page', 'dist', '.vite', 'licenses.json');
const NOTICES_FILE = join(ROOT, 'dist', 'THIRD-PARTY-NOTICES.txt');

const LICENCE_FILE = /^(licen[sc]e|copying|notice|copyright)/i;
const RULE = '-'.repeat(78);

const installedPackages = z.record(
    z.string(),
    z.array(
        z.object({
            name: z.string(),
            versions: z.array(z.string()),
            paths: z.array(z.string()),
            license: z.string(),
            author: z.string().optional(),
            homepage: z.string().optional(),
        })
    )
);

const bundledPackages = z.array(
    z.object({
        name: z.string(),
        version: z.string(),
        identifier: z.string().optional(),
        text: z.string().optional(),
    })
);

interface LicenceText {
    /** Where the text stands, as a reader finds it. */
    readonly from: string;
    readonly text: string;
}

interface Notice {
    readonly name: string;
    readonly version: string;
    readonly licence: string;
    readonly author?: string;
    readonly homepage?: string;
    readonly texts: LicenceText[];
}

/** The files of a directory, sorted; none when there is no such directory. */
const filesOf = async (directory: string): Promise<string[]> => {
    if (!existsSync(directory)) return [];
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
};

const textsIn = async (directory: string, names: string[], from: (name: string) => string): Promise<LicenceText[]> =>
    Promise.all(
        names.map(async (name) => ({ from: from(name), text: (await readFile(join(directory, name), 'utf8')).trim() }))
    );

/** The texts kept in this repository for a package that publishes its licence only in its own. */
const suppliedFor = async (name: string): Promise<LicenceText[]> => {
    const directory = join(SUPPLIED_DIRECTORY, ...name.split('/'));
    return textsIn(directory, await filesOf(directory), (file) => `third-party/${name}/${file} of Periscope`);
};

const isHeading = (lines: string[], index: number): boolean =>
    /^#{1,6}\s/.test(lines[index] ?? '') ||
    ((lines[index] ?? '').trim() !== '' && /^(={3,}|-{3,})\s*$/.test(lines[index + 1] ?? ''));

/** The section of a README that is headed "License", in either way Markdown writes a heading. */
const licenceSectionOf = (readme: string): string | undefined => {
    const lines = readme.split(/\r?\n/);
    const start = lines.findIndex(
        (line, index) => isHeading(lines, index) && /^(#{1,6}\s*)?licen[sc]e\s*$/i.test(line.trim())
    );
    if (start < 0) return undefined;
    const body = /^#/.test(lines[start] ?? '') ? start + 1 : start + 2;
    const next = lines.findIndex((_line, index) => index >= body && isHeading(lines, index));
    const section = lines
        .slice(body, next < 0 ? lines.length : next)
        .join('\n')
        .trim();
    return section === '' ? undefined : section;
};

const readmeLicenceIn = async (directory: string): Promise<LicenceText[]> => {
    const readme = (await filesOf(directory)).find((name) => /^readme(\.|$)/i.test(name));
    if (readme === undefined) return [];
    const section = licenceSectionOf(await readFile(join(directory, readme), 'utf8'));
    return section === undefined ? [] : [{ from: `the licence section of the package's ${readme}`, text: section }];
};

/** What a package itself says, and what this repository keeps for it. */
const textsOfInstalled = async (name: string, directory: string): Promise<LicenceText[]> => {
    const files = (await filesOf(directory)).filter((file) => LICENCE_FILE.test(file));
    const own = await textsIn(directory, files, (file) => `${file} of the package`);
    const supplied = await suppliedFor(name);
    if (own.length + supplied.length > 0) return [...own, ...supplied];
    return readmeLicenceIn(directory);
};

const serverNotices = async (listing: string): Promise<Notice[]> => {
    const packages = Object.values(installedPackages.parse(JSON.parse(listing))).flat();
    const notices = await Promise.all(
        packages.flatMap((entry) =>
            entry.paths.map(async (directory, index) => ({
                name: entry.name,
                version: entry.versions[index] ?? entry.versions.join(', '),
                licence: entry.license,
                author: entry.author,
                homepage: entry.homepage,
                texts: await textsOfInstalled(entry.name, directory),
            }))
        )
    );
    return notices;
};

const pageNotices = async (): Promise<Notice[]> => {
    const bundled = bundledPackages.parse(JSON.parse(await readFile(PAGE_LICENCES_FILE, 'utf8')));
    return Promise.all(
        bundled.map(async (entry) => ({
            name: entry.name,
            version: entry.version,
            licence: entry.identifier ?? 'Unknown',
            texts: [
                ...(entry.text === undefined
                    ? []
                    : [{ from: 'the licence file of the package', text: entry.text.trim() }]),
                ...(await suppliedFor(entry.name)),
            ],
        }))
    );
};

/** The packages that `third-party/` holds texts for: every directory in it that has files. */
const suppliedPackages = async (directory = SUPPLIED_DIRECTORY, name = ''): Promise<string[]> => {
    const entries = await readdir(directory, { withFileTypes: true });
    const below = await Promise.all(
        entries
            .filter((entry) => entry.isDirectory())
            .map((entry) =>
                suppliedPackages(join(directory, entry.name), name === '' ? entry.name : `${name}/${entry.name}`)
            )
    );
    const here = name !== '' && entries.some((entry) => entry.isFile()) ? [name] : [];
    return [...here, ...below.flat()];
};

const byName = (one: Notice, other: Notice): number =>
    one.name.localeCompare(other.name, 'en') || one.version.localeCompare(other.version, 'en');

const written = (notice: Notice): string =>
    [
        RULE,
        `${notice.name} ${notice.version}`,
        `Licence: ${notice.licence}`,
        ...(notice.author === undefined ? [] : [`Author: ${notice.author}`]),
        ...(notice.homepage === undefined ? [] : [`Homepage: ${notice.homepage}`]),
        RULE,
        ...notice.texts.flatMap((licence) => ['', `[${licence.from}]`, '', licence.text]),
        '',
    ].join('\n');

const part = (title: string, notices: Notice[]): string =>
    ['', '='.repeat(78), `${title} (${notices.length})`, '='.repeat(78), '', ...notices.map(written)].join('\n');

const HEADER = `Third-party software in Periscope

This file is written when Periscope is built (scripts/notices.ts). It names every package the server runs
with (its production dependencies as installed) and every package built into the configuration page
(page/dist/index.html), each with its licence as the package declares it and the licence texts the package
ships. Where a package ships no licence file, the text is the one its authors publish in their repository
(kept in third-party/ of Periscope) or the licence section of the package's README.

@kusto/language-service-next contains Kusto.Language of Microsoft and Bridge.NET of Object.NET, Inc. The package
ships no licence file and its package.json says MIT; the repository it is built from
(github.com/microsoft/Kusto-Query-Language) and the packages of Bridge.NET are under the Apache License 2.0. Both
texts stand at that package.

The container image holds, besides these packages: Node.js (licence: /usr/local/LICENSE in the image), the
packages of Debian (/usr/share/doc/*/copyright) and Oracle Instant Client Basic Light
(/opt/oracle/instantclient/BASIC_LITE_LICENSE).
`;

const server = (await serverNotices(await text(process.stdin))).sort(byName);
const page = (await pageNotices()).sort(byName);

const withoutText = [...server, ...page].filter((notice) => notice.texts.length === 0);
if (withoutText.length > 0) {
    const names = withoutText.map((notice) => `${notice.name} ${notice.version}`).join(', ');
    throw new Error(`No licence text for: ${names}. Put the text its authors publish into third-party/<package>/`);
}

const present = new Set([...server, ...page].map((notice) => notice.name));
const stale = (await suppliedPackages()).filter((name) => !present.has(name));
if (stale.length > 0) {
    throw new Error(
        `third-party/ holds licence texts for packages that are not part of the build: ${stale.join(', ')}`
    );
}

await mkdir(join(ROOT, 'dist'), { recursive: true });
await writeFile(
    NOTICES_FILE,
    [
        HEADER,
        part('Packages the server runs with', server),
        part('Packages built into the configuration page', page),
    ].join('\n')
);
console.log(`${NOTICES_FILE}: ${server.length} packages of the server, ${page.length} packages of the page`);
