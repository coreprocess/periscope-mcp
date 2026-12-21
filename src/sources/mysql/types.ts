import { PeriscopeError } from '../../core/errors.ts';
import {
    dateColumn,
    decimalColumn,
    MAX_DECIMAL_PRECISION,
    type ParquetColumn,
    type ScalarKind,
    scalarColumn,
    timestampColumn,
} from '../../results/parquet/columns.ts';
import { toUnscaled } from '../../results/parquet/decimal.ts';

/**
 * MySQL and MariaDB column mapping. The adapter asks the driver for the bytes of every value as the server sent
 * them (text protocol, no type cast), so nothing passes through a JavaScript number or Date on the way:
 * decimals and 64-bit integers stay exact, and a date the calendar does not have fails the query instead of
 * turning into something else.
 */

/** What the adapter needs of a column definition packet. */
export interface MysqlField {
    name: string;
    columnType: number;
    flags: number;
    characterSet: number;
    columnLength: number;
    decimals: number;
}

export interface MappedColumn {
    column: ParquetColumn;
    convert: (value: Buffer | null) => unknown;
}

/** Column type codes of the protocol. */
const TYPE = {
    DECIMAL: 0x00,
    TINY: 0x01,
    SHORT: 0x02,
    LONG: 0x03,
    FLOAT: 0x04,
    DOUBLE: 0x05,
    NULL: 0x06,
    TIMESTAMP: 0x07,
    LONGLONG: 0x08,
    INT24: 0x09,
    DATE: 0x0a,
    TIME: 0x0b,
    DATETIME: 0x0c,
    YEAR: 0x0d,
    NEWDATE: 0x0e,
    VARCHAR: 0x0f,
    BIT: 0x10,
    JSON: 0xf5,
    NEWDECIMAL: 0xf6,
    ENUM: 0xf7,
    SET: 0xf8,
    TINY_BLOB: 0xf9,
    MEDIUM_BLOB: 0xfa,
    LONG_BLOB: 0xfb,
    BLOB: 0xfc,
    VAR_STRING: 0xfd,
    STRING: 0xfe,
};

const UNSIGNED_FLAG = 32;
const ENUM_FLAG = 256;
const SET_FLAG = 2048;
const BINARY_CHARSET = 63;
const MICROS_PER_DAY = 86_400_000_000n;

const TEMPORAL = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?)?$/;

/** Days since the epoch for a date of the proleptic Gregorian calendar, or undefined if there is no such day. */
const daysOf = (year: number, month: number, day: number): number | undefined => {
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        return undefined;
    }
    return Math.round(date.getTime() / 86_400_000);
};

/**
 * Parses `YYYY-MM-DD[ hh:mm:ss[.ffffff]]`. MySQL stores dates no calendar has (`0000-00-00`, `2024-00-15`,
 * `2024-02-31` under ALLOW_INVALID_DATES); a date column cannot hold them, and NULL would be a different value.
 */
const temporal = (name: string, sourceType: string, text: string): { days: number; micros: bigint } => {
    const match = TEMPORAL.exec(text);
    const days = match ? daysOf(Number(match[1]), Number(match[2]), Number(match[3])) : undefined;
    if (!match || days === undefined) {
        throw new PeriscopeError(
            'source_error',
            `Column '${name}' (${sourceType}) holds '${text}', which is not a date of the calendar. Select it as text: CAST(${name} AS CHAR)`
        );
    }
    const seconds = Number(match[4] ?? 0) * 3600 + Number(match[5] ?? 0) * 60 + Number(match[6] ?? 0);
    const fraction = BigInt((match[7] ?? '').padEnd(6, '0'));
    return { days, micros: BigInt(days) * MICROS_PER_DAY + BigInt(seconds) * 1_000_000n + fraction };
};

const text = (value: Buffer): string => value.toString('latin1');

const scalar = (
    name: string,
    kind: ScalarKind,
    sourceType: string,
    convert: (value: Buffer) => unknown,
    note?: string
): MappedColumn => ({
    column: scalarColumn(name, kind, { sourceType, note }),
    convert: (value) => (value === null ? null : convert(value)),
});

const decimal = (name: string, precision: number, scale: number, sourceType: string): MappedColumn => ({
    column: decimalColumn(name, precision, scale, { sourceType }),
    convert: (value) => {
        if (value === null) return null;
        const unscaled = toUnscaled(text(value), precision, scale);
        if (unscaled === undefined) {
            throw new PeriscopeError('source_error', `Value '${text(value)}' in '${name}' does not fit ${sourceType}`);
        }
        return unscaled;
    },
});

export const mapMysqlField = (field: MysqlField, index: number): MappedColumn => {
    const name = field.name || `column${index + 1}`;
    const unsigned = (field.flags & UNSIGNED_FLAG) !== 0;
    const sign = unsigned ? ' unsigned' : '';
    const binary = field.characterSet === BINARY_CHARSET;
    const number = (sourceType: string): MappedColumn =>
        scalar(name, 'int32', sourceType, (value) => Number(text(value)));
    const bytes = (sourceType: string, note?: string): MappedColumn =>
        scalar(name, 'binary', sourceType, (value) => new Uint8Array(value), note);
    const string = (sourceType: string): MappedColumn =>
        scalar(name, 'string', sourceType, (value) => value.toString('utf8'));
    switch (field.columnType) {
        case TYPE.TINY:
            return number(`tinyint${sign}`);
        case TYPE.SHORT:
            return number(`smallint${sign}`);
        case TYPE.INT24:
            return number(`mediumint${sign}`);
        case TYPE.YEAR:
            return number('year');
        case TYPE.LONG:
            return unsigned ? scalar(name, 'int64', 'int unsigned', (value) => BigInt(text(value))) : number('int');
        case TYPE.LONGLONG:
            // an unsigned 64-bit value does not fit INT64
            return unsigned
                ? decimal(name, 20, 0, 'bigint unsigned')
                : scalar(name, 'int64', 'bigint', (value) => BigInt(text(value)));
        case TYPE.DECIMAL:
        case TYPE.NEWDECIMAL: {
            // the display length counts the sign and the decimal point
            const precision = field.columnLength - (field.decimals > 0 ? 1 : 0) - (unsigned ? 0 : 1);
            const sourceType = `decimal(${precision},${field.decimals})${sign}`;
            return precision > 0 && precision <= MAX_DECIMAL_PRECISION
                ? decimal(name, precision, field.decimals, sourceType)
                : scalar(name, 'string', sourceType, text);
        }
        case TYPE.FLOAT:
            return scalar(name, 'double', 'float', (value) => Number(text(value)));
        case TYPE.DOUBLE:
            return scalar(name, 'double', 'double', (value) => Number(text(value)));
        case TYPE.BIT:
            return bytes(`bit(${field.columnLength})`, 'The bits as bytes, most significant first');
        case TYPE.DATE:
        case TYPE.NEWDATE:
            return {
                column: dateColumn(name, { sourceType: 'date' }),
                convert: (value) => (value === null ? null : temporal(name, 'date', text(value)).days),
            };
        case TYPE.DATETIME:
            return {
                column: timestampColumn(name, false, { sourceType: 'datetime' }),
                convert: (value) => (value === null ? null : temporal(name, 'datetime', text(value)).micros),
            };
        case TYPE.TIMESTAMP:
            // the session runs in UTC, so the text is the instant
            return {
                column: timestampColumn(name, true, { sourceType: 'timestamp' }),
                convert: (value) => (value === null ? null : temporal(name, 'timestamp', text(value)).micros),
            };
        case TYPE.TIME:
            return scalar(name, 'string', 'time', text);
        case TYPE.JSON:
            return scalar(name, 'json', 'json', (value) => value.toString('utf8'));
        case TYPE.NULL:
            return string('null');
        case TYPE.VARCHAR:
        case TYPE.VAR_STRING:
        case TYPE.STRING:
        case TYPE.ENUM:
        case TYPE.SET:
            if ((field.flags & ENUM_FLAG) !== 0) return string('enum');
            if ((field.flags & SET_FLAG) !== 0) return string('set');
            return binary ? bytes(field.columnType === TYPE.STRING ? 'binary' : 'varbinary') : string('varchar');
        case TYPE.TINY_BLOB:
        case TYPE.MEDIUM_BLOB:
        case TYPE.LONG_BLOB:
        case TYPE.BLOB:
            return binary ? bytes('blob') : string('text');
        default:
            // geometry (WKB behind its SRID), vectors and whatever a later server adds: the bytes as they came
            return bytes(`type ${field.columnType}`);
    }
};
