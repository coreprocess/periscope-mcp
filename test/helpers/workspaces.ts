import type { FakeWorkspace } from './azure.ts';

/** Made-up workspaces for the tests of discovering sources. */

const SUBSCRIPTION = '00000000-0000-0000-0000-000000000000';

const workspace = (name: string, number: number, resourceGroup = 'rg-logs'): FakeWorkspace => ({
    subscriptionId: SUBSCRIPTION,
    resourceGroup,
    name,
    workspaceId: `00000000-0000-0000-0000-${String(number).padStart(12, '0')}`,
});

export const ALPHA = workspace('alpha', 1);
export const BETA = workspace('beta', 2);
export const GAMMA = workspace('gamma', 3);
/** The workspace of a source that is one workspace (`WORKSPACE_ID`); Resource Graph does not list it in the tests. */
export const FIXED_WORKSPACE_ID = '00000000-0000-0000-0000-000000000009';

export const anotherWorkspace = workspace;

/** That many workspaces, named so that their ids are in the order of their numbers: `w0000`, `w0001` and so on. */
export const manyWorkspaces = (count: number): FakeWorkspace[] =>
    Array.from({ length: count }, (_, index) => workspace(`w${String(index).padStart(4, '0')}`, 100_000 + index));
