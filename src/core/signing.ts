import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';

/**
 * Signs the references to original files that the rows of a result carry, so that a caller can only name files a
 * query has listed. The key is derived from the signing key for this one purpose.
 */
export class Signer {
    readonly #fileKey: Buffer;

    constructor(secret: Buffer) {
        this.#fileKey = Buffer.from(hkdfSync('sha256', secret, 'periscope', 'file-reference', 32));
    }

    /** Short MAC binding a file reference to one result. */
    fileMac(resultId: string, reference: string): string {
        return createHmac('sha256', this.#fileKey).update(`${resultId}\n${reference}`).digest('base64url').slice(0, 22);
    }

    verifyFileMac(resultId: string, reference: string, mac: string): boolean {
        const given = Buffer.from(mac);
        const expected = Buffer.from(this.fileMac(resultId, reference));
        return given.length === expected.length && timingSafeEqual(given, expected);
    }
}
