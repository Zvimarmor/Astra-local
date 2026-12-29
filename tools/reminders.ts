import * as storage from './storage';
import { addDays, parseTimeInput, toLocalIso } from './local-time';
import { isRealDate } from './tasks';

/**
 * Timed reminders ("remind me at 18:00 to call mom"). A task has only a date, so before this
 * nothing could ping at an hour. Rows hold Israel wall-clock time, so a daily 08:00 reminder
 * stays at 08:00 across DST. The scheduler sends them (services/scheduler.ts), at the exact
 * time the user chose, including nights and Shabbat: that is an explicit request, not a briefing.
 */

const REPEATS = ['none', 'daily', 'weekly'];

const nowLocal = () => toLocalIso(Math.floor(Date.now() / 1000)).slice(0, 16);

/** "HH:MM" (next time it comes round), an ISO local datetime, or minutes from now → "YYYY-MM-DDTHH:MM". */
export function resolveRemindAt(at: any, inMinutes: any): string | null {
    if (inMinutes !== undefined && inMinutes !== null && inMinutes !== '') {
        const n = Number(inMinutes);
        if (!Number.isFinite(n) || n <= 0) return null;
        return toLocalIso(Math.floor(Date.now() / 1000 + n * 60)).slice(0, 16);
    }
    const s = String(at || '').trim();
    const now = nowLocal();
    const hm = s.match(/^(\d{1,2}):(\d{2})$/);
    if (hm) {
        if (+hm[1] > 23 || +hm[2] > 59) return null;
        const today = `${now.slice(0, 10)}T${hm[1].padStart(2, '0')}:${hm[2]}`;
        return today > now ? today : `${addDays(now.slice(0, 10), 1)}${today.slice(10)}`;
    }
    const full = s.match(/^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)/);
    if (!full || !isRealDate(full[1])) return null;
    if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(s)) {
        const t = parseTimeInput(s);
        return t === null ? null : toLocalIso(t).slice(0, 16);
    }
    return `${full[1]}T${full[2]}:${full[3]}`;
}

export const reminderTools = {
    set_reminder: {
        name: 'set_reminder',
        execute: async (a: any = {}) => {
            try {
                const text = String(a.title || '').trim();
                if (!text) return { status: 'error', error: 'title (what to remind about) is required.' };
                const repeat = a.repeat || 'none';
                if (!REPEATS.includes(repeat)) return { status: 'error', error: `repeat must be one of: ${REPEATS.join(', ')}.` };
                const at = resolveRemindAt(a.remind_at, a.in_minutes);
                if (!at) return { status: 'error', error: 'Could not read the time. Pass remind_at as YYYY-MM-DDTHH:MM or HH:MM, or in_minutes. Nothing was set.' };
                if (at < nowLocal()) return { status: 'error', error: `${at.replace('T', ' ')} has already passed. Nothing was set.` };
                const id = storage.addReminder(text, at, repeat);
                return { status: 'success', reminder_id: id, title: text, remind_at: at, repeat, message: `Reminder set for ${at.replace('T', ' ')}.` };
            } catch (err: any) {
                return { status: 'error', error: err.message };
            }
        },
    },
    list_reminders: {
        name: 'list_reminders',
        execute: async () => {
            try {
                const rows = storage.getPendingReminders();
                return { status: 'success', count: rows.length, reminders: rows.map(r => ({ reminder_id: r.id, title: r.text, remind_at: r.remind_at, repeat: r.repeat })) };
            } catch (err: any) {
                return { status: 'error', error: err.message };
            }
        },
    },
    cancel_reminder: {
        name: 'cancel_reminder',
        execute: async (a: any = {}) => {
            try {
                return storage.cancelReminder(Number(a.reminder_id))
                    ? { status: 'success', message: 'Reminder cancelled.' }
                    : { status: 'error', error: 'No pending reminder with that reminder_id. Call list_reminders first.' };
            } catch (err: any) {
                return { status: 'error', error: err.message };
            }
        },
    },
};
