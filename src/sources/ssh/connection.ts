import { Client } from 'ssh2';
import { PeriscopeError, summaryOf } from '../../core/errors.ts';
import { guardSshProtocol, hostKeyFingerprint, type SshUse } from './guard.ts';

/** How to reach and trust an SSH server, and how to sign in. */
export interface SshEndpoint {
    host: string;
    port: number;
    user: string;
    password: string | undefined;
    privateKey: string | undefined;
    passphrase: string | undefined;
    /** Fingerprints (`SHA256:…`) of the host keys the server may present. */
    hostKeys: string[];
    /** Accept whatever key the server presents: for tests only. */
    trustAnyHostKey: boolean;
    legacyAlgorithms: boolean;
}

/**
 * The algorithms offered to a server, in order of preference: those a current OpenSSH client offers, as far as the
 * library has them. `LEGACY_ALGORITHMS` adds the second list of each kind, for servers that have nothing newer.
 */
export const SSH_ALGORITHMS = {
    kex: [
        'curve25519-sha256',
        'curve25519-sha256@libssh.org',
        'ecdh-sha2-nistp256',
        'ecdh-sha2-nistp384',
        'ecdh-sha2-nistp521',
        'diffie-hellman-group-exchange-sha256',
        'diffie-hellman-group16-sha512',
        'diffie-hellman-group18-sha512',
        'diffie-hellman-group14-sha256',
    ],
    serverHostKey: [
        'ssh-ed25519',
        'ecdsa-sha2-nistp256',
        'ecdsa-sha2-nistp384',
        'ecdsa-sha2-nistp521',
        'rsa-sha2-512',
        'rsa-sha2-256',
    ],
    cipher: [
        'aes128-gcm@openssh.com',
        'aes256-gcm@openssh.com',
        'chacha20-poly1305@openssh.com',
        'aes128-ctr',
        'aes192-ctr',
        'aes256-ctr',
    ],
    hmac: [
        'hmac-sha2-256-etm@openssh.com',
        'hmac-sha2-512-etm@openssh.com',
        'hmac-sha1-etm@openssh.com',
        'hmac-sha2-256',
        'hmac-sha2-512',
        'hmac-sha1',
    ],
} as const;

export const SSH_LEGACY_ALGORITHMS = {
    kex: ['diffie-hellman-group-exchange-sha1', 'diffie-hellman-group14-sha1', 'diffie-hellman-group1-sha1'],
    serverHostKey: ['ssh-rsa', 'ssh-dss'],
    cipher: ['aes256-cbc', 'aes192-cbc', 'aes128-cbc', '3des-cbc'],
    hmac: ['hmac-md5'],
} as const;

const READY_TIMEOUT_MS = 20_000;
const KEEPALIVE_INTERVAL_MS = 15_000;

/** The library's protocol object, which the guard is put on. Without one nothing may be sent (fail closed). */
const protocolOf = (client: Client): object => {
    const protocol: unknown = Reflect.get(client, '_protocol');
    if (typeof protocol !== 'object' || protocol === null) {
        throw new PeriscopeError('internal', 'The SSH client has no protocol object to guard');
    }
    return protocol;
};

/**
 * Opens a guarded SSH connection. The server's host key must be one of the configured fingerprints, the algorithms
 * are the lists above, and the wire guard lets nothing through but what `use` needs: SFTP reads, or one forwarded
 * connection to one target. `signal` ends the attempt to connect; a connection that stands belongs to its caller,
 * who may hand it to one user after another.
 */
export const connectSsh = (source: string, endpoint: SshEndpoint, use: SshUse, signal?: AbortSignal): Promise<Client> =>
    new Promise((resolve, reject) => {
        const client = new Client();
        let presented: string | undefined;
        let trusted = false;
        const fail = (error: unknown): void => {
            client.destroy();
            if (signal?.aborted) {
                reject(signal.reason);
            } else if (presented && !trusted) {
                reject(
                    new PeriscopeError(
                        'source_error',
                        `The SSH server presented the host key ${presented}, which is not one of HOST_KEY`
                    )
                );
            } else {
                reject(
                    new PeriscopeError('source_error', `SSH connection failed: ${summaryOf(error)}`, undefined, {
                        cause: error,
                    })
                );
            }
        };
        const onAbort = (): void => fail(signal?.reason);
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        client.once('ready', () => {
            signal?.removeEventListener('abort', onAbort);
            resolve(client);
        });
        // a connection that fails later is noticed by whoever uses it, through its channel closing
        client.on('error', fail);
        client.once('close', () => signal?.removeEventListener('abort', onAbort));
        client.on('keyboard-interactive', (_name, _instructions, _language, prompts, finish) => {
            finish(prompts.map(() => endpoint.password ?? ''));
        });
        const legacy = endpoint.legacyAlgorithms;
        try {
            client.connect({
                host: endpoint.host,
                port: endpoint.port,
                username: endpoint.user,
                ...(endpoint.password === undefined ? {} : { password: endpoint.password, tryKeyboard: true }),
                ...(endpoint.privateKey === undefined ? {} : { privateKey: endpoint.privateKey }),
                ...(endpoint.passphrase === undefined ? {} : { passphrase: endpoint.passphrase }),
                hostVerifier: (key: Buffer): boolean => {
                    presented = hostKeyFingerprint(key);
                    trusted = endpoint.trustAnyHostKey || endpoint.hostKeys.includes(presented);
                    return trusted;
                },
                algorithms: {
                    kex: [...SSH_ALGORITHMS.kex, ...(legacy ? SSH_LEGACY_ALGORITHMS.kex : [])],
                    serverHostKey: [
                        ...SSH_ALGORITHMS.serverHostKey,
                        ...(legacy ? SSH_LEGACY_ALGORITHMS.serverHostKey : []),
                    ],
                    cipher: [...SSH_ALGORITHMS.cipher, ...(legacy ? SSH_LEGACY_ALGORITHMS.cipher : [])],
                    hmac: [...SSH_ALGORITHMS.hmac, ...(legacy ? SSH_LEGACY_ALGORITHMS.hmac : [])],
                    compress: ['none'],
                },
                readyTimeout: READY_TIMEOUT_MS,
                keepaliveInterval: KEEPALIVE_INTERVAL_MS,
                keepaliveCountMax: 3,
            });
            guardSshProtocol(source, protocolOf(client), use);
            // requests are small and wait for their answer: held back for a fuller packet, each costs 40 ms
            client.setNoDelay(true);
        } catch (error) {
            fail(error);
        }
    });
