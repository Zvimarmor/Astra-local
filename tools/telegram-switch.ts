/**
 * The Telegram on/off switch: on Telegram, Astra answers only when she's wanted.
 *
 * Loaded by the OpenClaw GATEWAY process through the small plugin in openclaw-plugin/, whose
 * before_dispatch hook asks decide() about each message before any model or transcription runs.
 * Same rules as unauthorized-notice.ts: no config.ts, no storage.ts, builtins + better-sqlite3.
 *
 * WhatsApp is the main channel, so the default here is silence. She answers when:
 *   - the switch is on: /on, until /off or an hour without messages;
 *   - the message starts with her name, is a slash command, or replies to one of her messages;
 *   - WhatsApp is down, because then this chat is the only way to reach her.
 * If anything fails, the message goes through: an unwanted answer beats an unreachable Astra.
 */
import Database from 'better-sqlite3';
import path from 'path';

export const AWAKE_MS = 60 * 60_000;
const KEY = 'telegram.awake_until';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'memory.db');

let db: Database.Database | null = null;
function getDb(): Database.Database {
    if (!db) {
        const handle = new Database(DB_PATH, { fileMustExist: true });
        handle.pragma('busy_timeout = 2000');
        db = handle;
    }
    return db;
}
const get = (key: string) => (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value || '';
const setAwake = (until: number) => getDb().prepare(
    'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP',
).run(KEY, String(until));

/** Down, or failing its latest probe (the watchdog announces an outage only after several). */
const whatsAppDown = () => get('watchdog.whatsapp.state') === 'down' || Number(get('watchdog.whatsapp.fail_streak')) > 0;

/** "אסטרה, מה…", "היי אסטרה", "Astra?" at the start of a message. */
export const callsAstra = (text: string) => /^[\s"'״*_]*(?:(?:היי|הי|הלו|שלום|hey|hi|hello)[\s,]+)?(?:אסטרה|astra)(?![\p{L}\p{N}])/iu.test(text);

export interface SwitchMessage { channel?: string; isGroup?: boolean; content?: string; replyToSender?: string }

/** undefined = handle normally. { handled: true } = stop here, answering with `text` if there is one. */
export function decide(m: SwitchMessage, now = Date.now()): { handled: true; text?: string } | undefined {
    try {
        if (m.channel !== 'telegram' || m.isGroup) return undefined;
        const text = String(m.content || '').trim();
        const command = text.match(/^\/(on|off)(?:@\w+)?$/i)?.[1].toLowerCase();
        if (command === 'on') {
            setAwake(now + AWAKE_MS);
            return { handled: true, text: '🟢 אני כאן. אחזור לשקט אחרי שעה בלי הודעות, או עם /off' };
        }
        const down = whatsAppDown();
        if (command === 'off') {
            setAwake(0);
            return { handled: true, text: down ? '🌙 אחזור לשקט כשהוואטסאפ יתחבר. עד אז אני זמינה כאן.' : '🌙 בשקט. להפעלה: /on, או הודעה שמתחילה ב"אסטרה"' };
        }
        if (Number(get(KEY)) > now) {
            setAwake(now + AWAKE_MS);
            return undefined;
        }
        if (down || text.startsWith('/') || callsAstra(text) || /astra|אסטרה/i.test(m.replyToSender || '')) return undefined;
        return { handled: true };
    } catch (err) {
        console.error('[TelegramSwitch] error, letting the message through:', String(err).slice(0, 200));
        return undefined;
    }
}

/**
 * Will this raw Telegram message be ignored? For the typing cue, which OpenClaw sends before the
 * hook runs (scripts/patch-telegram-typing.js). /on and /off are answered, so they are not ignored.
 */
export function ignoresTelegramMessage(msg: any): boolean {
    const content = String(msg?.text ?? msg?.caption ?? '');
    if (/^\s*\//.test(content)) return false;
    const r = decide({ channel: 'telegram', content, replyToSender: msg?.reply_to_message?.from?.first_name });
    return r?.handled === true && !r.text;
}
