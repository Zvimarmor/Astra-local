/**
 * The daily mail report and the clean-up offers, all as WhatsApp polls (action-polls.ts).
 *   - sendMailReport(): every mail since the last report, one line each; a tick moves it to Trash.
 *   - offer_delete / offer_unsubscribe: the same on request from chat.
 * Nothing here deletes or unsubscribes. It only asks; services/poll-actions.ts acts on the ticks.
 */
import { config } from './config';
import { sendActionPoll, whatsAppIsDown, type PollChoice } from './action-polls';
import { emailAccountNames } from './email-fetcher';
import { MAX_POLL_OPTIONS } from './habit-poll';
import { canDelete, scanInbox, type InboxMail } from './mailbox';
import { getSetting, getTriageNotes, setSetting } from './storage';

const DAY = 86_400_000;
const REPORT_MAX_POLLS = 3;
/** Shabbat and a missed day or two still get reported; a long outage isn't replayed in full. */
const REPORT_MAX_AGE = 4 * DAY;
export const UNSUBSCRIBE_MIN_MAILS = 3;
const UNSUBSCRIBE_REASK = 90 * DAY;
const OFFERED_KEY = 'unsubscribe.offered';
const NAMES: Record<string, string> = { personal: 'המייל האישי', university: 'האוניברסיטה' };

export interface MailDeps {
    scan: (account: string, since: number) => Promise<InboxMail[]>;
    canDelete: (account: string) => boolean;
    sendPoll: typeof sendActionPoll;
    accounts: string[];
    now: () => number;
}
const live = (): MailDeps => ({ scan: scanInbox, canDelete, sendPoll: sendActionPoll, accounts: emailAccountNames(), now: Date.now });

const cut = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 1).trim()}…`);
export const senderOf = (m: InboxMail) => cut(m.fromName || m.fromAddress || 'שולח לא ידוע', 28);
const refOf = (m: InboxMail) => ({ key: m.key, gmailId: m.gmailId });

/** Astra's own alerts land in the inbox too. */
export function isOwnMail(m: InboxMail): boolean {
    const own = [config.smtp.from, config.smtp.user, config.imapAccounts.personal?.user].filter(Boolean).map(a => a.toLowerCase());
    return /^[^\p{L}\p{N}]*Astra: /u.test(m.subject) && own.some(a => a.includes(m.fromAddress) && !!m.fromAddress);
}

/** Scan every account; a broken one is named instead of looking like an empty inbox. */
async function scanAll(d: MailDeps, since: (account: string) => number, only?: string) {
    const failed: string[] = [], done: string[] = [];
    const lists = await Promise.all(d.accounts.filter(a => !only || a === only).map(async a => {
        try {
            const mails = await d.scan(a, since(a));
            done.push(a);
            return mails.filter(m => !isOwnMail(m));
        } catch (e: any) {
            console.error(`[MailCleanup] ${a}:`, String(e?.message || e).slice(0, 150));
            failed.push(a);
            return [];
        }
    }));
    return { mails: lists.flat().sort((a, z) => z.at - a.at), failed, done };
}

/**
 * Report every new mail. Returns the text still to be sent (mail that can't go in a poll, and
 * problems), or null. `commit` marks the mail as reported; call it once that text was delivered.
 */
export async function sendMailReport(day: string, d: MailDeps = live()): Promise<{ polls: number; text: string | null; commit: () => void }> {
    const now = d.now();
    const sinceKey = (a: string) => `mail_report.since.${a}`;
    const { mails, failed, done } = await scanAll(d, a => Math.max(now - REPORT_MAX_AGE, Number(getSetting(sinceKey(a), '')) || now - DAY));
    const notes = new Map(d.accounts.map(a => [a, getTriageNotes(a, mails.filter(m => m.account === a).map(m => m.key))]));
    const line = (m: InboxMail) => {
        const n = notes.get(m.account)?.get(m.key);
        return cut(`${n?.alerted ? '🚨 ' : ''}${senderOf(m)}: ${n?.summary || m.subject}`, 100);
    };

    const text: InboxMail[] = mails.filter(m => !d.canDelete(m.account));
    const inPolls = mails.filter(m => d.canDelete(m.account));
    const chunks: InboxMail[][] = [];
    for (let i = 0; i < inPolls.length && chunks.length < REPORT_MAX_POLLS; i += MAX_POLL_OPTIONS) chunks.push(inPolls.slice(i, i + MAX_POLL_OPTIONS));
    let polls = 0;
    for (const [i, c] of chunks.entries()) {
        const part = chunks.length > 1 ? ` (${i + 1}/${chunks.length})` : '';
        const sent = await d.sendPoll('mail_delete', `📧 המיילים החדשים · ${day}${part} · סימון = מחיקה`,
            c.map(m => ({ label: line(m), ref: { account: m.account, mails: [refOf(m)] } })), 'להשאיר');
        if (sent) polls++; else text.push(...c);
    }

    const L: string[] = [];
    for (const a of d.accounts) {
        const rows = text.filter(m => m.account === a);
        if (!rows.length) continue;
        L.push(...(L.length ? [''] : []), `📧 *${NAMES[a] || a}* (${rows.length})`, ...rows.slice(0, 15).map(m => `• ${line(m)}`));
        if (rows.length > 15) L.push(`ועוד ${rows.length - 15}`);
    }
    const over = inPolls.length - chunks.flat().length;
    if (over > 0) L.push(`ועוד ${over} מיילים ישנים יותר`);
    for (const a of failed) L.push(`⚠️ לא הצלחתי לבדוק את ${NAMES[a] || a}`);
    return { polls, text: L.length ? L.join('\n') : null, commit: () => { for (const a of done) setSetting(sinceKey(a), String(now)); } };
}

interface SenderGroup { account: string; name: string; id: string; mails: InboxMail[] }
function groupBySender(mails: InboxMail[]): SenderGroup[] {
    const groups = new Map<string, SenderGroup>();
    for (const m of mails) {
        const id = `${m.account}|${m.fromAddress}|${m.fromName.toLowerCase()}`;
        const g = groups.get(id) || { account: m.account, name: senderOf(m), id, mails: [] };
        g.mails.push(m);
        groups.set(id, g);
    }
    return [...groups.values()].sort((a, z) => z.mails.length - a.mails.length);
}
const matches = (m: InboxMail, q: string) => `${m.fromName} ${m.fromAddress} ${m.subject}`.toLowerCase().includes(q);
const count = (n: number) => (n === 1 ? 'מייל אחד' : `${n} מיילים`);

/**
 * Ask which senders to unsubscribe from. Without a query: the frequent ones not asked about in
 * the last 90 days (the monthly poll). Only verified one-click senders can be offered.
 */
export async function offerUnsubscribe(query = '', d: MailDeps = live()): Promise<{ status: 'sent' | 'none' | 'error'; offered: number }> {
    const now = d.now(), q = query.trim().toLowerCase();
    const { mails, failed } = await scanAll(d, () => now - 30 * DAY);
    const offered: Record<string, number> = JSON.parse(getSetting(OFFERED_KEY, '{}'));
    const groups = groupBySender(mails).filter(g => g.mails.some(m => m.unsubscribe) && (q
        ? g.mails.some(m => `${m.fromName} ${m.fromAddress}`.toLowerCase().includes(q))
        : g.mails.length >= UNSUBSCRIBE_MIN_MAILS && !(now - (offered[g.id] || 0) < UNSUBSCRIBE_REASK))).slice(0, MAX_POLL_OPTIONS);
    if (!groups.length) return { status: failed.length ? 'error' : 'none', offered: 0 };
    const sent = await d.sendPoll('unsubscribe', '🧹 להסיר אותך מרשימות התפוצה האלה? סימון = הסרה', groups.map(g => ({
        label: `${g.name} · ${count(g.mails.length)} החודש`, ref: { name: g.name, url: g.mails.find(m => m.unsubscribe)!.unsubscribe },
    })), 'להשאיר');
    if (!sent) return { status: 'error', offered: 0 };
    for (const g of groups) offered[g.id] = now;
    setSetting(OFFERED_KEY, JSON.stringify(offered));
    return { status: 'sent', offered: groups.length };
}

const DOWN = { status: 'error', error: 'WhatsApp is disconnected, and the approval poll only works there. Nothing was changed.' };

export const mailCleanupTools = {
    offer_delete: {
        execute: async (args: any = {}, d: MailDeps = live()): Promise<Record<string, any>> => {
            const q = String(args.query || '').trim().toLowerCase();
            if (q.length < 2) return { status: 'error', error: 'query is required: the sender or a word from the subject.' };
            if (whatsAppIsDown()) return DOWN;
            const { mails, failed } = await scanAll(d, () => d.now() - 30 * DAY, args.account);
            const found = mails.filter(m => matches(m, q));
            const ok = found.filter(m => d.canDelete(m.account));
            if (!ok.length) {
                if (found.length) return { status: 'error', error: `Found ${found.length} matching mails, but that account is read-only. The user can allow deleting with: npm run auth:gmail:huji -- --allow-delete` };
                return failed.length ? { status: 'error', error: `Could not read: ${failed.join(', ')}` } : { status: 'success', offered: 0, message: 'No matching mail in the inbox from the last 30 days.' };
            }
            // A few mails: one option each. Many: one option per sender.
            const groups = ok.length > MAX_POLL_OPTIONS ? groupBySender(ok) : null;
            if (groups && groups.length > MAX_POLL_OPTIONS) return { status: 'error', error: `${ok.length} mails from ${groups.length} senders match. Ask the user to be more specific.` };
            const choices: PollChoice[] = groups
                ? groups.map(g => ({ label: `${g.name} · ${count(g.mails.length)}`, ref: { account: g.account, mails: g.mails.map(refOf) } }))
                : ok.map(m => ({ label: cut(`${senderOf(m)}: ${m.subject}`, 100), ref: { account: m.account, mails: [refOf(m)] } }));
            if (!(await d.sendPoll('mail_delete', '🗑️ מה למחוק? סימון = מחיקה', choices, 'להשאיר'))) return { status: 'error', error: 'The poll could not be sent. Nothing was deleted.' };
            return { status: 'success', poll_sent: true, offered: ok.length, message: 'A WhatsApp poll was sent. NOTHING is deleted yet: ticked mail moves to Trash about a minute after the tick.' };
        },
    },
    offer_unsubscribe: {
        execute: async (args: any = {}, d: MailDeps = live()): Promise<Record<string, any>> => {
            if (whatsAppIsDown()) return DOWN;
            const r = await offerUnsubscribe(String(args.query || ''), d);
            if (r.status === 'none') return { status: 'success', offered: 0, message: args.query ? 'No matching sender with a verified one-click unsubscribe in the last 30 days.' : 'No frequent senders left to ask about.' };
            if (r.status === 'error') return { status: 'error', error: 'Could not read the mail or send the poll. Nothing was changed.' };
            return { status: 'success', poll_sent: true, offered: r.offered, message: 'A WhatsApp poll was sent. The user is unsubscribed only from the senders they tick.' };
        },
    },
};
