import { PeriscopeError } from '../core/errors.ts';

/**
 * The artifact services whose links Periscope follows (`PERISCOPE_ARTIFACT_HOSTS`). A link names the public address;
 * Periscope calls the internal one where it has one.
 */
export interface ArtifactHost {
    publicOrigin: string;
    origin: string;
}

/** Where a link leads. The token is a secret: it stays out of logs, errors and everything that is stored. */
export interface ArtifactLink {
    origin: string;
    token: string;
}

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/;
const MAX_LINK_CHARS = 2048;
/** Checked on the link as it was given, because parsing a URL tidies up what must not be there. */
const LINK = /^(https?:\/\/[^/?#@\\\s]+)\/l\/([A-Za-z0-9]+)\/?$/i;

const originOf = (value: string): URL => {
    const url = URL.canParse(value) ? new URL(value) : undefined;
    if (!url || !/^https?:$/.test(url.protocol) || `${url.origin}/` !== url.href) {
        throw new Error(`'${value}' is not an address of the form https://host or https://host:port`);
    }
    return url;
};

/** Parses `https://public.example.com` or `https://public.example.com=http://internal:8080`, separated by commas. */
export const parseArtifactHosts = (value: string): ArtifactHost[] => {
    const hosts: ArtifactHost[] = [];
    for (const entry of value.split(',').map((part) => part.trim())) {
        if (entry === '') continue;
        const [address = '', internal, ...rest] = entry.split('=').map((part) => part.trim());
        if (rest.length > 0) throw new Error(`'${entry}' has more than one '='`);
        const published = originOf(address);
        if (published.protocol !== 'https:' && !LOOPBACK.test(published.hostname)) {
            throw new Error(`'${address}' must use https; http is only for localhost`);
        }
        if (hosts.some((host) => host.publicOrigin === published.origin)) {
            throw new Error(`'${address}' is listed twice`);
        }
        hosts.push({
            publicOrigin: published.origin,
            origin: internal === undefined ? published.origin : originOf(internal).origin,
        });
    }
    return hosts;
};

/** Checks a link a caller gave. The errors name the hosts that are allowed, never the link. */
export const resolveArtifactLink = (link: string, hosts: ArtifactHost[]): ArtifactLink => {
    const [, address = '', token] = (link.length <= MAX_LINK_CHARS && LINK.exec(link.trim())) || [];
    if (!token || !URL.canParse(address)) {
        throw new PeriscopeError(
            'invalid_argument',
            'link is not the link of an artifact: expected https://<host>/l/<token>, exactly as Lighttable gave it'
        );
    }
    const { origin } = new URL(address);
    const host = hosts.find((candidate) => candidate.publicOrigin === origin);
    if (!host) {
        const allowed = hosts.map((candidate) => candidate.publicOrigin).join(', ');
        throw new PeriscopeError('invalid_argument', `link leads to a host that is not allowed; allowed: ${allowed}`);
    }
    return { origin: host.origin, token };
};
