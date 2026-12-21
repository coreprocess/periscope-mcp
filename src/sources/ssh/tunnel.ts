import type { Duplex } from 'node:stream';
import { PeriscopeError, summaryOf } from '../../core/errors.ts';
import { connectSsh, type SshEndpoint } from './connection.ts';

/** A connection to one target, forwarded by an SSH server. */
export interface SshTunnel {
    /** The bytes to and from the target. */
    stream: Duplex;
    /** Ends the forwarded connection and the SSH connection that carries it. */
    close: () => void;
}

/**
 * Opens one connection to `target` through an SSH server, over a guarded SSH connection of its own (concept §7.1):
 * that connection can forward to this one target, once, and do nothing else. It ends with the forwarded connection,
 * so a tunnel lives exactly as long as the connection it carries.
 */
export const openSshTunnel = async (
    source: string,
    endpoint: SshEndpoint,
    target: { host: string; port: number }
): Promise<SshTunnel> => {
    const client = await connectSsh(source, endpoint, { kind: 'forward', ...target });
    const close = (): void => {
        client.destroy();
    };
    const stream = await new Promise<Duplex>((resolve, reject) => {
        // the source address is what the SSH server reports to the target's side; it has no meaning here
        client.forwardOut('127.0.0.1', 0, target.host, target.port, (error, channel) => {
            if (error) reject(error);
            else resolve(channel);
        });
    }).catch((error: unknown) => {
        close();
        throw new PeriscopeError(
            'source_error',
            `The SSH server did not open a connection to ${target.host}:${target.port}: ${summaryOf(error)}`,
            undefined,
            { cause: error }
        );
    });
    stream.once('close', close);
    return { stream, close };
};
