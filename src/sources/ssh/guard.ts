import { createHash } from 'node:crypto';
import { WireGuardError } from '../../core/errors.ts';
import { isAllowedSftpPacket } from '../sftp/protocol.ts';

/**
 * The wire guard of every SSH connection Periscope opens (concept §7.1). The SSH library builds each message it
 * sends in a method of its protocol object; the guard replaces every such method that the connection's one purpose
 * does not need with one that throws. So no shell, no command, no pseudo-terminal, no agent or X11 forwarding and no
 * port forwarding leaves the process, whatever code asks for it. A method the guard does not know is blocked. On an
 * `sftp` connection the guard also reads what is sent on the channel: each message must be one whole SFTP request
 * that reads.
 */

/** What a connection is for: the `sftp` subsystem, or one forwarded connection to one target. */
export type SshUse = { kind: 'sftp' } | { kind: 'forward'; host: string; port: number };

/**
 * Messages every connection needs: the transport, the sign-in, closing, flow control, the data of open channels, and
 * the answers that refuse what a server asks for. `openssh_hostKeysProve` asks an OpenSSH server to prove the other
 * host keys it announced; the library sends it by itself, and it changes nothing at the server.
 */
const TRANSPORT = new Set([
    'parse',
    'cleanup',
    '_destruct',
    'disconnect',
    'ping',
    'rekey',
    'service',
    'authNone',
    'authPassword',
    'authPK',
    'authKeyboard',
    'authInfoRes',
    'requestSuccess',
    'requestFailure',
    'channelFailure',
    'channelOpenFail',
    'channelData',
    'channelEOF',
    'channelClose',
    'channelWindowAdjust',
    'openssh_hostKeysProve',
]);

type Method = (...args: unknown[]) => unknown;

/** The methods of the object's class and its ancestors; its own fields are the library's callbacks, not messages. */
const methodNames = (target: object): string[] => {
    const names = new Set<string>();
    for (
        let level: object | null = Object.getPrototypeOf(target);
        level && level !== Object.prototype;
        level = Object.getPrototypeOf(level)
    ) {
        for (const name of Object.getOwnPropertyNames(level)) names.add(name);
    }
    names.delete('constructor');
    return [...names];
};

/** Puts the guard on a protocol object. `source` names the source in the error. */
export const guardSshProtocol = (source: string, protocol: object, use: SshUse): void => {
    let forwards = 0;
    /**
     * The checks of the messages that open what the connection is for, and of its channel data; a message that is
     * neither here nor part of the transport is blocked. The library sends a request that is written to the channel
     * in one piece as one message, unless the server's window is used up: then the piece is blocked, not passed on.
     */
    const purpose: Record<string, (args: unknown[]) => boolean> =
        use.kind === 'sftp'
            ? {
                  session: () => true,
                  subsystem: ([, name]) => name === 'sftp',
                  channelData: ([, data]) => Buffer.isBuffer(data) && isAllowedSftpPacket(data),
              }
            : {
                  directTcpip: ([, , , target]) => {
                      const { dstIP, dstPort } = (target ?? {}) as { dstIP?: unknown; dstPort?: unknown };
                      return dstIP === use.host && dstPort === use.port && ++forwards === 1;
                  },
              };
    for (const name of methodNames(protocol)) {
        const original: unknown = Reflect.get(protocol, name);
        const allows = Object.hasOwn(purpose, name) ? purpose[name] : undefined;
        if (typeof original !== 'function' || (TRANSPORT.has(name) && !allows)) continue;
        const guarded: Method = (...args) => {
            if (!allows?.(args)) throw new WireGuardError(source, `SSH ${name}`);
            return Reflect.apply(original, protocol, args);
        };
        Object.defineProperty(protocol, name, { value: guarded, writable: false, configurable: false });
    }
};

/** The fingerprint of a host key as OpenSSH prints it: `SHA256:` and the unpadded base64 hash of the key. */
export const hostKeyFingerprint = (key: Buffer): string =>
    `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;

export const isHostKeyFingerprint = (text: string): boolean => /^SHA256:[A-Za-z0-9+/]{43}$/.test(text);
