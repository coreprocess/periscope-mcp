import { compareWithKusto } from '../helpers/kql-differential.ts';
import { mutatedQueries } from '../helpers/kql-mutations.ts';

/**
 * The long run of the differential test of the Log Analytics guard (`test/unit/loganalytics-fuzz.test.ts` is the
 * short one): `node test/fuzz/loganalytics-guard.ts [queries] [seed]`. Ends with status 1 if the guard passed a
 * query in which Kusto's parser reads a call or another way out of the workspace that the guard did not report.
 * The oracle is the same parser the guard uses: the run proves the guard against the parser, not the parser against
 * Log Analytics.
 */

const count = Number(process.argv[2] ?? 1_000_000);
const seed = Number(process.argv[3] ?? Date.now() % 2 ** 32);
const started = Date.now();
const outcome = await compareWithKusto(mutatedQueries(seed), count);
const { queries, reaching, reported, bypasses, unseenByText, parserFaults } = outcome;
console.log(
    `seed ${seed}: ${queries} queries in ${Math.round((Date.now() - started) / 1000)} s; Kusto reads a call or another way out in ${reaching}, ` +
        `the guard passed ${reported} of them with exactly these calls and rejected the rest; bypasses ${bypasses.length}, unseen by the text layer ${unseenByText.length}; ` +
        `the parser itself failed on ${parserFaults.length}, which the guard has to reject`
);
for (const query of [...bypasses, ...unseenByText].slice(0, 40)) console.log(JSON.stringify(query));
for (const query of parserFaults.slice(0, 5)) console.log(`parser fault: ${JSON.stringify(query)}`);
process.exit(bypasses.length + unseenByText.length > 0 ? 1 : 0);
