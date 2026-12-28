import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { QueryRejectedError } from '../../src/core/errors.ts';
import { crossResourceCalls } from '../../src/sources/loganalytics/guard.ts';
import { PARSER_LAYER_LISTS } from '../../src/sources/loganalytics/guard-parser.ts';
import { writtenCrossResourceCalls } from '../../src/sources/loganalytics/guard-text.ts';
import { compareWithKusto } from '../helpers/kql-differential.ts';
import { mutatedQueries } from '../helpers/kql-mutations.ts';
import { kustoReads, libraryNames } from '../helpers/kusto-oracle.ts';
import { reviewed } from '../helpers/kusto-reviewed.ts';
import { parserLayerReads } from '../helpers/parser-layer.ts';

/**
 * The short run of the differential test of the Log Analytics guard, with a fixed seed so that it tests the same
 * queries every time. `test/fuzz/loganalytics-guard.ts` is the long run with seeds of its own.
 */

const SEED = 20261228;
const QUERIES = 2500;

describe('log analytics guard against Kusto’s parser', () => {
    it('reads the calls of a query the way the oracle is expected to', () => {
        const calling = kustoReads('T | union workspace("a").T, [\'app\']("b").requests');
        assert.deepEqual([calling.valid, calling.calls], [true, ['workspace', 'app']]);
        const quiet = kustoReads('T | where Message == "workspace(\'a\')" | extend app = 1');
        assert.deepEqual([quiet.valid, quiet.calls, quiet.plugins, quiet.uncalled], [true, [], [], false]);
        const out = kustoReads('externaldata(a:string)["https://example.com/x"] | evaluate http_request("x")');
        assert.ok(out.valid && out.types.has('ExternalDataExpression'));
        assert.deepEqual(out.plugins, ['http_request']);
        assert.equal(kustoReads('let w = (workspace); T').uncalled, true);
        assert.equal(kustoReads('workspace["a"].T').uncalled, true);
        assert.equal(kustoReads('(workspace).["a"].T').uncalled, true);
        assert.equal(kustoReads('let w = iff(true, workspace, app); T').uncalled, true);
        assert.equal(kustoReads('T | extend a = InitiatedBy.app["b"] | where isnotempty(resource)').uncalled, false);
        assert.equal(kustoReads('T | extend a = app["b"]').uncalled, true);
        assert.deepEqual(kustoReads('Workspace("a").T').calls, []);
        assert.equal(kustoReads('table("T") | union table(\'U\', "all")').unnamed, false);
        assert.equal(kustoReads('table(strcat("a", "b"))').unnamed, true);
        assert.equal(kustoReads('table("workspace(\'a\').T")').unnamed, true);
        assert.equal(kustoReads('T | union workspace("a"').valid, false);
    });

    it('rejects or reports whatever Kusto reads in mutated queries, and so does the text alone', async () => {
        const outcome = await compareWithKusto(mutatedQueries(SEED), QUERIES);
        assert.equal(outcome.queries, QUERIES);
        assert.deepEqual(outcome.bypasses, []);
        assert.deepEqual(outcome.unseenByText, []);
        // the run means something only if it holds queries of both kinds: with calls that pass, and with ways out that do not
        assert.ok(outcome.reported > QUERIES / 40, `only ${outcome.reported} queries passed with their calls`);
        assert.ok(outcome.reaching - outcome.reported > QUERIES / 100, 'hardly any query with a way out was rejected');
    });
});

describe('log analytics guard against what the pinned parser knows', () => {
    const REVIEWED = reviewed();
    const library = libraryNames();
    const sorted = (names: Iterable<string>): string[] => [...names].sort();
    const rejectedBy = async (kql: string): Promise<boolean> =>
        crossResourceCalls(kql).then(
            () => false,
            (error: unknown) => error instanceof QueryRejectedError
        );

    it('was reviewed for every function, aggregate, plugin and kind of syntax of this version', () => {
        const { dependencies } = z
            .object({ dependencies: z.record(z.string(), z.string()) })
            .parse(JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')));
        assert.equal(dependencies['@kusto/language-service-next'], REVIEWED.library);
        assert.deepEqual(sorted(Object.values(REVIEWED.functions).flat()), sorted(library.functions));
        assert.deepEqual(sorted(REVIEWED.aggregates), sorted(library.aggregates));
        assert.deepEqual(sorted([...REVIEWED.plugins.allowed, ...REVIEWED.plugins.rejected]), sorted(library.plugins));
        assert.deepEqual(sorted([...REVIEWED.kinds.rejected, ...REVIEWED.kinds.reviewed]), sorted(library.kinds));
    });

    it('holds the lists of the guard', () => {
        assert.deepEqual(
            sorted(PARSER_LAYER_LISTS.allowedPlugins),
            sorted([...REVIEWED.plugins.allowed, ...REVIEWED.plugins.allowedBeyondLibrary])
        );
        assert.deepEqual(sorted(PARSER_LAYER_LISTS.rejectedKinds), sorted(REVIEWED.kinds.rejected));
        assert.deepEqual(
            sorted(PARSER_LAYER_LISTS.rejectedFunctions),
            sorted([
                ...REVIEWED.functions.rejected.filter((name) => !name.startsWith('__')),
                ...REVIEWED.callsBeyondLibrary.rejected,
            ])
        );
        assert.deepEqual(sorted(PARSER_LAYER_LISTS.rejectedPlugins), sorted(REVIEWED.plugins.rejected));
        assert.deepEqual(sorted(PARSER_LAYER_LISTS.functionsOfAName), sorted(REVIEWED.functions.ownDatabase));
        for (const name of REVIEWED.functions.judged)
            assert.ok(PARSER_LAYER_LISTS.crossResourceFunctions.includes(name));
    });

    it('rejects every rejected function and plugin, and accepts every allowed plugin', async () => {
        for (const name of REVIEWED.functions.rejected) {
            assert.ok(await rejectedBy(`${name}("x")`), name);
            assert.ok(await rejectedBy(`T | extend y = ${name}(a)`), name);
        }
        for (const name of REVIEWED.plugins.rejected) assert.ok(await rejectedBy(`T | evaluate ${name}(a)`), name);
        // a rejected plugin is rejected as the name of any call, by each layer for itself
        for (const name of [...REVIEWED.plugins.rejected, ...REVIEWED.callsBeyondLibrary.rejected]) {
            for (const kql of [`${name}("x")`, `T | invoke ${name} (a)`, `print ['${name}']("x")`]) {
                assert.ok(await rejectedBy(kql), kql);
                assert.throws(() => writtenCrossResourceCalls(kql), QueryRejectedError, kql);
                assert.ok('rejected' in (await parserLayerReads(kql)), kql);
            }
        }
        for (const name of [...REVIEWED.plugins.allowed, ...REVIEWED.plugins.allowedBeyondLibrary]) {
            assert.deepEqual(await crossResourceCalls(`T | evaluate ${name}(a)`), [], name);
        }
    });

    it('accepts the functions that compute, tell about the query or read a table of the workspace', async () => {
        const { computes, information, builtInData, ownDatabase } = REVIEWED.functions;
        for (const name of [...computes, ...information, ...builtInData, ...REVIEWED.aggregates]) {
            assert.deepEqual(await crossResourceCalls(`T | extend y = ${name}(a)`), [], name);
        }
        // a table or a view of the workspace is read by its plain name only
        for (const name of ownDatabase) {
            assert.deepEqual(await crossResourceCalls(`${name}("T") | take 1`), [], name);
            assert.ok(await rejectedBy(`T | extend y = ${name}(a)`), name);
        }
    });
});
