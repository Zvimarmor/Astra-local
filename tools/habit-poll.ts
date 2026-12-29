/**
 * The morning habits poll: ticks in a WhatsApp poll become habit logs.
 *
 * Loaded by the OpenClaw GATEWAY process, from scripts/patch-whatsapp-habit-poll.js, because the
 * WhatsApp plugin drops poll votes before any agent or tool sees them. Same rules as
 * unauthorized-notice.ts: no config.ts (dotenv would leak our .env into the gateway), no
 * storage.ts, builtins + better-sqlite3 only, and it never throws.
 *
 * Votes are end-to-end encrypted with a per-poll secret. The gateway sees that secret once, when
 * its own outgoing poll is echoed back, so onWhatsAppMessage() stores it then and uses it to read
 * the votes. The action polls (tools/action-polls.ts: tasks, mail, booking time) come through here
 * too, but for those this process only records the ticks; the scheduler acts on them. No model is involved. Each vote carries the voter's FULL current selection.
 */
import Database from 'better-sqlite3';
import crypto from 'crypto';
import path from 'path';

export const HABIT_POLL_PREFIX = '✅ ההרגלים של היום';
/** WhatsApp allows 2-12 options of up to 100 characters. */
export const MAX_POLL_OPTIONS = 12;
export const pollOption = (habitName: string) => habitName.trim().slice(0, 100);

/** Shared with storage.ts, which imports it from here (never the other way round). */
export const ACTION_POLLS_DDL = `CREATE TABLE IF NOT EXISTS action_polls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        question TEXT NOT NULL,
        options TEXT NOT NULL,                  -- [{label, ref, hash?}]
        message_id TEXT UNIQUE,
        secret BLOB,
        selected TEXT NOT NULL DEFAULT '[]',    -- option positions ticked right now
        applied TEXT NOT NULL DEFAULT '{}',     -- position -> what the scheduler did
        voted_at INTEGER,
        created_at INTEGER NOT NULL
    )`;
/** Our echo arrives within seconds; older unmatched rows are failed sends. */
const ECHO_WINDOW_MS = 10 * 60_000;

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'memory.db');
const TZ = 'Asia/Jerusalem';

let db: Database.Database | null = null;
function getDb(): Database.Database {
    if (db) return db;
    const handle = new Database(DB_PATH);
    handle.pragma('journal_mode = WAL');
    handle.pragma('busy_timeout = 5000');
    handle.exec(`CREATE TABLE IF NOT EXISTS habit_polls (
        message_id TEXT PRIMARY KEY,
        secret BLOB NOT NULL,
        day TEXT NOT NULL,
        options TEXT NOT NULL,
        selected TEXT NOT NULL DEFAULT '[]'
    )`);
    handle.exec(ACTION_POLLS_DDL);
    db = handle;
    return db;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const hmac = (data: Buffer, key: Buffer) => crypto.createHmac('sha256', key).update(data).digest();

/** "972…:12@s.whatsapp.net" → "972…@s.whatsapp.net" (votes are keyed on the device-less id). */
function bareJid(jid: any): string {
    const [user, server] = String(jid || '').split('@');
    return server ? `${user.split(':')[0].split('_')[0]}@${server}` : '';
}

/** Option hashes in a PollVoteMessage: a repeated bytes field #1, 32 bytes each. */
function readOptions(buf: Buffer): string[] {
    const out: string[] = [];
    for (let i = 0; i + 2 <= buf.length;) {
        const len = buf[i + 1];
        if (buf[i] !== 0x0a || len !== 32 || i + 2 + len > buf.length) throw new Error('unexpected vote format');
        out.push(buf.subarray(i + 2, i + 2 + len).toString('hex'));
        i += 2 + len;
    }
    return out;
}

/** Decrypt one vote. The ids may be phone- or LID-form; GCM authentication says which pair is right. */
export function decryptVote(vote: { encPayload: Uint8Array; encIv: Uint8Array }, secret: Buffer, pollId: string, creators: string[], voters: string[]): string[] | null {
    const payload = Buffer.from(vote.encPayload), iv = Buffer.from(vote.encIv);
    const key0 = hmac(secret, Buffer.alloc(32));
    for (const creator of new Set(creators.map(bareJid).filter(Boolean))) {
        for (const voter of new Set(voters.map(bareJid).filter(Boolean))) {
            try {
                const key = hmac(Buffer.concat([Buffer.from(pollId + creator + voter + 'Poll Vote'), Buffer.from([1])]), key0);
                const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
                d.setAAD(Buffer.from(`${pollId}\u0000${voter}`));
                d.setAuthTag(payload.subarray(payload.length - 16));
                return readOptions(Buffer.concat([d.update(payload.subarray(0, payload.length - 16)), d.final()]));
            } catch { /* wrong id pair, try the next */ }
        }
    }
    return null;
}

/** Make the day's logs match the poll. Only habits ticked through this poll are ever un-logged. */
function applyVote(pollId: string, hashes: string[]): void {
    const d = getDb();
    d.transaction(() => {
        const poll = d.prepare('SELECT day, options, selected FROM habit_polls WHERE message_id = ?').get(pollId) as { day: string; options: string; selected: string };
        const options = JSON.parse(poll.options) as { id: number; hash: string }[];
        const now = options.filter(o => hashes.includes(o.hash)).map(o => o.id);
        const before = JSON.parse(poll.selected) as number[];
        for (const id of now) d.prepare('INSERT OR IGNORE INTO habit_logs (habit_id, date) VALUES (?, ?)').run(id, poll.day);
        for (const id of before.filter(x => !now.includes(x))) d.prepare('DELETE FROM habit_logs WHERE habit_id = ? AND date = ?').run(id, poll.day);
        for (const id of new Set([...now, ...before])) {
            d.prepare('UPDATE habits SET last_logged_date = (SELECT MAX(date) FROM habit_logs WHERE habit_id = ?) WHERE id = ?').run(id, id);
        }
        d.prepare('UPDATE habit_polls SET selected = ? WHERE message_id = ?').run(JSON.stringify(now), pollId);
    })();
}

/** Our own action poll, echoed back: store its secret and the hash of each option as sent. */
function registerActionPoll(messageId: string, name: string, optionNames: string[], secret: Buffer): boolean {
    const d = getDb();
    const row = d.prepare('SELECT id, options FROM action_polls WHERE question = ? AND message_id IS NULL AND created_at > ? ORDER BY id DESC')
        .get(name.trim(), Date.now() - ECHO_WINDOW_MS) as { id: number; options: string } | undefined;
    if (!row) return false;
    const options = JSON.parse(row.options) as { label: string; hash?: string }[];
    for (const o of options) {
        const sent = optionNames.find(n => n.trim() === o.label);
        if (sent !== undefined) o.hash = sha256(sent);
        else console.error('[ActionPoll] an option was changed in sending; its ticks are ignored');
    }
    d.prepare('UPDATE action_polls SET message_id = ?, secret = ?, options = ? WHERE id = ?').run(messageId, secret, JSON.stringify(options), row.id);
    return true;
}

function recordActionVote(pollId: string, hashes: string[]): void {
    const d = getDb();
    const row = d.prepare('SELECT options FROM action_polls WHERE message_id = ?').get(pollId) as { options: string };
    const options = JSON.parse(row.options) as { hash?: string }[];
    const selected = options.flatMap((o, i) => (o.hash && hashes.includes(o.hash) ? [i] : []));
    d.prepare('UPDATE action_polls SET selected = ?, voted_at = ? WHERE message_id = ?').run(JSON.stringify(selected), Date.now(), pollId);
}

/**
 * Called for every WhatsApp message event. Returns true when it was our habits poll or a vote on
 * it (the plugin then skips it), false for everything else.
 */
export function onWhatsAppMessage(msg: any, self: { jid?: string | null; lid?: string | null } | null): boolean {
    try {
        const m = msg?.message;
        if (!m) return false;
        const poll = m.pollCreationMessage || m.pollCreationMessageV2 || m.pollCreationMessageV3;
        if (poll) {
            const secret = m.messageContextInfo?.messageSecret;
            if (!msg.key?.fromMe || !secret) return false;
            if (!String(poll.name || '').startsWith(HABIT_POLL_PREFIX)) {
                return registerActionPoll(msg.key.id, String(poll.name || ''), (poll.options || []).map((o: any) => String(o.optionName || '')), Buffer.from(secret));
            }
            const habits = getDb().prepare('SELECT id, name FROM habits').all() as { id: number; name: string }[];
            const options = (poll.options || []).flatMap((o: any) => {
                const h = habits.find(x => pollOption(x.name) === o.optionName);
                return h ? [{ id: h.id, hash: sha256(o.optionName) }] : [];
            });
            const day = new Date().toLocaleDateString('sv-SE', { timeZone: TZ });
            getDb().prepare('INSERT OR IGNORE INTO habit_polls (message_id, secret, day, options) VALUES (?, ?, ?, ?)')
                .run(msg.key.id, Buffer.from(secret), day, JSON.stringify(options));
            return true;
        }
        const update = m.pollUpdateMessage;
        if (!update?.vote || !update.pollCreationMessageKey?.id) return false;
        const pollId = update.pollCreationMessageKey.id;
        const habitPoll = getDb().prepare('SELECT secret FROM habit_polls WHERE message_id = ?').get(pollId) as { secret: Buffer } | undefined;
        const row = habitPoll || getDb().prepare('SELECT secret FROM action_polls WHERE message_id = ?').get(pollId) as { secret: Buffer } | undefined;
        if (!row) return false;
        const k = msg.key || {};
        const hashes = decryptVote(update.vote, row.secret, pollId, [self?.jid || '', self?.lid || ''],
            [k.participant, k.participantAlt, k.remoteJid, k.remoteJidAlt, k.senderPn, k.senderLid]);
        if (!hashes) console.error('[HabitPoll] could not decrypt a vote');
        else if (habitPoll) applyVote(pollId, hashes);
        else recordActionVote(pollId, hashes);
        return true;
    } catch (err) {
        console.error('[HabitPoll] error:', String(err).slice(0, 200));
        return false;
    }
}
