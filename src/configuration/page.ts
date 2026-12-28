import { readFile } from 'node:fs/promises';
import { PeriscopeError } from '../core/errors.ts';

/**
 * The configuration page: one HTML document with everything it needs inside, built from `page/` at build time
 * (`pnpm build:page`). The server hands it out as the resource of an MCP App and reads it from disk once.
 */

// two levels up from here is the root of the package, from the sources (`src/`) as from the build (`dist/`)
const PAGE_FILE = new URL('../../page/dist/index.html', import.meta.url);

let page: Promise<string> | undefined;

export const configurationPage = (): Promise<string> => {
    page ??= readFile(PAGE_FILE, 'utf8').catch((error: unknown) => {
        page = undefined;
        throw new PeriscopeError(
            'internal',
            'The configuration page is missing from this build of Periscope',
            undefined,
            { cause: error }
        );
    });
    return page;
};
