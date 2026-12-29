import { b, clip, compose, shortDay } from './report-format';

/**
 * Carries out ticks in the action polls (tools/action-polls.ts). Runs on a timer in the scheduler.
 *
 * Each option moves to match the owner's current vote: ticked and not done → do it; un-ticked and
 * done → undo it, where that is possible (task, mail, calendar slot; not an unsubscribe). What was
 * done is stored per option, so a restart never repeats an action. A failure is retried twice, then
 * reported once and left alone until the vote on that option changes.
 *
 * Deletions and unsubscribes wait a minute after the last tick, so a slip can be corrected.
 * All I/O is injected (scripts/test-polls.js).
 */

export interface PollRow {
    id: number; kind: string; voted_at: number | null;
    options: { label: string; ref: any }[]; selected: number[]; applied: Record<string, any>;
}

export interface PollActionDeps {
    polls: () => PollRow[];
    save: (id: number, applied: Record<string, any>) => void;
    now: () => number;
    notify: (text: string) => Promise<unknown>;
    /** 'already' = it was completed some other way, so un-ticking must not reopen it. */
    completeTask: (id: string) => Promise<'done' | 'already' | 'gone'>;
    reopenTask: (id: string) => Promise<void>;
    trash: (account: string, mails: any[]) => Promise<number>;
    restore: (account: string, mails: any[]) => Promise<number>;
    unsubscribe: (url: string) => Promise<boolean>;
    book: (slot: any) => Promise<{ ok: true; event_id: string } | { ok: false; reason: string }>;
    unbook: (eventId: string) => Promise<void>;
    /** Event from mail → calendar, deadline → task. `undo` is what removeInvite needs. */
    addInvite: (id: number) => Promise<{ ok: boolean; undo?: any }>;
    removeInvite: (id: number, undo: any) => Promise<void>;
}

const SETTLE_MS: Record<string, number> = { mail_delete: 60_000, unsubscribe: 60_000, focus: 15_000, invite: 15_000 };
const MAX_TRIES = 3;
/** "pollId:option" → failed tries. In memory: a restart just allows a few more. */
const tries = new Map<string, number>();

const mailWord = (n: number) => (n === 1 ? 'מייל אחד' : `${n} מיילים`);

export async function runPollActions(d: PollActionDeps): Promise<void> {
    for (const poll of d.polls()) {
        if (d.now() - (poll.voted_at || 0) < (SETTLE_MS[poll.kind] || 0)) continue;
        const applied = { ...poll.applied };
        const ref = (i: number) => poll.options[i]?.ref;
        const on = poll.selected.filter(i => ref(i) && !applied[i]);
        const off = Object.keys(applied).map(Number).filter(i => !poll.selected.includes(i));
        if (!on.length && !off.length) continue;

        const L: string[] = [], failed: number[] = [];
        /** Run one step. The result is saved at once; three failures in a row end in a report. */
        const step = async (i: number, act: () => Promise<any>) => {
            const key = `${poll.id}:${i}`;
            try {
                const result = await act();
                if (result === null) delete applied[i]; else applied[i] = result;
                tries.delete(key);
            } catch (err: any) {
                const n = (tries.get(key) || 0) + 1;
                console.error(`[Polls] ${poll.kind} #${poll.id}/${i} failed (${n}):`, String(err?.message || err).slice(0, 150));
                if (n < MAX_TRIES) { tries.set(key, n); return; }
                tries.delete(key);
                failed.push(i);
                if (poll.selected.includes(i)) applied[i] = { failed: true }; else delete applied[i];
            }
            d.save(poll.id, applied);
        };

        if (poll.kind === 'task') {
            for (const i of on) await step(i, async () => ({ was: await d.completeTask(ref(i).id) }));
            for (const i of off) await step(i, async () => { if (applied[i].was === 'done') await d.reopenTask(ref(i).id); return null; });
        } else if (poll.kind === 'mail_delete') {
            let deleted = 0, restored = 0;
            for (const i of on) await step(i, async () => { const n = await d.trash(ref(i).account, ref(i).mails); deleted += n; return { moved: n }; });
            for (const i of off) await step(i, async () => { if (applied[i].moved) restored += await d.restore(ref(i).account, ref(i).mails); return null; });
            if (deleted) L.push(`🗑️ ${mailWord(deleted)} בסל, אפשר לשחזר עד 30 יום`);
            if (restored) L.push(`↩️ ${mailWord(restored)} חזרו לתיבה`);
        } else if (poll.kind === 'unsubscribe') {
            const done: string[] = [];
            // Not retried blindly: a server that refuses once will refuse again.
            for (const i of on) await step(i, async () => {
                const ok = await d.unsubscribe(ref(i).url);
                if (ok) done.push(ref(i).name); else failed.push(i);
                return { ok };
            });
            if (done.length) L.push(`🧹 ביקשתי להסיר אותך מ: ${done.join(', ')}`);
            // Can't be undone from here, so the record stays and a later re-tick does nothing.
        } else if (poll.kind === 'focus') {
            for (const i of on) await step(i, async () => {
                const r = await d.book(ref(i));
                L.push(r.ok ? `🗓️ ביומן: ${clip(ref(i).title, 50)} · ${shortDay(ref(i).date)}, ${ref(i).start}` : `⚠️ לא שיבצתי את ${clip(ref(i).title, 40)}: ${r.reason}`);
                return r.ok ? { event_id: r.event_id } : { refused: true };
            });
            for (const i of off) await step(i, async () => {
                if (applied[i].event_id) { await d.unbook(applied[i].event_id); L.push(`↩️ הורדתי מהיומן: ${clip(ref(i).title, 50)}`); }
                return null;
            });
        }
        else if (poll.kind === 'invite') {
            const added: string[] = [];
            for (const i of on) await step(i, async () => {
                const r = await d.addInvite(ref(i).id);
                if (r.ok) added.push(clip(ref(i).title, 50));
                return { undo: r.undo };
            });
            for (const i of off) await step(i, async () => {
                if (applied[i].undo) { await d.removeInvite(ref(i).id, applied[i].undo); L.push(`↩️ הורדתי: ${clip(ref(i).title, 50)}`); }
                return null;
            });
            if (added.length) L.push(`✅ הוספתי: ${added.join(', ')}`);
        }
        if (failed.length) {
            L.push(`⚠️ ${b('לא הצלחתי')}: ${failed.map(i => clip(ref(i).name || ref(i).title || poll.options[i].label, 40)).join(', ')}`);
            if (poll.kind === 'unsubscribe') L.push('אפשר להסיר דרך הקישור שבתחתית המייל שלהם.');
        }
        if (L.length) await d.notify(compose(L));
    }
}
