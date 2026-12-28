import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

/**
 * Loaded before everything else in a process of its own (`node --import`), and with it in every worker thread of
 * that process: the files of the KQL parser cannot be read there, as on a server whose image lacks them. So the
 * worker thread of the parser ends before it is ready (`unchecked-queries.ts`).
 */

const read = fs.readFileSync;

Object.defineProperty(fs, 'readFileSync', {
    value: (...args: unknown[]): unknown => {
        if (String(args[0]).includes('language-service-next')) {
            throw new Error('the files of the KQL parser are not there');
        }
        return Reflect.apply(read, fs, args);
    },
});
syncBuiltinESMExports();
