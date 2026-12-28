// Has to be the first import of the page, before anything that defines zod schemas (the SDK does while its modules
// load). zod probes with `Function("")` whether it may compile its parsers. A host shows the page under a policy
// without 'unsafe-eval': the probe fails harmlessly there, but the browser reports a violation with every load.
import { config } from 'zod';

config({ jitless: true });
