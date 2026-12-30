import { config } from './config';

/**
 * Outbound Telegram — the out-of-band ALERT channel.
 *
 * Telegram was Astra's primary channel before the WhatsApp migration; its bot
 * token + owner chat id are still in .env as a LEGACY fallback. Unlike WhatsApp
 * (which has no bot HTTP API and depends on a fragile linked Web session), Telegram
 * sends via a plain HTTPS Bot API call with no session state — so it still works
 * when the WhatsApp channel has silently unlinked itself. That makes it the ideal
 * carrier for "your primary channel is down" alerts (see tools/alert.ts, used by
 * the scheduler's channel watchdog).
 *
 * Never throws — returns false on any failure so callers can log-and-continue.
 */

const SEND_TIMEOUT_MS = 15000;

/** Send a plain-text alert to the owner's Telegram chat. Returns success. */
export async function sendTelegramText(text: string): Promise<boolean> {
    const { botToken, ownerChatId } = config.telegram;
    if (!botToken || !ownerChatId) {
        console.error('[Telegram] TELEGRAM_BOT_TOKEN / TELEGRAM_OWNER_CHAT_ID not set — cannot send alert.');
        return false;
    }
    try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
        const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: ownerChatId, text, disable_web_page_preview: true }),
            signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            console.error('[Telegram] send failed:', res.status, body.slice(0, 200));
            return false;
        }
        return true;
    } catch (err: any) {
        console.error('[Telegram] send error:', String(err?.message || err).slice(0, 200));
        return false;
    }
}

/**
 * Send a local image file to the owner's Telegram chat, with an optional caption.
 *
 * Same contract as sendTelegramText: never throws, returns success. Uses the
 * multipart form of sendPhoto so the bytes are uploaded directly — no public URL
 * and no intermediate host is involved.
 *
 * Telegram compresses anything sent through sendPhoto and rejects photos over
 * 10MB, so `asDocument` sends via sendDocument instead, which preserves the file
 * byte-for-byte (worth using for UI screenshots, where compression blurs text).
 */
export async function sendTelegramPhoto(
    filePath: string,
    caption = '',
    asDocument = false,
): Promise<boolean> {
    const { botToken, ownerChatId } = config.telegram;
    if (!botToken || !ownerChatId) {
        console.error('[Telegram] TELEGRAM_BOT_TOKEN / TELEGRAM_OWNER_CHAT_ID not set — cannot send photo.');
        return false;
    }

    const { readFile } = await import('node:fs/promises');
    const { basename } = await import('node:path');

    try {
        const bytes = await readFile(filePath);
        const field = asDocument ? 'document' : 'photo';
        const method = asDocument ? 'sendDocument' : 'sendPhoto';

        const form = new FormData();
        form.append('chat_id', ownerChatId);
        if (caption) form.append('caption', caption);
        form.append(field, new Blob([new Uint8Array(bytes)], { type: 'image/png' }), basename(filePath));

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
        const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
            method: 'POST',
            body: form,
            signal: ctrl.signal,
        });
        clearTimeout(timer);

        if (!res.ok) {
            const body = await res.text().catch(() => '');
            console.error('[Telegram] photo send failed:', res.status, body.slice(0, 200));
            return false;
        }
        return true;
    } catch (err: any) {
        console.error('[Telegram] photo send error:', String(err?.message || err).slice(0, 200));
        return false;
    }
}
