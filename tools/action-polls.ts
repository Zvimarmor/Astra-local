/**
 * WhatsApp polls whose ticks DO something: close a task, move mail to Trash, unsubscribe, book time.
 *
 * Flow: sendActionPoll() stores the options with what each one refers to, then sends the poll. The
 * gateway (tools/habit-poll.ts) only records which options are ticked. services/poll-actions.ts,
 * in the scheduler, carries the ticks out.
 *
 * THE TICK IS THE APPROVAL. The chat model can ask for a poll but has no way to delete mail or
 * unsubscribe itself, so text inside an email can't talk it into doing so. Keep it that way:
 * never expose the functions of mailbox.ts that change something as a tool action.
 */
import { sendWhatsAppPoll } from './whatsapp-send';
import { createActionPoll, deleteActionPoll, getActionPoll, getSetting } from './storage';
import { MAX_POLL_OPTIONS } from './habit-poll';

export type PollKind = 'task' | 'mail_delete' | 'unsubscribe' | 'focus' | 'invite';
export interface PollChoice { label: string; ref: any }

const LABEL_MAX = 100; // WhatsApp's limit

/** Trimmed, within the limit and unique: votes identify an option by its text. */
export function uniqueLabels(choices: PollChoice[]): PollChoice[] {
    const seen = new Set<string>();
    return choices.map(c => {
        const base = c.label.replace(/\s+/g, ' ').trim() || '-';
        let label = base.slice(0, LABEL_MAX).trim();
        for (let n = 2; seen.has(label); n++) label = `${base.slice(0, LABEL_MAX - 5).trim()} (${n})`;
        seen.add(label);
        return { ...c, label };
    });
}

export const whatsAppIsDown = () => getSetting('watchdog.whatsapp.state', 'ok') === 'down';

/** Send a poll of 1-12 choices. False = not sent (WhatsApp down or the send failed). */
export async function sendActionPoll(kind: PollKind, question: string, choices: PollChoice[], keepLabel = 'לא כרגע'): Promise<boolean> {
    if (!choices.length || choices.length > MAX_POLL_OPTIONS || whatsAppIsDown()) return false;
    // WhatsApp needs two options, so a single choice gets one that does nothing.
    const options = uniqueLabels(choices.length === 1 ? [...choices, { label: keepLabel, ref: null }] : choices);
    const q = question.replace(/\s+/g, ' ').trim();
    const id = createActionPoll(kind, q, options);
    if (await sendWhatsAppPoll(q, options.map(o => o.label))) return true;
    // The CLI can time out after the message left; its echo then already registered the poll.
    if (getActionPoll(id)?.message_id) return true;
    deleteActionPoll(id);
    return false;
}
