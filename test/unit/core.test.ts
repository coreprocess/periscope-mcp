import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { SourceConfig } from '../../src/config/sources.ts';
import { parseIsoDuration } from '../../src/core/duration.ts';
import { isPeriscopeError, summaryOf, toPeriscopeError } from '../../src/core/errors.ts';
import { compileFilter, compileGlob, MAX_PATTERN_CHARS, type Matcher } from '../../src/core/glob.ts';
import { isResultId, newResultId } from '../../src/core/ids.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { Signer } from '../../src/core/signing.ts';
import { createTruncator, toJson } from '../../src/core/values.ts';
import { decodeFileReference, encodeFileReference } from '../../src/results/files.ts';
import type { SourceAdapter } from '../../src/sources/adapter.ts';
import { likePattern } from '../../src/sources/common.ts';
import { compileTreePattern } from '../../src/sources/filetree/pattern.ts';
import { SourceRegistry } from '../../src/sources/registry.ts';
import { filterMeans, globMeans } from '../helpers/glob-meaning.ts';

describe('durations', () => {
    it('parses ISO 8601 durations', () => {
        assert.equal(parseIsoDuration('PT24H'), 86_400_000);
        assert.equal(parseIsoDuration('P1DT30M'), 88_200_000);
        assert.equal(parseIsoDuration('PT0.5S'), 500);
        assert.throws(() => parseIsoDuration('P'));
        assert.throws(() => parseIsoDuration('1h'));
    });
});

describe('globs', () => {
    it('matches like the concept describes', () => {
        const pdfs = compileGlob('invoices/2026/**/*.pdf');
        assert.equal(pdfs.prefix, 'invoices/2026/');
        assert.equal(pdfs.matches('invoices/2026/a.pdf'), true);
        assert.equal(pdfs.matches('invoices/2026/01/02/a.pdf'), true);
        assert.equal(pdfs.matches('invoices/2026/a.txt'), false);
        assert.equal(compileGlob('logs/app-?.log').matches('logs/app-1.log'), true);
        assert.equal(compileGlob('logs/*.log').matches('logs/x/y.log'), false);
        assert.equal(compileGlob('exports/').matches('exports/a/b'), true);
        assert.equal(compileGlob('**/').matches('a/b/'), true);
        assert.equal(compileGlob('**/').matches('a/b'), false);
        assert.equal(compileGlob('a/**').matches('a/b/c'), true);
    });

    it('matches describe filters case-insensitively', () => {
        assert.equal(compileFilter('Order?')('orders'), true);
        assert.equal(compileFilter('*_log')('app.events_LOG'), true);
        assert.equal(compileFilter('*_log')('app.events'), false);
        assert.equal(compileFilter(undefined)('anything'), true);
    });

    it('matches hostile patterns in linear time', () => {
        const started = performance.now();
        assert.equal(compileFilter(`${'*a'.repeat(25)}b`)('a'.repeat(1000)), false);
        assert.equal(compileGlob(`${'**a'.repeat(25)}**b`).matches('a'.repeat(1000)), false);
        assert.ok(performance.now() - started < 1000);
    });

    it('means what its wildcards say, whichever of them say the same together', () => {
        // wildcards in a row, each row with what it says in one
        const same: [string, string][] = [
            ['a/***', 'a/**'],
            ['a/****/b', 'a/**/b'],
            ['a/**/**/b', 'a/**/b'],
            ['a/**/**/**/**/b', 'a/**/b'],
            ['a/**/**', 'a/**'],
            ['**/**/**', '**'],
            ['*****.txt', '**.txt'],
        ];
        const names = ['a/b', 'a/x/b', 'a/x/y/b', 'a/', 'a', 'a/b/c.txt', 'c.txt', 'x/c.txt', '', 'ab', 'a//b', '/'];
        for (const [long, short] of same) {
            for (const name of names) {
                const expected = globMeans(short, name);
                assert.equal(compileGlob(long).matches(name), expected, `${long} on ${name}`);
                assert.equal(compileGlob(short).matches(name), expected, `${short} on ${name}`);
            }
        }
        // what is not the same stays apart: a star within a segment beside whole segments, and a question mark
        assert.equal(compileGlob('a/**/*').matches('a/b'), true);
        assert.equal(compileGlob('a/**/*').matches('a/'), true);
        assert.equal(compileGlob('a/*/**/b').matches('a/b'), false);
        assert.equal(compileGlob('a/*/**/b').matches('a/x/b'), true);
        assert.equal(compileGlob('a/**/?').matches('a/'), false);
        assert.equal(compileFilter('a***b')('A-and-B'), true);
        assert.equal(compileFilter('*?*?*')('a'), false);
        assert.equal(compileFilter('*?*?*')('ab'), true);
        // a name too short for the pattern is none, in characters and not in the units of its length
        assert.equal(compileFilter('??')('😀'), false);
        assert.equal(compileFilter('?')('😀'), true);
        assert.equal(compileGlob('?*?').matches('😀'), false);
        // and the name counts as it is compared, in small letters: this one is a character longer then
        assert.equal(compileFilter('i??')('İx'), true);
    });

    it('matches as the meaning of a pattern says, for patterns and names made at random from a seed', () => {
        // mulberry32, so that a failure names a case that can be made again
        let state = 20261228;
        const random = (): number => {
            state = (state + 0x6d2b79f5) >>> 0;
            let mixed = Math.imul(state ^ (state >>> 15), state | 1);
            mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
            return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
        };
        const oneOf = <Item>(items: Item[]): Item => items[Math.floor(random() * items.length)] as Item;
        const made = (pieces: string[], most: number): string =>
            Array.from({ length: Math.floor(random() * most) }, () => oneOf(pieces)).join('');
        const run = (unit: string, most: number): string => unit.repeat(1 + Math.floor(random() * most));
        const pieces = ['*', '*', '**', '**/', '***', '*/', '/**', '?', 'a', 'b', '/', 'A', '😀', 'é', 'İ', '.'];
        // the shapes that are made simpler: stars in a row, whole segments in a row, and the two side by side
        const shapes = [
            (): string => run('*', 9),
            (): string => run('**/', 6),
            (): string => `**${run('*', 3)}`,
            (): string => `${run('*', 3)}**/`,
            (): string => `**/${run('*', 4)}`,
            (): string => run('?', 4),
            (): string => oneOf(['a', 'b', '/', 'a/', '/a']),
        ];
        const nameParts = ['a', 'b', '/', 'A', '😀', 'é', 'İ', 'ab', 'a/b', '//', '.'];
        let compared = 0;
        let matched = 0;
        for (let round = 0; round < 20_000; round++) {
            const pattern =
                random() < 0.5
                    ? made(pieces, 10)
                    : Array.from({ length: 1 + Math.floor(random() * 5) }, () => oneOf(shapes)()).join('');
            const glob = compileGlob(pattern).matches;
            const filter = compileFilter(pattern);
            for (const name of ['', made(nameParts, 8), made(nameParts, 8), made(nameParts, 8)]) {
                const expected = globMeans(pattern, name);
                assert.equal(glob(name), expected, `glob ${JSON.stringify(pattern)} on ${JSON.stringify(name)}`);
                assert.equal(
                    filter(name),
                    filterMeans(pattern, name),
                    `filter ${JSON.stringify(pattern)} on ${JSON.stringify(name)}`
                );
                compared += 2;
                if (expected) matched++;
            }
        }
        // the cases are worth something only if a good part of them match
        assert.equal(compared, 160_000);
        assert.ok(matched > 10_000, `${matched} of the globs matched`);
    });

    it('holds a pattern of any length against a name in the time its simplest form takes', () => {
        const names = Array.from({ length: 200 }, (_, index) => `workspace-production-${index}`.padEnd(40, 'a'));
        /** What one pass over the names takes, in milliseconds: of five passes the one least disturbed. */
        const timeOf = (matches: Matcher, expected: boolean): number => {
            let shortest = Number.POSITIVE_INFINITY;
            for (let sample = 0; sample < 5; sample++) {
                const started = performance.now();
                for (const name of names) assert.equal(matches(name), expected);
                shortest = Math.min(shortest, performance.now() - started);
            }
            return shortest;
        };
        // each pattern of the longest length with the short one that says the same
        const cases: [string, Matcher, Matcher][] = [
            ['stars of a filter', compileFilter('*'.repeat(4096)), compileFilter('*')],
            ['stars of a glob', compileGlob(`w${'*'.repeat(4095)}`).matches, compileGlob('w**').matches],
            ['whole segments', compileGlob(`${'**/'.repeat(1365)}*`).matches, compileGlob('**/*').matches],
            ['segments and stars', compileGlob(`${'**/**'.repeat(819)}`).matches, compileGlob('**').matches],
        ];
        for (const [what, long, short] of cases) {
            const took = timeOf(long, true);
            const simplest = timeOf(short, true);
            // before, the long one took a thousand times the short one: 130 ms for these names
            assert.ok(
                took < 20 * simplest + 5,
                `${what}: ${took.toFixed(2)} ms at the longest length, ${simplest.toFixed(2)} ms for the short one`
            );
        }
        // a pattern that asks for more characters than a name has is not held against it
        for (const pattern of ['?'.repeat(4096), '*a'.repeat(2048), '*?'.repeat(2048)]) {
            assert.ok(timeOf(compileFilter(pattern), false) < 5, `a filter of ${pattern.slice(0, 2)}`);
        }
        assert.ok(timeOf(compileGlob('**/?'.repeat(1024)).matches, false) < 5);
    });

    it('takes a glob and a filter of 4,096 characters and no longer one, wherever a pattern is made of it', () => {
        assert.equal(MAX_PATTERN_CHARS, 4096);
        const refused = (what: string, chars: number) => (error: unknown) =>
            isPeriscopeError(error) &&
            error.code === 'invalid_argument' &&
            error.message === `The ${what} is ${chars} characters long; a ${what} may have at most 4096 characters`;
        const longest = `logs/${'*'.repeat(4091)}`;
        assert.equal(compileGlob(longest).matches('logs/app.log'), true);
        assert.equal(compileTreePattern(longest).matches('logs/app.log'), true);
        assert.equal(compileFilter(`${'*'.repeat(4095)}g`)('logs/app.LOG'), true);
        assert.equal(likePattern('*'.repeat(4096)), '%'.repeat(4096));
        assert.throws(() => compileGlob(`${longest}*`), refused('glob', 4097));
        assert.throws(() => compileTreePattern(`${longest}*`), refused('glob', 4097));
        assert.throws(() => compileFilter(`${'*'.repeat(4096)}g`), refused('filter', 4097));
        assert.throws(() => likePattern('*'.repeat(4097)), refused('filter', 4097));
        // a prefix counts as well, which is a pattern without wildcards
        assert.throws(() => compileGlob('a'.repeat(4097)), refused('glob', 4097));
        // a megabyte of pattern cost a listing of 100 names seven to twenty seconds; it is refused unread
        const started = performance.now();
        assert.throws(() => compileGlob('*a'.repeat(500_000)), refused('glob', 1_000_000));
        assert.throws(() => compileTreePattern('*a'.repeat(500_000)), refused('glob', 1_000_000));
        assert.throws(() => compileFilter('*'.repeat(1_000_000)), refused('filter', 1_000_000));
        assert.throws(() => likePattern('*'.repeat(1_000_000)), refused('filter', 1_000_000));
        assert.ok(performance.now() - started < 500);
    });
});

describe('ids and signing', () => {
    it('creates unguessable result ids', () => {
        const id = newResultId();
        assert.equal(isResultId(id), true);
        assert.notEqual(id, newResultId());
    });

    it('binds file references to one result', () => {
        const signer = new Signer(randomBytes(32));
        const reference = { container: 'docs', name: 'a dir/ü file.pdf', etag: '"0x8D1"' };
        const path = encodeFileReference(signer, 'r_one', reference);
        assert.deepEqual(decodeFileReference(signer, 'r_one', path), reference);
        assert.equal(decodeFileReference(signer, 'r_two', path), undefined);
        assert.equal(decodeFileReference(signer, 'r_one', path.replace('docs', 'other')), undefined);
        const version = encodeFileReference(signer, 'r_one', {
            container: 'c',
            name: 'n',
            versionId: '2026-01-01T00:00:00.0000000Z',
        });
        assert.equal(decodeFileReference(signer, 'r_one', version)?.versionId, '2026-01-01T00:00:00.0000000Z');
        // a linked file's announced size is signed with the reference
        const sized = { container: 'aHR0cHM6Ly9leGFtcGxlLmNvbS9h', name: 'a.eml', size: 4312319 };
        const sizedPath = encodeFileReference(signer, 'r_one', sized);
        assert.deepEqual(decodeFileReference(signer, 'r_one', sizedPath), sized);
        assert.equal(decodeFileReference(signer, 'r_one', sizedPath.replace('z~4312319', 'z~1')), undefined);
    });
});

describe('values', () => {
    it('serializes bigint and binary', () => {
        assert.equal(
            toJson({ a: 1n, b: 2n ** 64n, c: new Uint8Array([1, 2]) }),
            '{"a":1,"b":"18446744073709551616","c":"AQI="}'
        );
    });

    it('truncates long values in windows and counts them', () => {
        const truncator = createTruncator({ maxValueChars: 5 });
        assert.match(String(truncator.render('abcdefgh')), /^abcde… \[string truncated, 8 chars\]$/);
        assert.equal(truncator.render(Array.from({ length: 64 }, () => 0.5)), '<vector dim=64>');
        assert.equal(truncator.render(new Uint8Array(3)), '<binary 3 bytes>');
        assert.equal(truncator.render('abc'), 'abc');
        assert.equal(truncator.truncated, 3);
    });
});

describe('errors for clients', () => {
    it('shows the first line of a foreign error and keeps the rest as cause', () => {
        const sdk = new Error('Resource Not Found\r\nActivityId: 1, Request URI: /apps/x/services/y, RequestStats: …');
        assert.equal(summaryOf(sdk), 'Resource Not Found');
        assert.equal(summaryOf(new Error('x'.repeat(400))).length, 300);
        const wrapped = toPeriscopeError(sdk, 'source_error');
        assert.equal(wrapped.message, 'Resource Not Found');
        assert.equal(wrapped.cause, sdk);
    });
});

describe('source registry', () => {
    /** A source whose first `failures` initializations fail with a multi-line error, and how often it was initialized. */
    const flakySource = (failures: number) => {
        const attempts = { count: 0 };
        const adapter: SourceAdapter = {
            config: { name: 'flaky', type: 'redis' } as SourceConfig,
            init: async () => {
                attempts.count++;
                if (attempts.count > failures) return;
                throw new Error('token request failed\nat credential chain, host internal.example.com');
            },
            info: () => ({ name: 'flaky', type: 'redis' }) as ReturnType<SourceAdapter['info']>,
            describe: async () => ({}),
            validate: async (query) => ({ query, params: null, options: {} }),
            execute: async () => {
                throw new Error('not used');
            },
            close: async () => undefined,
        };
        const registry = new SourceRegistry([adapter.config], nullLoggers().log, () => adapter);
        return { adapter, attempts, registry };
    };
    const unavailable = { code: 'source_error', message: "Source 'flaky' is unavailable: token request failed" };

    beforeEach(() => mock.timers.enable({ apis: ['Date'] }));
    afterEach(() => mock.timers.reset());

    it('fails with a short reason, and initializes a failed source again once its retry time has come', async () => {
        const { adapter, attempts, registry } = flakySource(1);
        await registry.initAll();
        await assert.rejects(registry.get('flaky'), unavailable);
        mock.timers.tick(59_999);
        await assert.rejects(registry.get('flaky'), unavailable);
        assert.equal(attempts.count, 1, 'no retry before the retry time');
        mock.timers.tick(1);
        assert.equal(await registry.get('flaky'), adapter);
        mock.timers.tick(60_000);
        assert.equal(await registry.get('flaky'), adapter);
        assert.equal(attempts.count, 2, 'a source that is ready is not initialized again');
    });

    it('shares one initialization among everyone who waits for a source', async () => {
        const { attempts, registry } = flakySource(2);
        const all = () => Promise.allSettled([registry.get('flaky'), registry.initAll(), registry.get('flaky')]);
        await all();
        assert.equal(attempts.count, 1);
        mock.timers.tick(60_000);
        await all();
        assert.equal(attempts.count, 2);
        mock.timers.tick(60_000);
        await all();
        assert.equal(attempts.count, 3);
    });

    it('does not know a source that is not configured', async () => {
        await assert.rejects(flakySource(0).registry.get('gone'), { code: 'not_found' });
    });
});
