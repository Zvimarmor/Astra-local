/**
 * Inbox scan, move to Trash / restore, and one-click unsubscribe.
 *
 * The functions that change something are called only by services/poll-actions.ts, after the owner
 * ticked that exact item in a WhatsApp poll. Do NOT expose them as tool actions: the chat model
 * reads untrusted email text. Deleting always means Trash, where Gmail keeps mail for 30 days;
 * nothing here can erase mail for good, and nothing here sends mail.
 */
import dns from 'dns';
import fs from 'fs';
import https from 'https';
import net from 'net';
import { ImapFlow } from 'imapflow';
import { config } from './config';
import { getGmailApi, getGmailMessages, isGmailAccount } from './email-fetcher';

export interface InboxMail {
    account: string;
    /** Same key as FetchedEmail.messageKey: Message-ID, else "uidvalidity:uid" or the Gmail id. */
    key: string;
    /** Gmail id; empty for IMAP, where the message is found again by its key. */
    gmailId: string;
    fromName: string;
    fromAddress: string;
    subject: string;
    /** ms epoch */
    at: number;
    /** One-click unsubscribe URL, only when Gmail verified the sender (DKIM). */
    unsubscribe: string | null;
}

const oneLine = (s: unknown, max: number) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
const GMAIL_LIST_MAX = 500;
const IMAP_LIMIT_MS = 60_000;
const HEADERS = ['list-unsubscribe', 'list-unsubscribe-post', 'authentication-results'];

/**
 * The https URL of a one-click unsubscribe (RFC 8058), or null. `auth` must be the FIRST
 * Authentication-Results header: that one is Gmail's own, any below it came with the message.
 */
export function oneClickUrl(list: string, post: string, auth: string): string | null {
    if (!/list-unsubscribe\s*=\s*one-click/i.test(post)) return null;
    if (!/^\s*mx\.google\.com\b/i.test(auth) || !/\bdkim=pass\b/i.test(auth)) return null;
    const url = (list.match(/<\s*(https:[^>]+)>/i)?.[1] || '').replace(/\s+/g, '');
    return isSafeUrl(url) ? url : null;
}

function isSafeUrl(url: string): boolean {
    try {
        const u = new URL(url);
        return u.protocol === 'https:' && !u.port && !u.username && !u.password && u.hostname.includes('.')
            && !net.isIP(u.hostname.replace(/^\[|\]$/g, ''));
    } catch { return false; }
}

/** First value of a header in a raw header block, unfolded. */
export function headerValue(raw: string, name: string): string {
    const m = raw.replace(/\r?\n[ \t]+/g, ' ').match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'));
    return m ? m[1].trim() : '';
}

async function withImap<T>(account: string, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
    const a = config.imapAccounts[account];
    if (!a?.user || !a.password) throw new Error(`${account}: not configured`);
    const client = new ImapFlow({
        host: a.host, port: a.port, secure: true, auth: { user: a.user, pass: a.password }, logger: false,
        connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 60_000,
    });
    client.on('error', (e: any) => console.error(`[Mailbox] ${account}: connection error:`, e?.message));
    // A dropped connection can leave ImapFlow waiting for good, logout included, and one stuck
    // call would stop every later tick. Repeating is safe: mail that already moved is skipped.
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('mailbox timed out')), IMAP_LIMIT_MS); });
    try {
        const result = await Promise.race([client.connect().then(() => fn(client)), limit]);
        await Promise.race([client.logout().catch(() => { /* ignore */ }), new Promise(r => setTimeout(r, 5_000).unref())]);
        return result;
    } finally {
        clearTimeout(timer);
        try { client.close(); } catch { /* ignore */ }
    }
}

/** Everything in the inbox received after `since` (ms), read or unread, newest first. Throws on failure. */
export async function scanInbox(account: string, since: number): Promise<InboxMail[]> {
    const out: InboxMail[] = [];
    if (isGmailAccount(account)) {
        const api = getGmailApi(account);
        if (!api) return [];
        const listed = await api.users.messages.list({ userId: 'me', q: `in:inbox after:${Math.floor(since / 1000)}`, maxResults: GMAIL_LIST_MAX });
        const ids = (listed.data.messages || []).map(m => m.id!).filter(Boolean);
        for (const m of await getGmailMessages(api, ids, { format: 'metadata', metadataHeaders: ['From', 'Subject', 'Message-ID', ...HEADERS] })) {
            const h = (n: string) => (m.payload?.headers || []).find(x => x.name?.toLowerCase() === n)?.value || '';
            const from = h('from').match(/^(.*?)\s*<([^>]*)>\s*$/);
            out.push({
                account, key: h('message-id') || m.id!, gmailId: m.id!,
                fromName: oneLine((from?.[1] || '').replace(/"/g, ''), 80), fromAddress: oneLine(from ? from[2] : h('from'), 160).toLowerCase(),
                subject: oneLine(h('subject') || '(ללא נושא)', 200), at: Number(m.internalDate) || 0,
                unsubscribe: oneClickUrl(h(HEADERS[0]), h(HEADERS[1]), h(HEADERS[2])),
            });
        }
    } else {
        await withImap(account, async client => {
            const lock = await client.getMailboxLock('INBOX', { readOnly: true });
            try {
                const validity = client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.uidValidity : '';
                // SINCE is whole days in the server's zone: search a day wider, cut exactly below.
                const uids = (await client.search({ since: new Date(since - 86_400_000) }, { uid: true })) || [];
                if (!uids.length) return;
                for await (const m of client.fetch(uids.join(','), { uid: true, envelope: true, internalDate: true, headers: HEADERS }, { uid: true })) {
                    const from = m.envelope?.from?.[0], raw = m.headers?.toString() || '';
                    out.push({
                        account, key: m.envelope?.messageId || `${validity}:${m.uid}`, gmailId: '',
                        fromName: oneLine(from?.name, 80), fromAddress: oneLine(from?.address, 160).toLowerCase(),
                        subject: oneLine(m.envelope?.subject || '(ללא נושא)', 200), at: m.internalDate ? new Date(m.internalDate).getTime() : 0,
                        unsubscribe: oneClickUrl(headerValue(raw, HEADERS[0]), headerValue(raw, HEADERS[1]), headerValue(raw, HEADERS[2])),
                    });
                }
            } finally { lock.release(); }
        });
    }
    return out.filter(m => m.at > since).sort((a, z) => z.at - a.at);
}

/** IMAP can always move to Trash; a Gmail API token only if it was granted more than read-only. */
export function canDelete(account: string): boolean {
    if (!isGmailAccount(account)) return !!config.imapAccounts[account]?.user;
    try {
        return /gmail\.modify\b/.test(JSON.parse(fs.readFileSync(config.gmailAccounts[account].tokenPath, 'utf8')).scope || '');
    } catch { return false; }
}

export interface MailRef { key: string; gmailId: string }

/** Move between the inbox and Trash. Returns how many moved; mail that isn't there is skipped. */
async function move(account: string, refs: MailRef[], toTrash: boolean): Promise<number> {
    if (!refs.length) return 0;
    if (!canDelete(account)) throw new Error(`${account}: read-only access`);
    let moved = 0;
    if (isGmailAccount(account)) {
        const api = getGmailApi(account);
        if (!api) throw new Error(`${account}: not connected`);
        for (const r of refs) {
            try {
                if (toTrash) await api.users.messages.trash({ userId: 'me', id: r.gmailId });
                else {
                    await api.users.messages.untrash({ userId: 'me', id: r.gmailId });
                    await api.users.messages.modify({ userId: 'me', id: r.gmailId, requestBody: { addLabelIds: ['INBOX'] } });
                }
                moved++;
            } catch (e: any) {
                if ((e?.code ?? e?.response?.status) !== 404) throw e;
            }
        }
        return moved;
    }
    return withImap(account, async client => {
        const trash = (await client.list()).find(m => m.specialUse === '\\Trash')?.path;
        if (!trash) throw new Error('no Trash folder');
        const lock = await client.getMailboxLock(toTrash ? 'INBOX' : trash);
        try {
            const validity = String(client.mailbox && typeof client.mailbox !== 'boolean' ? client.mailbox.uidValidity : '');
            const uids: number[] = [];
            for (const r of refs) {
                const byUid = r.key.match(/^(\d+):(\d+)$/);
                if (byUid) { if (toTrash && byUid[1] === validity) uids.push(Number(byUid[2])); continue; }
                const hits = (await client.search({ header: { 'message-id': r.key } }, { uid: true })) || [];
                if (!hits.length) continue;
                // The server matches substrings; only the exact Message-ID may move.
                for await (const m of client.fetch(hits.join(','), { uid: true, envelope: true }, { uid: true })) {
                    if (m.envelope?.messageId === r.key) uids.push(m.uid);
                }
            }
            if (!uids.length) return 0;
            if (!(await client.messageMove(uids.join(','), toTrash ? trash : 'INBOX', { uid: true }))) throw new Error('move failed');
            return uids.length;
        } finally { lock.release(); }
    });
}
export const trashMail = (account: string, refs: MailRef[]) => move(account, refs, true);
export const restoreMail = (account: string, refs: MailRef[]) => move(account, refs, false);

// ─── Unsubscribe ──────────────────────────────────────────────────────

const PRIVATE = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
    ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]] as [string, number][]) PRIVATE.addSubnet(ip, bits, 'ipv4');

/** Only plain public addresses: the URL comes from an email and must not reach this machine or the home network. */
export function isPublicAddress(ip: string): boolean {
    if (net.isIPv4(ip)) return !PRIVATE.check(ip, 'ipv4');
    // Global unicast only, minus the ranges that embed an IPv4 address (Teredo, 6to4).
    return net.isIPv6(ip) && /^[23]/i.test(ip) && !/^2002:/i.test(ip) && !/^2001:(0{1,4})?:/i.test(ip);
}

const publicLookup = (host: string, opts: any, cb: any) => {
    dns.lookup(host, { all: true }, (err, found) => {
        if (err) return cb(err);
        if (!found.length || !found.every(a => isPublicAddress(a.address))) return cb(new Error('address not allowed'));
        return opts?.all ? cb(null, found) : cb(null, found[0].address, found[0].family);
    });
};

/** The standard one-click request: a fixed body, no cookies, redirects not followed. */
export function unsubscribe(url: string): Promise<boolean> {
    if (!isSafeUrl(url)) return Promise.resolve(false);
    const body = 'List-Unsubscribe=One-Click';
    return new Promise(resolve => {
        const req = https.request(url, {
            method: 'POST', lookup: publicLookup, signal: AbortSignal.timeout(20_000),
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'Mozilla/5.0 (one-click unsubscribe)' },
        }, res => {
            const ok = (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300;
            if (!ok) console.error(`[Mailbox] unsubscribe answered ${res.statusCode}`);
            res.destroy();
            resolve(ok);
        });
        req.on('error', e => { console.error('[Mailbox] unsubscribe failed:', String(e.message).slice(0, 120)); resolve(false); });
        req.end(body);
    });
}
