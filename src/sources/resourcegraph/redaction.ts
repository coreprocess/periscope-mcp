import { PeriscopeError } from '../../core/errors.ts';

/**
 * The secrets of a Resource Graph source and how they are kept out of its results. Azure grants the right to read
 * per resource, not per field, so a value nobody is to read is taken out here, by value: a query can rename or
 * rearrange the field that holds a secret, but what it returns of it is the same text.
 *
 * This keeps a secret from being read as it is. A query that cuts the value into pieces or encodes it gets it past
 * the redaction.
 */

/** What stands in a result where a secret was. */
export const REDACTED = '[redacted]';

/** A shorter value is no secret: taking it out would blank ordinary text. */
export const MIN_SECRET_CHARS = 8;

/**
 * How many characters the secrets of a source have at most, all together. One pattern of all of them is built for
 * every query, on the thread that serves requests, and the engine refuses a text of 32,767 characters in it.
 */
export const MAX_SECRETS_CHARS = 32_000;

export interface Redactor {
    text(text: string): string;
    /** A value without the secrets: in its strings and the keys of its objects, at any depth. Nothing else changes. */
    value(value: unknown): unknown;
}

const asPattern = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** The secrets of a source, as its secrets query returns them page by page. */
export class Secrets {
    readonly #values = new Set<string>();
    #chars = 0;
    /** How many values were too short to be secrets. */
    ignored = 0;

    /** Takes every string in the rows of a secrets query for a secret: in any column and at any depth. */
    add(rows: unknown): void {
        if (typeof rows === 'string') {
            this.#addText(rows);
            return;
        }
        if (rows === null || typeof rows !== 'object') return;
        for (const nested of Object.values(rows)) this.add(nested);
    }

    #addText(text: string): void {
        if (text.length < MIN_SECRET_CHARS) {
            // an empty text is no value: a query has it wherever a field is not set
            if (text.length > 0) this.ignored++;
            return;
        }
        if (this.#values.has(text)) return;
        this.#values.add(text);
        this.#chars += text.length;
        if (this.#chars > MAX_SECRETS_CHARS) {
            throw new PeriscopeError('too_large', `The secrets have more than ${MAX_SECRETS_CHARS} characters`);
        }
    }

    /**
     * Replaces every occurrence of a secret, also inside a longer text and in another case. Where one secret is
     * part of another, the longer one goes as a whole.
     */
    redactor(): Redactor {
        if (this.#values.size === 0) return { text: (text) => text, value: (value) => value };
        // of the alternatives that match at one place the first is taken: the longest come first
        const longestFirst = [...this.#values].sort((a, b) => b.length - a.length);
        const pattern = new RegExp(longestFirst.map(asPattern).join('|'), 'giu');
        const text = (value: string): string => {
            try {
                return value.replace(pattern, REDACTED);
            } catch {
                // the engine reads a pattern when it is first used, and names it in what it throws: the secrets
                throw new PeriscopeError('source_error', 'The secrets could not be taken out of a result');
            }
        };
        const redact = (value: unknown): unknown => {
            if (typeof value === 'string') return text(value);
            if (Array.isArray(value)) return value.map(redact);
            if (value === null || typeof value !== 'object') return value;
            return Object.fromEntries(Object.entries(value).map(([key, nested]) => [text(key), redact(nested)]));
        };
        return { text, value: redact };
    }
}
