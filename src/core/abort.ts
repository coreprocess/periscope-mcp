/**
 * Settles like `pending`, or rejects with the abort reason as soon as the signal fires. The listener goes with
 * each call: racing against one promise that lives as long as an export would keep every value it ever won
 * against, which is every batch.
 */
export const unlessAborted = <T>(pending: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
        if (signal.aborted) {
            // what the source answers later has no taker
            pending.catch(() => undefined);
            reject(signal.reason);
            return;
        }
        const onAbort = (): void => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
