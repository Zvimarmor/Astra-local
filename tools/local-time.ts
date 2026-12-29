import { config } from './config';

/**
 * The bridge between Israel wall-clock time ("2026-08-28T09:00:00", which is what the model
 * and the calendar speak) and real instants. DST-aware. Don't hand-roll another one.
 */

/** Offset (minutes) of `config.timezone` from UTC at that instant. */
function tzOffsetMinutes(at: Date): number {
    const asTz = new Date(at.toLocaleString('en-US', { timeZone: config.timezone }));
    const asUtc = new Date(at.toLocaleString('en-US', { timeZone: 'UTC' }));
    return Math.round((asTz.getTime() - asUtc.getTime()) / 60_000);
}

/**
 * Parse a time reference into epoch **seconds**.
 * Accepts: a Unix timestamp (number or numeric string, seconds or ms), or an ISO
 * datetime. A bare ISO datetime with no zone suffix is read as Asia/Jerusalem wall
 * clock — NOT as the process's local time and not as UTC.
 * Returns null when the value is absent or unparseable.
 */
export function parseTimeInput(value: any): number | null {
    if (value === undefined || value === null || value === '') return null;

    // Unix timestamp — accept seconds or milliseconds.
    if (typeof value === 'number' || /^\d{9,14}$/.test(String(value).trim())) {
        const n = Number(value);
        if (!Number.isFinite(n)) return null;
        return Math.floor(n > 1e11 ? n / 1000 : n);
    }

    const raw = String(value).trim();
    // An explicit zone (Z or ±HH:MM) means Date already knows the instant.
    if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(raw)) {
        const t = Date.parse(raw);
        return Number.isNaN(t) ? null : Math.floor(t / 1000);
    }

    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) {
        const t = Date.parse(raw);
        return Number.isNaN(t) ? null : Math.floor(t / 1000);
    }
    const [, y, mo, d, h, mi, s] = m;
    const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0));
    // Subtract the offset to turn the wall clock into a real instant. Done twice
    // because the offset itself depends on the instant (DST boundary days).
    let guess = asUtc - tzOffsetMinutes(new Date(asUtc)) * 60_000;
    guess = asUtc - tzOffsetMinutes(new Date(guess)) * 60_000;
    return Math.floor(guess / 1000);
}

/** Epoch seconds → "2026-08-28T09:00:00" in Israel wall-clock (what calendar.ts wants). */
export function toLocalIso(epochSeconds: number): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: config.timezone,
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(new Date(epochSeconds * 1000));
    const get = (t: string) => parts.find(p => p.type === t)?.value || '00';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
}

/** YYYY-MM-DD plus n days (calendar arithmetic, no timezone involved). */
export function addDays(date: string, n: number): string {
    const [y, m, d] = date.split('-').map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}
