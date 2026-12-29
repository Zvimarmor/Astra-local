import { b, clip } from './report-format';

/**
 * "Time to leave": before a calendar event with a real place, look up the public-transit route
 * once and message the owner shortly before he has to go. Deterministic, no LLM. All I/O is
 * injected so scripts/test-messages.js can run it without a network.
 */
export interface DepEvent { id: string; title: string; location: string; start: number; end: number } // ms epoch

export interface DepartureDeps {
    events: (from: number, to: number) => Promise<DepEvent[]>;
    route: (a: { destination: string; origin?: string; arrival_time: number }) => Promise<any>;
    get: (key: string) => { event_key: string; depart_at: number | null; text: string | null; status: string } | undefined;
    save: (row: { event_key: string; depart_at: number | null; text: string | null; status: string }) => void;
    notify: (subject: string, text: string) => Promise<{ delivered: boolean }>;
    quiet: () => boolean;
    now: () => number;
    timezone: string;
}

const MIN = 60_000;
const LOOKAHEAD = 3 * 60 * MIN;
const HEADS_UP = 15 * MIN;       // message this long before leaving
const ARRIVE_EARLY = 5 * MIN;
const MAX_TRIP_MIN = 150;        // longer = another city or a misread address
const FROM_PREVIOUS = 2 * 60 * MIN;

/** A place one can travel to: not a link, a phone number or a one-word "roof". */
export function isPlace(location: string): boolean {
    const s = (location || '').trim();
    return s.length >= 5 && !/https?:|www\.|zoom|meet\.google|teams|טלפון|אונליין|online/i.test(s) && /\p{L}{2}/u.test(s);
}

/** Nothing there will be found on a retry. Other failures (network, quota) are tried again. */
const PERMANENT = ['ZERO_RESULTS', 'NOT_FOUND', 'MAX_ROUTE_LENGTH_EXCEEDED', 'INVALID_REQUEST'];

export async function runDeparturePass(deps: DepartureDeps): Promise<number> {
    const now = deps.now();
    const hhmm = (t: number) => new Date(t).toLocaleTimeString('en-GB', { timeZone: deps.timezone, hour: '2-digit', minute: '2-digit' });
    const events = (await deps.events(now - FROM_PREVIOUS, now + LOOKAHEAD)).sort((a, z) => a.start - z.start);
    let sent = 0;

    for (const e of events) {
        if (e.start <= now || !isPlace(e.location) || /נסיעה אל /.test(e.title)) continue;
        const key = `${e.id}@${e.start}@${e.location}`;
        let row = deps.get(key);

        if (!row) {
            // Coming straight from another place? Start there instead of from home.
            const prev = events.filter(p => p.id !== e.id && p.end <= e.start && e.start - p.end <= FROM_PREVIOUS && isPlace(p.location)).pop();
            const done = (status: string) => deps.save({ event_key: key, depart_at: null, text: null, status });
            if (prev && prev.location.trim() === e.location.trim()) { done('skipped'); continue; }

            const arrive = Math.max(e.start - ARRIVE_EARLY, now + MIN);
            const r = await deps.route({ destination: e.location, origin: prev?.location, arrival_time: Math.floor(arrive / 1000) });
            if (r?.status !== 'success') {
                if (PERMANENT.includes(r?.google_status)) done('skipped');
                else console.warn(`[Departures] route lookup failed: ${String(r?.error || 'unknown').slice(0, 120)}`);
                continue;
            }
            const { depart_epoch, duration_minutes: minutes, lines } = r.recommended;
            if (minutes < 5 || minutes > MAX_TRIP_MIN) { done('skipped'); continue; }
            const depart = depart_epoch ? depart_epoch * 1000 : arrive - minutes * MIN;
            row = {
                event_key: key, depart_at: depart, status: 'pending',
                text: `${lines?.length ? lines.join(' ואז ') : '🚶 ברגל'} · ${minutes} דק׳${prev ? ` · מ${clip(prev.location, 30)}` : ''}\n📍 ${clip(e.location, 60)}`,
            };
            deps.save(row);
        }

        if (row.status !== 'pending' || !row.depart_at || now < row.depart_at - HEADS_UP || deps.quiet()) continue;
        const when = row.depart_at <= now ? 'לצאת עכשיו' : `לצאת ב-${hhmm(row.depart_at)}`;
        const r = await deps.notify('Astra: time to leave', `🚪 ${b(when)} ל${clip(e.title, 50)} (${hhmm(e.start)})\n${row.text}`);
        if (r.delivered) { deps.save({ ...row, status: 'sent' }); sent++; }
    }
    return sent;
}
