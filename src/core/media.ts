const TEXT_EXTENSIONS =
    /\.(txt|log|csv|tsv|json|ndjson|jsonl|md|xml|ya?ml|html?|sql|ini|cfg|conf|properties|ts|js|py|java|cs|sh)$/i;

/** Whether content is text, by its media type or, failing that, the extension of its name. */
export const isTextual = (contentType: string, name: string): boolean =>
    /^text\//.test(contentType) ||
    /(json|xml|yaml|csv|x-ndjson|javascript|sql)/.test(contentType) ||
    TEXT_EXTENSIONS.test(name);

const MEDIA_TYPES: Record<string, string> = {
    txt: 'text/plain',
    log: 'text/plain',
    csv: 'text/csv',
    tsv: 'text/tab-separated-values',
    json: 'application/json',
    xml: 'application/xml',
    html: 'text/html',
    htm: 'text/html',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    zip: 'application/zip',
    gz: 'application/gzip',
};

/** The extension (`.pdf`) that says what a file is, for one whose name has none; empty for an unknown type. */
export const extensionFor = (contentType: string): string => {
    const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
    const extension = Object.keys(MEDIA_TYPES).find((key) => MEDIA_TYPES[key] === mediaType);
    return extension ? `.${extension}` : '';
};

/** The media type of a file known only by its name, for sources that store none: by extension, else binary. */
export const mediaTypeOf = (name: string): string =>
    MEDIA_TYPES[/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? ''] ?? 'application/octet-stream';
