import { PeriscopeError } from '../../core/errors.ts';
import type { TreeSession } from './session.ts';

/** How long an unused connection is kept for the next query or file read. */
const IDLE_MS = 30_000;

export interface Lease {
    session: TreeSession;
    /** Gives the connection back. One that was aborted or has failed is closed instead of reused. */
    release(): void;
}

/**
 * The connections of one file tree source. Every query and every file read has a connection to itself, so ending
 * it means closing its connection, whatever the server is doing. A connection that was given back whole waits a
 * while for the next user: reading a result's files one after the other does not sign in again each time.
 */
export class SessionPool {
    readonly #connect: (signal: AbortSignal) => Promise<TreeSession>;
    readonly #max: number;
    readonly #idle: { session: TreeSession; timer: NodeJS.Timeout }[] = [];
    readonly #waiting: (() => void)[] = [];
    #leased = 0;
    #closed = false;

    constructor(connect: (signal: AbortSignal) => Promise<TreeSession>, max: number) {
        this.#connect = connect;
        this.#max = max;
    }

    /** A free place among the `max` connections: at once, or when one is given back. */
    async #place(signal: AbortSignal): Promise<void> {
        while (this.#leased >= this.#max) {
            await new Promise<void>((resolve, reject) => {
                const onAbort = (): void => {
                    this.#waiting.splice(this.#waiting.indexOf(wake), 1);
                    reject(signal.reason);
                };
                const wake = (): void => {
                    signal.removeEventListener('abort', onAbort);
                    resolve();
                };
                signal.addEventListener('abort', onAbort, { once: true });
                this.#waiting.push(wake);
            });
        }
        this.#leased++;
    }

    #free(): void {
        this.#leased--;
        this.#waiting.shift()?.();
    }

    /** The connection that was given back last and still stands, out of the ones kept. */
    #takeIdle(): TreeSession | undefined {
        for (let kept = this.#idle.pop(); kept; kept = this.#idle.pop()) {
            clearTimeout(kept.timer);
            if (kept.session.alive) return kept.session;
        }
        return undefined;
    }

    /** A connection for one user, until `release`. It is closed the moment `signal` fires. */
    async acquire(signal: AbortSignal): Promise<Lease> {
        if (this.#closed) throw new PeriscopeError('internal', 'The source is closed');
        signal.throwIfAborted();
        await this.#place(signal);
        let session: TreeSession;
        try {
            session = this.#takeIdle() ?? (await this.#connect(signal));
        } catch (error) {
            this.#free();
            throw error;
        }
        const leased = session;
        if (signal.aborted) {
            leased.destroy();
            this.#free();
            throw signal.reason;
        }
        const onAbort = (): void => leased.destroy();
        signal.addEventListener('abort', onAbort, { once: true });
        let released = false;
        return {
            session: leased,
            release: () => {
                if (released) return;
                released = true;
                signal.removeEventListener('abort', onAbort);
                if (signal.aborted || this.#closed || !leased.alive) {
                    leased.destroy();
                } else {
                    const timer = setTimeout(() => {
                        const at = this.#idle.findIndex((kept) => kept.session === leased);
                        if (at !== -1) this.#idle.splice(at, 1);
                        leased.destroy();
                    }, IDLE_MS).unref();
                    this.#idle.push({ session: leased, timer });
                }
                this.#free();
            },
        };
    }

    close(): void {
        this.#closed = true;
        for (const kept of this.#idle.splice(0)) {
            clearTimeout(kept.timer);
            kept.session.destroy();
        }
    }
}
