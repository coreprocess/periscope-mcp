import type { LogAnalyticsSourceConfig } from '../../src/config/sources.ts';
import { errorMessage, isPeriscopeError } from '../../src/core/errors.ts';
import { nullLoggers } from '../../src/core/logger.ts';
import { LogAnalyticsAdapter } from '../../src/sources/loganalytics/adapter.ts';

/**
 * Run in a process of its own in which the KQL parser cannot be loaded (`unreadable-parser.ts`): says on its
 * standard output what a Log Analytics source makes of a query then, on each of its three paths.
 */

const config: LogAnalyticsSourceConfig = {
    index: 0,
    type: 'loganalytics',
    name: 'logs',
    description: undefined,
    roles: [],
    labels: [],
    maxQueryDurationMs: 60_000,
    maxResultBytes: 1024 ** 3,
    workspaceId: 'ws1',
    resourceId: undefined,
    discovery: undefined,
    defaultTimespan: 'PT1H',
    allowCrossResource: true,
    endpoint: 'https://logs.example.com',
};

const outcomeOf = async (adapter: LogAnalyticsAdapter, covered: boolean): Promise<unknown> => {
    await adapter.init(nullLoggers().log);
    const target = covered ? { uncovered: async () => undefined } : undefined;
    try {
        const { query, named } = await adapter.validate('AppTraces | take 1', undefined, {}, target);
        return { query, named };
    } catch (error) {
        return { code: isPeriscopeError(error) ? error.code : 'none', message: errorMessage(error) };
    }
};

const open = new LogAnalyticsAdapter(config);
const confined = new LogAnalyticsAdapter({ ...config, allowCrossResource: false });
console.log(
    JSON.stringify({
        unlimited: await outcomeOf(open, false),
        throughAGroup: await outcomeOf(open, true),
        confined: await outcomeOf(confined, false),
    })
);
