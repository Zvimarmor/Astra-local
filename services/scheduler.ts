/**
 * Astra Proactive Scheduler — Standalone Background Service
 *
 * ┌──────────────────────────────────────────────────────────────────┐
 * │  WHAT IT IS:                                                      │
 * │  The "heartbeat" the skills always referred to but that never     │
 * │  actually existed. A deterministic timer that, on schedule,       │
 * │  reads SQLite and pushes a pre-formatted message straight to       │
 * │  WhatsApp via the OpenClaw gateway (`openclaw message send`).       │
 * │                                                                    │
 * │  ⛔ NO LLM in the loop — it cannot hallucinate "I sent it".       │
 * │  ⛔ Runs even if the model API is down or rate-limited.           │
 * │  ✅ Reuses the compiled tool logic in ../dist (storage, digest).  │
 * │  ✅ Once-per-day idempotency via schedule_runs UNIQUE constraint. │
 * └──────────────────────────────────────────────────────────────────┘
 *
 * Build:  npm run build && npm run build:services
 *         (this service require()s the compiled ../dist tool modules, so the
 *          tools build must exist too — not just dist-services)
 * Run:    node dist-services/scheduler.js
 */

import path from 'path';
import {
    b, clip, hebrewDays, shortDay, CHRONIC_ROLLOVER_THRESHOLD,
    morningMessage, eveningMessage, deadlineMessage, staleMessage, weeklyMessage,
    budgetMessage, monthlyMoneyMessage, pollTasks, pollTaskLabel, taskListMessage,
    type EventLike, type TaskLike,
} from './report-format';
import { dayInfoLines } from './day-info';
import { runDeparturePass, type DepEvent } from './departures';
import { formatInviteQuestion, inviteWhen, runEmailTriagePass } from './email-triage';
import { runPollActions } from './poll-actions';
import { holdsUrgentMail, mailUpdateAllowed, type QuietReason } from './quiet-rules';

// ─── Reuse compiled tool logic from ../dist (runtime require, not a TS import,
//     so it sidesteps the services rootDir boundary). config.js loads .env. ───
const DIST = path.join(__dirname, '..', 'dist');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { config } = require(path.join(DIST, 'config.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const storage = require(path.join(DIST, 'storage.js'));
// Ranking shared with plan_day, so the briefing and the chat agree on what matters.
const { rankTasks } = require(path.join(DIST, 'task-queue.js'));
const { transitTools } = require(path.join(DIST, 'transit.js'));
const { parseTimeInput, toLocalIso } = require(path.join(DIST, 'local-time.js'));
const { HABIT_POLL_PREFIX, MAX_POLL_OPTIONS, pollOption } = require(path.join(DIST, 'habit-poll.js'));
// Polls whose ticks act: tasks, mail clean-up, booking time for tasks that keep slipping.
const { sendActionPoll, whatsAppIsDown } = require(path.join(DIST, 'action-polls.js'));
const { emailInviteTools } = require(path.join(DIST, 'email-invites.js'));
const { taskTools } = require(path.join(DIST, 'tasks.js'));
const { sendMailReport, offerUnsubscribe } = require(path.join(DIST, 'mail-cleanup.js'));
const { trashMail, restoreMail, unsubscribe } = require(path.join(DIST, 'mailbox.js'));
const { findFocusSlots, bookFocusSlot, unbookFocusSlot } = require(path.join(DIST, 'planner.js'));
// music_alarm re-enabled 2026-08-06 (spotifyd brought back up).
const { spotifyTools } = require(path.join(DIST, 'spotify.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendWhatsAppText, sendWhatsAppPoll } = require(path.join(DIST, 'whatsapp-send.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getCalendarClient } = require(path.join(DIST, 'google-auth.js'));
// Google Tasks mirror: the briefing pulls phone-side completions before reading the queue.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { reconcileGoogleTasks, syncTaskToGoogle } = require(path.join(DIST, 'google-tasks.js'));
// Channel watchdog: probe WhatsApp (primary) health, alert out of band if down.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { checkWhatsAppHealth } = require(path.join(DIST, 'channel-health.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendOutOfBandAlert } = require(path.join(DIST, 'alert.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendTelegramText } = require(path.join(DIST, 'telegram-send.js'));
// Relink WhatsApp from the phone: login QR delivered to Telegram (tools/whatsapp-relink.ts).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { runRelinkSession } = require(path.join(DIST, 'whatsapp-relink.js'));
// Guest (non-owner) nutrition tracking — its own store, its own delivery target.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const nutritionStore = require(path.join(DIST, 'nutrition-store.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { GUEST_USER } = require(path.join(DIST, 'nutrition.js'));
// Urgent-email triage: the fetcher and the Gemini client it needs (see email-triage.ts).
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { fetchUnreadEmails, connectedEmailAccounts } = require(path.join(DIST, 'email-fetcher.js'));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { generateText } = require(path.join(DIST, 'gemini.js'));
// Shared household (owner + roommate): monthly digest, bill reminders, and the outbox
// that the household tools queue alerts into. Its own store, like nutrition-store.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const household = require(path.join(DIST, 'household.js'));

const TZ: string = config.timezone;
// Display name used in the Hebrew greeting ("בוקר טוב צבי!").
const OWNER_NAME: string = (process.env.OWNER_NAME || 'צבי').trim();
const WA_TARGET: string = config.whatsapp.ownerTarget;
const GUEST_TARGET: string = config.guest.whatsappTarget;

/**
 * Jobs whose message belongs to the GUEST, not the owner.
 *
 * Two things follow from being on this list, and both matter:
 *  1. delivery goes to config.guest.whatsappTarget — never to the owner. There
 *     is no out-of-band fallback: her data must not land in the owner's alert
 *     email or Telegram just because a WhatsApp send failed.
 *  2. the Shabbat quiet window is the OWNER's preference, so by default it does
 *     not gate her messages (config.guest.bypassShabbat). Night quiet still
 *     applies to everyone — nobody wants a 03:00 calorie report.
 */
const GUEST_JOBS = new Set(['guest_nutrition_report', 'guest_nutrition_checkin']);
const TICK_MS = Math.max(15, config.scheduler.tickSeconds) * 1000;

// ─── Time helpers (everything in the configured timezone) ─────────────

interface LocalNow { dateStr: string; hour: number; minute: number; dow: number; }

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localNow(): LocalNow {
    const now = new Date();
    const dateStr = now.toLocaleDateString('sv-SE', { timeZone: TZ }); // YYYY-MM-DD
    const [h, m] = now.toLocaleTimeString('en-GB', { timeZone: TZ, hour12: false }).split(':').map(Number);
    const wd = now.toLocaleDateString('en-US', { timeZone: TZ, weekday: 'short' });
    return { dateStr, hour: h, minute: m, dow: WD[wd] ?? new Date().getDay() };
}

function dayMatches(days: string, dow: number): boolean {
    if (!days || days === 'daily') return true;
    return days.split(',').map(s => parseInt(s.trim(), 10)).includes(dow);
}

/** A schedule is due once "now" reaches its time today (catch_up ⇒ fire late). */
function isDue(s: any, n: LocalNow): boolean {
    const nowMin = n.hour * 60 + n.minute;
    const schedMin = s.hour * 60 + s.minute;
    if (nowMin < schedMin) return false;
    // Music alarms must NOT play late: tight 3-min window, then skip (user policy).
    if (s.job === 'music_alarm') return nowMin - schedMin <= 3;
    // catch_up=0 would only fire within a grace window; defaults are all catch_up=1.
    if (!s.catch_up) return nowMin - schedMin <= 120; // 2h grace, then skip
    return true;
}

function inQuietHours(n: LocalNow): { quiet: boolean; reason: QuietReason } {
    const sc = config.scheduler;
    // Nightly window (handles wrap past midnight, e.g. 22 → 7).
    const night = sc.quietNightStart <= sc.quietNightEnd
        ? (n.hour >= sc.quietNightStart && n.hour < sc.quietNightEnd)
        : (n.hour >= sc.quietNightStart || n.hour < sc.quietNightEnd);
    if (night) return { quiet: true, reason: 'night' };
    // Shabbat: Friday from start hour → Saturday before end hour.
    if (sc.quietShabbat) {
        if (n.dow === 5 && n.hour >= sc.shabbatStartHourFri) return { quiet: true, reason: 'shabbat' };
        if (n.dow === 6 && n.hour < sc.shabbatEndHourSat) return { quiet: true, reason: 'shabbat' };
    }
    return { quiet: false, reason: '' };
}

// ─── WhatsApp send (via OpenClaw gateway CLI) ─────────────────────────
// WhatsApp has no bot HTTP API, so we push through `openclaw message send`
// (see dist/whatsapp-send.js), reusing the single linked WhatsApp session.

async function sendWhatsApp(text: string): Promise<boolean> {
    if (!WA_TARGET) {
        console.error('[Scheduler] ⚠ WHATSAPP_OWNER_TARGET not set — cannot send.');
        return false;
    }
    return sendWhatsAppText(text);
}

// ─── Owner notification with fallback ─────────────────────────────────
// Every proactive message used to go out over WhatsApp ONLY — if that send
// failed (or a job threw before producing a message at all), the failure was
// recorded in SQLite and nowhere else, so the owner never found out. This
// wraps every owner-facing notification (briefings, alerts, and now job
// failures too) with the same out-of-band fallback the channel watchdog uses:
// WhatsApp first, then Telegram + email if that didn't land.

/**
 * Send `text` to the owner. WhatsApp first; if WhatsApp is down (the watchdog says so) or
 * the send fails, Telegram ONLY. Email is reserved for the watchdog's two outage notices
 * ("down" and "back"), so an outage no longer turns every briefing into an email
 * (2026-12-14: each message used to go to Telegram AND email separately).
 */
async function notifyOwner(subject: string, text: string): Promise<{ via: string; delivered: boolean }> {
    const knownDown = storage.getSetting(K_STATE, 'ok') === 'down';
    if (!knownDown && await sendWhatsApp(text)) return { via: 'whatsapp', delivered: true };

    if (!knownDown) console.warn(`[Scheduler] WhatsApp send failed for "${subject}" — sending on Telegram instead.`);
    const ok = await sendTelegramText(text);
    if (!ok) console.error(`[Scheduler] "${subject}": Telegram send failed too — not delivered.`);
    return { via: ok ? 'telegram' : 'none', delivered: ok };
}

/**
 * Send to the guest. Deliberately NOT notifyOwner: no Telegram/email fallback,
 * because those carriers are the owner's and her calorie report must never be
 * re-routed to him. A failed send is logged and recorded, nothing more.
 */
async function notifyGuest(job: string, text: string): Promise<{ via: string; delivered: boolean }> {
    if (!GUEST_TARGET) {
        console.warn(`[Scheduler] ${job}: GUEST_WHATSAPP_TARGET not set — skipping.`);
        return { via: 'none', delivered: false };
    }
    const ok = await sendWhatsAppText(text, GUEST_TARGET);
    if (!ok) console.error(`[Scheduler] ${job}: WhatsApp send to guest failed.`);
    return { via: ok ? 'whatsapp(guest)' : 'none', delivered: ok };
}

// ─── Analytical jobs are now FULLY deterministic (2026-07-06) ─────────
// The weekly recap & monthly finance review used to pass their SQLite-built
// draft through a qwen3 "reword it warmly" call. That call shares Ollama's
// single KV slot with the interactive gateway, so it EVICTED the cached system-
// prompt prefix — making the user's next chat a ~35s cold-prefill turn. The
// phrasing was cosmetic (numbers always came from SQLite, and any LLM failure
// already fell back to the exact draft), so we dropped it entirely: the draft
// IS the message now. This removes a recurring, self-inflicted chat slowdown.
// To RE-ENABLE warmer phrasing without the cache hit, give Ollama a second slot
// (OLLAMA_NUM_PARALLEL≥2) and restore phraseWithLLM from git history.

// ─── Deterministic message builders (reuse storage content fns) ───────
//
// LANGUAGE POLICY (2026-08-18): every proactive message is 100% Hebrew.
// Headers, statuses and priorities used to be English while the task titles
// themselves were Hebrew, which made every report read as half-translated.
// All wording/emoji/layout now lives in ./report-format so the morning
// briefing, evening review and weekly recap cannot drift apart again.
//
// SHORT (2026-12-29): the owner asked for short, focused messages. Layout and limits live in
// ./report-format; the builders here only gather the data.

/** The given day's Google Calendar events. Never throws. null = the calendar could not be read
 *  (after one retry), which a report must say: "no events" would be a false all-clear. */
async function getDayEvents(dateStr: string, attempt = 1): Promise<EventLike[] | null> {
    try {
        const calendar = getCalendarClient();
        const timeMin = new Date(`${dateStr}T00:00:00`).toISOString();
        const timeMax = new Date(`${dateStr}T23:59:59`).toISOString();
        const res = await calendar.events.list({
            calendarId: config.calendarId,
            timeMin, timeMax, timeZone: TZ,
            maxResults: 50, singleEvents: true, orderBy: 'startTime',
        });
        return (res.data.items || []).map((e: any) => ({
            title: e.summary || '(ללא כותרת)',
            start: e.start?.dateTime || e.start?.date || '',
            all_day: Boolean(e.start?.date && !e.start?.dateTime),
        }));
    } catch (err: any) {
        console.error('[Scheduler] Calendar fetch failed:', err.message);
        if (attempt >= 2) return null;
        await new Promise(r => setTimeout(r, 10_000));
        return getDayEvents(dateStr, attempt + 1);
    }
}

/** Pull phone-side completions and roll the queue, then return open tasks, most important first. */
async function currentQueue(dateStr: string): Promise<TaskLike[]> {
    const gt = await reconcileGoogleTasks(true);
    if (gt.completed.length) console.log(`[Scheduler] Google Tasks completed: ${gt.completed.join(', ')}`);
    storage.ensureDailyRollover();
    return rankTasks(storage.getPendingTasks('active'), dateStr).map((r: any) => r.task);
}

async function buildMorningBriefing(dateStr: string): Promise<string> {
    const ranked = await currentQueue(dateStr);
    const [events, info] = await Promise.all([getDayEvents(dateStr), dayInfoLines(dateStr, config.city)]);
    const tasksInPoll = !whatsAppIsDown() && pollTasks(ranked, dateStr).length > 0
        && storage.getEnabledSchedules().some((s: any) => s.job === 'task_poll');
    return morningMessage({ name: OWNER_NAME, date: dateStr, tz: TZ, info, events, ranked, tasksInPoll });
}

async function buildEveningReview(): Promise<string> {
    const tomorrow = storage.dateOffsetStr(1);
    return eveningMessage({ tomorrow, tz: TZ, events: await getDayEvents(tomorrow), tasks: storage.getPendingTasks('active') });
}

function buildWeeklyRecap(dateStr: string): string {
    return weeklyMessage({
        today: dateStr,
        completed: storage.countCompletedSince(7),
        tasks: storage.getPendingTasks('active'),
        habits: storage.getHabitDays(7),
        spent: storage.getExpenseSummary('week').total,
    });
}

function buildMonthlyFinanceReview(dateStr: string): string | null {
    // Self-gate: only fire on the LAST day of the month, so the month-to-date overview covers
    // the month that is ending. A month ending on a Friday is reviewed on Thursday: the Friday
    // 21:00 run falls inside Shabbat quiet hours and the review used to be lost.
    const d = new Date(`${dateStr}T12:00:00`);
    const lastDay = new Date(d.getFullYear(), d.getMonth() + 1, 0);
    const endsOnShabbatEve = config.scheduler.quietShabbat && lastDay.getDay() === 5;
    if (d.getDate() !== lastDay.getDate() - (endsOnShabbatEve ? 1 : 0)) return null;

    const fin = storage.getFinancialOverview('month');
    const alerts = storage.checkBudgetAlerts().filter((a: any) => a.alert !== 'ok');
    if (!fin.total_income && !fin.total_expenses && !alerts.length) return null; // nothing logged → silent
    return monthlyMoneyMessage({ date: dateStr, income: fin.total_income, expenses: fin.total_expenses, categories: storage.getExpenseSummary('month').categories, alerts });
}

/** The habits poll goes out on WhatsApp only: ticks can't be read from anywhere else. */
async function sendHabitPoll(dateStr: string): Promise<string> {
    const options: string[] = [...new Set<string>(storage.getHabitsForPoll().map(pollOption))].slice(0, MAX_POLL_OPTIONS);
    if (options.length < 2) return 'skipped_empty'; // WhatsApp needs at least two options
    if (storage.getSetting(K_STATE, 'ok') === 'down') return 'skipped_whatsapp_down';
    return await sendWhatsAppPoll(`${HABIT_POLL_PREFIX} · ${shortDay(dateStr)}`, options) ? 'sent' : 'error';
}

/** Today's tasks as a poll. A failed send returns them as text, so they are never just missing. */
async function sendTaskPoll(dateStr: string): Promise<{ status: string; message: string | null }> {
    if (whatsAppIsDown()) return { status: 'skipped_whatsapp_down', message: null }; // the briefing had them as text
    const ranked = await currentQueue(dateStr);
    const tasks = pollTasks(ranked, dateStr);
    if (!tasks.length) return { status: 'skipped_empty', message: null };
    const left = ranked.filter((t: any) => t.state !== 'waiting').length - tasks.length;
    const sent = await sendActionPoll('task', `🎯 המשימות של היום · ${shortDay(dateStr)}${left > 0 ? ` · ועוד ${left} פתוחות` : ''}`,
        tasks.map(t => ({ label: pollTaskLabel(t, dateStr), ref: { id: t.id } })), 'עוד לא');
    return { status: 'sent', message: sent ? null : taskListMessage(tasks, dateStr) };
}

/** Sunday: offer a free focus-hours slot for each task that keeps being put off. */
async function sendFocusPoll(dateStr: string): Promise<string> {
    if (whatsAppIsDown()) return 'skipped_whatsapp_down';
    const slipping = (await currentQueue(dateStr)).filter(t => (t.rollover_count || 0) >= CHRONIC_ROLLOVER_THRESHOLD).slice(0, 5);
    if (!slipping.length) return 'skipped_empty';
    const slots = await findFocusSlots(slipping, dateStr);
    if (!slots.length) return 'skipped_empty';
    return await sendActionPoll('focus', '🗓️ אלה נדחות שוב ושוב. לשבץ ביומן?',
        slots.map((s: any) => ({ label: `${clip(s.title, 60)} · ${shortDay(s.date)}, ${s.start}–${s.end}`, ref: s }))) ? 'sent' : 'error';
}

/** Events and deadlines found in mail that weren't urgent enough to ask about on the spot. */
async function askAboutInvites(dateStr: string): Promise<boolean> {
    const rows = storage.getPendingEmailInvites(dateStr).slice(0, MAX_POLL_OPTIONS);
    if (!rows.length) return false;
    const sent = await sendActionPoll('invite', '📅 מצאתי במיילים. להוסיף? סימון = ליומן או למשימות', rows.map((r: any) => ({
        label: `${r.kind === 'deadline' ? '📌' : '📅'} ${clip(r.title, 60)} · ${r.kind === 'deadline' ? 'עד ' : ''}${inviteWhen(r)}`, ref: { id: r.id, title: r.title },
    }))) || (await notifyOwner('Astra: invitations', formatInviteQuestion(rows))).delivered;
    if (sent) storage.markEmailInvitesAsked(rows.map((r: any) => r.id));
    return sent;
}

/** Every four weeks: which mailing lists to leave. */
const K_UNSUB_LAST = 'unsubscribe.last_poll_at';
async function sendUnsubscribePoll(): Promise<string> {
    if (Date.now() - num(K_UNSUB_LAST) < 28 * 86_400_000 - 3_600_000) return 'skipped_empty';
    if (whatsAppIsDown()) return 'skipped_whatsapp_down';
    const r = await offerUnsubscribe();
    if (r.status !== 'error') storage.setSetting(K_UNSUB_LAST, String(Date.now()));
    return ({ sent: 'sent', none: 'skipped_empty', error: 'error' } as Record<string, string>)[r.status];
}

// ─── Job dispatch. Returns { status, message } ────────────────────────

async function runJob(s: any, n: LocalNow): Promise<{ status: string; message: string | null }> {
    switch (s.job) {
        case 'recurring_gen': {
            // The 07:00 tick is also where the rolling queue is carried forward:
            // it runs before the 08:00 briefing and bypasses quiet hours, so the
            // day always starts with a current queue. It is idempotent, and the
            // tool surface calls ensureDailyRollover() too, so a Mac that was
            // asleep at 07:00 still gets a correct queue on the first question.
            const rolled = storage.ensureDailyRollover().rolled;
            storage.generateDueRecurringTasks(); // they show up in the 08:00 briefing
            if (rolled > 0) console.log(`[Scheduler] Rolled ${rolled} unfinished task(s) into today.`);
            return { status: 'skipped_empty', message: null };
        }
        case 'habit_poll':
            return { status: await sendHabitPoll(n.dateStr), message: null };
        case 'task_poll':
            return sendTaskPoll(n.dateStr);
        case 'focus_poll':
            return { status: await sendFocusPoll(n.dateStr), message: null };
        case 'unsubscribe_poll':
            return { status: await sendUnsubscribePoll(), message: null };
        case 'morning_briefing':
            return { status: 'sent', message: await buildMorningBriefing(n.dateStr) };
        case 'evening_review':
            return { status: 'sent', message: await buildEveningReview() };
        case 'deadline_watch': {
            const msg = deadlineMessage(storage.getPendingTasks('active'), n.dateStr);
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        case 'stale_task_nudge': {
            const msg = staleMessage(storage.getStaleTasks(21));
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        case 'budget_check': {
            const msg = budgetMessage(storage.checkBudgetAlerts().filter((a: any) => a.alert !== 'ok'));
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        case 'email_digest': {
            const r = await sendMailReport(shortDay(n.dateStr));
            // Marked as reported only once everything reached him; otherwise it's in the next report.
            if (r.text && !(await notifyOwner('Astra: email_digest', r.text)).delivered) return { status: 'error', message: null };
            r.commit();
            const asked = await askAboutInvites(n.dateStr);
            return { status: r.polls || r.text || asked ? 'sent' : 'skipped_empty', message: null };
        }
        // RE-ENABLED 2026-08-06 alongside the manage_music chat tool: spotifyd is
        // back up (it had only been stopped, never uninstalled). Without this case
        // `manage_music(action="set_alarm")` would write an alarm row that never
        // fires, so the two have to be enabled together.
        case 'music_alarm': {
            // payload carries {query,type}; play it via the compiled spotify tool.
            let p: any = {};
            try { p = JSON.parse(s.payload || '{}'); } catch { }
            if (!p.query) return { status: 'error', message: '⚠️ לשעון המעורר המוזיקלי לא הוגדר מה לנגן.' };
            const res = await spotifyTools.spotify_play.execute({ query: p.query, type: p.type || 'track' });
            if (res && res.status === 'success') {
                return { status: 'sent', message: `⏰🎵 ${b('שעון מעורר')} — ${res.message}` };
            }
            return { status: 'error', message: `⚠️ ${b('השעון המעורר המוזיקלי נכשל')}: ${(res && res.error) || 'שגיאה לא ידועה'}` };
        }
        // ─── Guest nutrition (delivered to the guest, see GUEST_JOBS) ────
        // Both builders read SQLite and format Hebrew directly — no LLM, so the
        // report cannot hallucinate a number she did not log, and it still goes
        // out when the Gemini free-tier quota is exhausted.
        case 'guest_nutrition_report': {
            const msg = nutritionStore.buildDailyReportHe(GUEST_USER, n.dateStr);
            // null ⇒ she has not onboarded yet; stay silent rather than nag.
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        case 'guest_nutrition_checkin': {
            // Self-silencing: returns null unless she still has a large unused
            // allowance at 18:00 (config.guest.eveningNudgeThreshold).
            const msg = nutritionStore.buildEveningNudgeHe(GUEST_USER, config.guest.eveningNudgeThreshold);
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        // ─── Household (queued to BOTH people via the household outbox) ───
        // Daily rows that self-gate to once a month. They queue rather than return a
        // message because they go to two people; deliverHouseholdOutbox() sends them.
        case 'household_monthly_digest': {
            if (!config.household.enabled) return { status: 'skipped_disabled', message: null };
            return { status: household.runMonthlyDigestJob(n.dateStr) === 'queued' ? 'queued' : 'skipped_empty', message: null };
        }
        case 'household_bill_check': {
            if (!config.household.enabled) return { status: 'skipped_disabled', message: null };
            return { status: household.runBillCheckJob(n.dateStr) === 'queued' ? 'queued' : 'skipped_empty', message: null };
        }
        case 'weekly_recap':
            return { status: 'sent', message: buildWeeklyRecap(n.dateStr) };
        case 'monthly_finance_review': {
            const msg = buildMonthlyFinanceReview(n.dateStr);
            return { status: msg ? 'sent' : 'skipped_empty', message: msg };
        }
        default:
            return { status: 'error', message: null };
    }
}

// ─── Channel watchdog ─────────────────────────────────────────────────
// Catches the failure mode that silently killed the primary channel for 17 days
// (2026-07-19 → 2026-08-05): WhatsApp Web unlinked itself, OpenClaw wiped its
// stored creds, and the gateway health-monitor looped "restarting (reason:
// stopped)" every 10 minutes with nobody watching. Every proactive message in
// that window was lost. WhatsApp cannot report its own death, so the alert has
// to leave by a different road: Telegram Bot API + SMTP email (tools/alert.ts).
//
// Alerting is EDGE-TRIGGERED, and the edge lives in SQLite (settings table) —
// NOT in a module variable. That matters: the scheduler restarts (launchd,
// reboots, redeploys), and in-memory state would re-fire an alert on every
// restart. Persisted, an outage of any length yields exactly one alert.

const WD_ENABLED: boolean = config.scheduler.watchdogEnabled;
const WD_PROBE_MS: number = config.scheduler.watchdogProbeMinutes * 60 * 1000;
const WD_FAILURES: number = config.scheduler.watchdogFailuresBeforeAlert;
const WD_REMINDER_MS: number = config.scheduler.watchdogReminderHours * 60 * 60 * 1000;
// If an alert reaches NO carrier we leave the state alone so it retries, but we
// don't retry on every probe — that would hammer a broken SMTP server.
const WD_RETRY_MS = 30 * 60 * 1000;

// settings keys (SQLite `settings` table via storage.getSetting/setSetting)
const K_STATE = 'watchdog.whatsapp.state';           // 'ok' | 'down'
const K_STREAK = 'watchdog.whatsapp.fail_streak';    // consecutive failed probes
const K_FIRST_FAIL = 'watchdog.whatsapp.first_fail_at';  // ms epoch, start of outage
const K_LAST_ALERT = 'watchdog.whatsapp.last_alert_at';  // ms epoch, last DELIVERED alert
const K_LAST_TRY = 'watchdog.whatsapp.last_attempt_at';  // ms epoch, last alert ATTEMPT

const num = (key: string): number => parseInt(storage.getSetting(key, '0'), 10) || 0;

let lastProbeAt = 0; // in-memory: probe cadence only — safe to lose on restart

function humanDuration(ms: number): string {
    const mins = Math.floor(ms / 60000);
    if (mins < 1) return 'פחות מדקה';
    if (mins < 60) return `${mins} דק׳`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} שע׳ ו-${mins % 60} דק׳`;
    return `${hebrewDays(Math.floor(hrs / 24))} ו-${hrs % 24} שע׳`;
}

/** Attempt an out-of-band alert; record the attempt either way. Never throws. */
async function tryAlert(subject: string, body: string): Promise<boolean> {
    storage.setSetting(K_LAST_TRY, String(Date.now()));
    try {
        const res = await sendOutOfBandAlert(subject, body);
        const carriers = [res.telegram ? 'telegram' : null, res.email ? 'email' : null]
            .filter(Boolean).join('+') || 'none';
        console.log(`[Watchdog] alert "${subject}" → delivered via: ${carriers}`);
        if (res.delivered) storage.setSetting(K_LAST_ALERT, String(Date.now()));
        return res.delivered;
    } catch (err: any) {
        // sendOutOfBandAlert is already no-throw; this is pure belt & braces so a
        // watchdog fault can never take the scheduler's main loop down with it.
        console.error('[Watchdog] alert error —', String(err?.message || err).slice(0, 200));
        return false;
    }
}

async function runWatchdog(): Promise<void> {
    const now = Date.now();
    if (now - lastProbeAt < WD_PROBE_MS) return;
    lastProbeAt = now;

    const h = await checkWhatsAppHealth();
    const state = storage.getSetting(K_STATE, 'ok');

    // ── Healthy ────────────────────────────────────────────────────────
    if (h.ok) {
        const downSince = num(K_FIRST_FAIL) || num(K_LAST_ALERT) || now;
        storage.setSetting(K_STREAK, '0');
        storage.setSetting(K_FIRST_FAIL, '0');
        if (state === 'down') {
            // Recovery is the other edge — one message, and it closes the incident
            // even if delivery fails (we must not get stuck re-announcing recovery).
            storage.setSetting(K_STATE, 'ok');
            await tryAlert(
                '✅ Astra: WhatsApp is back',
                `✅ הוואטסאפ חזר (היה מנותק ${humanDuration(now - downSince)}). ממשיכים שם.`,
            );
            // The retry throttle belongs to one outage. Left set, a new logout within 30
            // minutes of recovering (2026-12-28 23:50) got no alert and no QR.
            storage.setSetting(K_LAST_TRY, '0');
        }
        return;
    }

    // ── Unhealthy ──────────────────────────────────────────────────────
    const streak = num(K_STREAK) + 1;
    storage.setSetting(K_STREAK, String(streak));
    if (streak === 1) storage.setSetting(K_FIRST_FAIL, String(now));

    const detail = h.probeError
        ? `probe failed: ${h.probeError}`
        : `state=${h.statusState} linked=${h.linked} connected=${h.connected} health=${h.healthState}${h.lastError ? ` lastError=${h.lastError}` : ''}`;
    console.warn(`[Watchdog] WhatsApp unhealthy (${streak}/${WD_FAILURES}) — ${detail}`);

    if (streak < WD_FAILURES) return; // debounce: ride out gateway restarts

    const downSince = num(K_FIRST_FAIL) || now;
    const downFor = humanDuration(now - downSince);

    // Already alerted for this outage → stay quiet unless reminders are enabled.
    if (state === 'down') {
        if (WD_REMINDER_MS <= 0) return;
        if (now - num(K_LAST_ALERT) < WD_REMINDER_MS) return;
        await tryAlert(
            '⚠️ Astra: WhatsApp still down',
            `⚠️ הוואטסאפ של אסטרה עדיין מנותק (${downFor}). לחיבור מחדש, לכתוב בטלגרם "שלחי QR".`,
        );
        return;
    }

    // First confirmed outage. If nothing delivered, leave state 'ok' so we retry
    // — but not before WD_RETRY_MS, so a broken carrier isn't hammered.
    if (now - num(K_LAST_TRY) < WD_RETRY_MS && num(K_LAST_TRY) > 0) return;

    const loggedOut = !h.probeError && !h.linked;
    const delivered = await tryAlert(
        '⚠️ Astra: WhatsApp channel is DOWN',
        `⚠️ ${b('הוואטסאפ של אסטרה התנתק')}\nבינתיים אפשר לכתוב לי בטלגרם (@Astra_beta_bot), וההודעות יגיעו לשם.\n` +
        (loggedOut
            ? 'לחיבור: לסרוק את ה-QR ששלחתי לטלגרם, מהטלפון של אסטרה (הגדרות ← מכשירים מקושרים). פג תוקף? לכתוב "שלחי QR".'
            : 'בדרך כלל זה חוזר לבד. אעדכן כשיחזור.'),
    );
    if (delivered) {
        storage.setSetting(K_STATE, 'down');
        console.error(`[Watchdog] 🔴 WhatsApp DOWN for ${downFor} — alert sent, going quiet until recovery.`);
        // Logged out (credentials gone) → send a login QR to Telegram right away.
        if (!h.probeError && !h.linked) await startRelink('watchdog: logged out');
    } else {
        console.error('[Watchdog] 🔴 WhatsApp DOWN but NO alert carrier worked — will retry in 30m.');
    }
}

// ─── Relink by QR on Telegram ─────────────────────────────────────────
// When WhatsApp is logged out (not merely reconnecting), the login QR is sent to the
// owner's Telegram chat and kept fresh in place; asking Astra there ("שלחי QR") gets a new
// one (see handleRelinkRequest). A QR
// login stops the WhatsApp channel first, so every start re-checks linked=false.

let relinking = false;

async function startRelink(reason: string): Promise<void> {
    if (relinking) return;
    const h = await checkWhatsAppHealth();
    if (h.probeError || h.linked) {
        console.log(`[Relink] not starting (${reason}): ${h.probeError ? `probe failed: ${h.probeError}` : 'WhatsApp is linked'}`);
        return;
    }
    relinking = true;
    console.log(`[Relink] starting (${reason})`);
    // Not awaited by the tick: a session runs for minutes and must not delay due jobs.
    void runRelinkSession()
        .then((outcome: string) => console.log(`[Relink] session ended: ${outcome}`))
        .catch((err: any) => console.error('[Relink] session error —', String(err?.message || err).slice(0, 200)))
        .finally(() => { relinking = false; });
}

/**
 * While WhatsApp is down, a new QR can be requested from the chat (on Telegram, since
 * WhatsApp is the thing that's down): assistant_utils action="whatsapp_qr" sets
 * relink.requested_at and this picks it up on the next tick. The scheduler no longer polls
 * the bot itself: OpenClaw's Telegram channel owns getUpdates, and two pollers conflict.
 */
const K_RELINK_REQUEST = 'relink.requested_at';
async function handleRelinkRequest(): Promise<void> {
    const requested = num(K_RELINK_REQUEST);
    if (!requested) return;
    storage.setSetting(K_RELINK_REQUEST, '0');
    // startRelink re-checks linked=false itself; the stored state can lag a fresh logout.
    if (Date.now() - requested > 10 * 60 * 1000) return; // stale request
    await startRelink('requested from chat');
}

// ─── Main tick ────────────────────────────────────────────────────────

let ticking = false;

async function tick(): Promise<void> {
    if (ticking) return; // never overlap
    ticking = true;
    try {
        const n = localNow();
        const schedules = storage.getEnabledSchedules();
        for (const s of schedules) {
            if (!dayMatches(s.days, n.dow)) continue;
            if (!isDue(s, n)) continue;
            if (storage.hasRunOnDate(s.id, n.dateStr)) continue;

            // Claim the day's slot FIRST (idempotency across ticks/restarts).
            if (!storage.claimScheduleRun(s.id, n.dateStr, 'running')) continue;

            // Quiet-hours policy by job:
            //  - recurring_gen: runs (mutates DB) but stays silent.
            //  - music_alarm: ALWAYS fires + notifies, even at night/Shabbat (user policy).
            //  - email_digest: the Friday 18:00 one still goes out (quiet-rules.ts).
            //  - everything else: skipped during quiet.
            //  - guest_*: night quiet applies, but Shabbat quiet is the OWNER's
            //    preference and does not gate her messages (config.guest.bypassShabbat).
            const quiet = inQuietHours(n);
            const isGuestJob = GUEST_JOBS.has(s.job);
            const bypassesQuiet = s.job === 'recurring_gen' || s.job === 'music_alarm'
                || (s.job === 'email_digest' && mailUpdateAllowed(quiet.reason, n.dow, n.hour, s.hour))
                || (isGuestJob && quiet.reason === 'shabbat' && config.guest.bypassShabbat);
            if (quiet.quiet && !bypassesQuiet) {
                storage.updateScheduleRun(s.id, n.dateStr, 'skipped_quiet', quiet.reason);
                console.log(`[Scheduler] ${s.job}: skipped (quiet: ${quiet.reason})`);
                continue;
            }

            try {
                const { status, message } = await runJob(s, n);
                let finalStatus = status;
                let via = '';
                // recurring_gen is the only job that suppresses its notification during quiet.
                const suppressNotify = quiet.quiet && s.job === 'recurring_gen';
                if (message && !suppressNotify) {
                    const result = isGuestJob
                        ? await notifyGuest(s.job, message)
                        : await notifyOwner(`Astra: ${s.job}`, message);
                    finalStatus = result.delivered && status !== 'error' ? 'sent' : 'error';
                    via = result.via;
                } else if (message && suppressNotify) {
                    finalStatus = 'skipped_quiet';
                }
                storage.updateScheduleRun(s.id, n.dateStr, finalStatus, quiet.quiet ? quiet.reason : null);
                console.log(`[Scheduler] ${s.job}: ${finalStatus}${via ? ` (via ${via})` : ''}`);
            } catch (err: any) {
                storage.updateScheduleRun(s.id, n.dateStr, 'error', err.message);
                console.error(`[Scheduler] ${s.job}: error —`, err.message);
                // A crashed job used to be silent — recorded in SQLite only, never
                // surfaced to the owner. Notify (with the same WhatsApp→OOB
                // fallback) so a broken job is never discovered by its absence.
                await notifyOwner(
                    `⚠️ Astra: ${s.job} failed`,
                    `⚠️ ההודעה הקבועה "${s.job}" נכשלה: ${String(err.message).slice(0, 150)}`,
                );
            }
        }

        // Household outbox: alerts queued by the chat tools (either person's) and the
        // household jobs above. Held during quiet hours, like every other proactive send.
        if (config.household.enabled) {
            try {
                await deliverHouseholdOutbox(n);
            } catch (err: any) {
                console.error('[Household] outbox error —', String(err?.message || err).slice(0, 200));
            }
        }

        // Watchdog last: a diagnostic probe must never delay a due briefing, and
        // its own failure must never abort the tick that carries them.
        if (WD_ENABLED) {
            try {
                await runWatchdog();
                await handleRelinkRequest();
            } catch (err: any) {
                console.error('[Watchdog] unexpected error —', String(err?.message || err).slice(0, 200));
            }
        }
    } finally {
        ticking = false;
    }
}

// ─── Household outbox ─────────────────────────────────────────────────
// The household tools never send: they queue rows with the recipient set in code, and
// this delivers them. Owner rows use notifyOwner (WhatsApp, then Telegram/email). Rows
// for the roommate go to her WhatsApp only. The owner's fallback carriers are his, so
// her messages are never re-routed, and wait while WhatsApp is down. A row that keeps failing is given up on after
// HH_MAX_ATTEMPTS ticks, and one held longer than HH_EXPIRE_HOURS (e.g. a broken
// channel over Shabbat) expires rather than arriving stale.

const HH_MAX_ATTEMPTS = 15;
const HH_EXPIRE_HOURS = 48;

async function deliverHouseholdOutbox(n: LocalNow): Promise<void> {
    if (inQuietHours(n).quiet) return;
    for (const row of household.getPendingOutbox()) {
        const ageH = (Date.now() - new Date(String(row.created_at).replace(' ', 'T') + 'Z').getTime()) / 3600000;
        if (ageH > HH_EXPIRE_HOURS) {
            household.markOutbox(row.id, 'expired');
            if (row.recipient === 'michal') {
                household.queueMessage('zvi', 'delivery_failed',
                    `⚠️ הודעה למיכל לא נשלחה כי הוואטסאפ היה מנותק (${row.kind}):\n\n${row.text}`);
            }
            console.warn(`[Household] outbox #${row.id} (${row.kind} → ${row.recipient}) expired after ${Math.round(ageH)}h`);
            continue;
        }
        let ok = false;
        let err = '';
        if (row.recipient === 'zvi') {
            const r = await notifyOwner(`Astra: household ${row.kind}`, row.text);
            ok = r.delivered;
            if (!ok) err = 'no carrier delivered';
        } else {
            const target = config.household.roommateTarget;
            if (!target) {
                household.markOutbox(row.id, 'dropped', 'HOUSEHOLD_ROOMMATE_TARGET not set');
                console.warn(`[Household] outbox #${row.id}: HOUSEHOLD_ROOMMATE_TARGET not set — dropped.`);
                continue;
            }
            // Down, or failing its latest probe: hold the row without using up attempts.
            if (storage.getSetting(K_STATE, 'ok') === 'down' || num(K_STREAK) > 0) continue;
            ok = await sendWhatsAppText(row.text, target);
            if (!ok) err = 'WhatsApp send failed';
        }
        if (ok) {
            household.markOutbox(row.id, 'sent');
            console.log(`[Household] outbox #${row.id} (${row.kind}) → ${row.recipient}: sent`);
        } else if (row.attempts + 1 >= HH_MAX_ATTEMPTS) {
            household.markOutbox(row.id, 'failed', err);
            console.error(`[Household] outbox #${row.id} (${row.kind}) → ${row.recipient}: gave up — ${err}`);
            // Tell the owner his roommate didn't get it (only her rows; his own already fell back).
            if (row.recipient === 'michal') {
                household.queueMessage('zvi', 'delivery_failed',
                    `⚠️ לא הצלחתי לשלוח למיכל הודעה (${row.kind}):\n\n${row.text}`);
            }
        } else {
            household.markOutbox(row.id, 'pending', err);
        }
    }
}

// ─── Urgent-email triage ──────────────────────────────────────────────
// On its own timer rather than in tick(): a pass can take minutes (IMAP + LLM), and
// no due briefing should wait on it. Decisions live in email-triage.ts.

/** Addresses Astra's own alert emails come from; they are not mail to report. */
function ownAddresses(): string[] {
    return [config.smtp.from, config.smtp.user, config.imapAccounts.personal?.user].filter(Boolean);
}

let triaging = false;

async function emailTriageTimer(): Promise<void> {
    if (triaging) return;
    triaging = true;
    try {
        const r = await runEmailTriagePass({
            fetchUnread: fetchUnreadEmails,
            generate: (systemInstruction: string, text: string, maxOutputTokens: number) => generateText(text, {
                model: config.emailTriage.model,
                systemInstruction,
                responseMimeType: 'application/json',
                temperature: 0,
                maxOutputTokens,
            }),
            getTriagedKeys: storage.getTriagedEmailKeys,
            record: storage.recordEmailTriage,
            getPendingAlerts: storage.getPendingEmailAlerts,
            markAlertsSent: storage.markEmailAlertsSent,
            getSetting: storage.getSetting,
            setSetting: storage.setSetting,
            notify: notifyOwner,
            quiet: () => inQuietHours(localNow()).quiet,
            holdUrgent: () => holdsUrgentMail(inQuietHours(localNow()).reason),
            now: () => new Date(),
            timezone: TZ,
            windowHours: config.emailTriage.windowHours,
            batchSize: config.emailTriage.batchSize,
            failureNoticeAfter: config.emailTriage.failureNoticeAfter,
            recordInvite: storage.recordEmailInvite,
            getPendingInvites: storage.getPendingEmailInvites,
            markInvitesAsked: storage.markEmailInvitesAsked,
            ownAddresses: ownAddresses(),
        });
        if (r.newEmails || r.alerted || r.held || r.failed || r.invites) {
            console.log(`[EmailTriage] new=${r.newEmails} classified=${r.classified} alerted=${r.alerted} held=${r.held} invites=${r.invites || 0} failed=${r.failed}`);
        }
    } catch (err: any) {
        console.error('[EmailTriage] unexpected error —', String(err?.message || err).slice(0, 200));
    } finally {
        triaging = false;
    }
}

// ─── Timed reminders ──────────────────────────────────────────────────
// On their own 20s timer, so a slow briefing never delays one. Sent at the exact time the user
// picked, quiet hours included: he asked for that hour. A failed send is retried for a day.

const REMINDER_TICK_MS = 20_000;
const REMINDER_RETRY_MS = 60_000;
const REMINDER_GIVE_UP_MS = 24 * 3600_000;
const reminderRetryAt = new Map<number, number>();
let reminding = false;

async function remindersTimer(): Promise<void> {
    if (reminding) return;
    reminding = true;
    try {
        const now: string = toLocalIso(Math.floor(Date.now() / 1000)).slice(0, 16);
        for (const r of storage.getPendingReminders(now)) {
            if ((reminderRetryAt.get(r.id) || 0) > Date.now()) continue;
            const lateMs = Date.now() - parseTimeInput(r.remind_at) * 1000;
            const late = lateMs > 10 * 60_000 ? `\n(התזכורת הייתה ל-${r.remind_at.slice(11)}${r.remind_at.slice(0, 10) === now.slice(0, 10) ? '' : `, ${shortDay(r.remind_at.slice(0, 10))}`})` : '';
            const { delivered } = await notifyOwner('Astra: reminder', `⏰ ${b(r.text)}${late}`);
            if (delivered || lateMs > REMINDER_GIVE_UP_MS) {
                storage.finishReminder(r, now, delivered);
                reminderRetryAt.delete(r.id);
                console.log(`[Reminders] #${r.id}: ${delivered ? 'sent' : 'gave up'}`);
            } else {
                reminderRetryAt.set(r.id, Date.now() + REMINDER_RETRY_MS);
            }
        }
    } catch (err: any) {
        console.error('[Reminders] error —', String(err?.message || err).slice(0, 200));
    } finally {
        reminding = false;
    }
}

// ─── Ticks in action polls (poll-actions.ts) ──────────────────────────

const POLL_TICK_MS = 15_000;
const POLL_MAX_AGE_MS = 30 * 86_400_000;
let polling = false;

async function pollActionsTimer(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
        await runPollActions({
            polls: () => storage.getVotedPolls(Date.now() - POLL_MAX_AGE_MS),
            save: storage.savePollApplied,
            now: () => Date.now(),
            notify: text => notifyOwner('Astra: poll', text),
            completeTask: async id => {
                const t = storage.getTaskById(id);
                if (!t) return 'gone';
                if (t.status === 'Completed') return 'already';
                storage.completeTask(id);
                await syncTaskToGoogle(id);
                return 'done';
            },
            reopenTask: async id => { if (storage.reopenTask(id)) await syncTaskToGoogle(id); },
            trash: trashMail,
            restore: restoreMail,
            unsubscribe,
            book: async slot => {
                if (storage.getTaskById(slot.task_id)?.status !== 'Pending') return { ok: false, reason: 'המשימה כבר סגורה' };
                const r = await bookFocusSlot(slot);
                if (r.ok) await syncTaskToGoogle(slot.task_id);
                return r;
            },
            unbook: unbookFocusSlot,
            addInvite: async id => {
                if (storage.getEmailInvite(id)?.status === 'added') return { ok: false }; // he said yes in chat
                const r = await emailInviteTools.add_invite.execute({ invite_id: id });
                if (r.status !== 'success') throw new Error(r.error);
                return { ok: true, undo: r.task_id ? { task_id: r.task_id } : { event_id: storage.getEmailInvite(id).calendar_event_id } };
            },
            removeInvite: async (id, undo) => {
                if (undo.event_id) await unbookFocusSlot(undo.event_id);
                else if (storage.getTaskById(undo.task_id)?.status === 'Pending') await taskTools.delete_task.execute({ taskId: undo.task_id });
                storage.setEmailInviteStatus(id, 'asked');
            },
        });
    } catch (err: any) {
        console.error('[Polls] error —', String(err?.message || err).slice(0, 200));
    } finally {
        polling = false;
    }
}

// ─── "Time to leave" (departures.ts) ──────────────────────────────────

const DEPARTURE_TICK_MS = 5 * 60_000;
let departing = false;

async function departuresTimer(): Promise<void> {
    if (departing) return;
    departing = true;
    try {
        await runDeparturePass({
            events: async (from, to): Promise<DepEvent[]> => {
                const res = await getCalendarClient().events.list({
                    calendarId: config.calendarId, timeZone: TZ, singleEvents: true, orderBy: 'startTime', maxResults: 50,
                    timeMin: new Date(from).toISOString(), timeMax: new Date(to).toISOString(),
                });
                return (res.data.items || []).filter((e: any) => e.start?.dateTime && e.end?.dateTime).map((e: any) => ({
                    id: e.id, title: e.summary || '', location: e.location || '',
                    start: Date.parse(e.start.dateTime), end: Date.parse(e.end.dateTime),
                }));
            },
            route: async a => {
                const r = await transitTools.plan_transit_route.execute({ ...a, max_routes: 1 });
                if (r.status === 'success') r.recommended.depart_epoch = parseTimeInput(r.recommended.depart_at);
                return r;
            },
            get: storage.getDeparture,
            save: storage.saveDeparture,
            notify: notifyOwner,
            quiet: () => inQuietHours(localNow()).quiet,
            now: () => Date.now(),
            timezone: TZ,
        });
    } catch (err: any) {
        console.error('[Departures] error —', String(err?.message || err).slice(0, 200));
    } finally {
        departing = false;
    }
}

// ─── Entry point ──────────────────────────────────────────────────────

console.log('╔══════════════════════════════════════════════════╗');
console.log('║  Astra Proactive Scheduler (deterministic)       ║');
console.log('╚══════════════════════════════════════════════════╝');
console.log(`[Scheduler] Timezone: ${TZ} | tick: ${TICK_MS / 1000}s`);
console.log(`[Scheduler] WhatsApp: ${WA_TARGET ? 'target set' : 'NO TARGET'} → ${WA_TARGET || 'NOT SET'}`);
const sList = storage.getSchedules();
console.log(`[Scheduler] ${sList.length} schedule(s): ${sList.map((s: any) => `${s.job}@${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}`).join(', ')}`);
console.log(
    WD_ENABLED
        ? `[Watchdog] enabled | probe ${config.scheduler.watchdogProbeMinutes}m | alert after ${WD_FAILURES} failures | ` +
          `reminders ${WD_REMINDER_MS > 0 ? `every ${config.scheduler.watchdogReminderHours}h` : 'off (one alert per outage)'} | ` +
          `carriers: telegram=${config.telegram.botToken && config.telegram.ownerChatId ? 'ready' : 'NOT SET'}, ` +
          `email=${config.alertEmail && (config.smtp.password || config.imapAccounts.personal.password) ? 'ready' : 'NOT SET'}`
        : '[Watchdog] disabled (SCHEDULER_WATCHDOG=false)',
);

console.log(
    config.emailTriage.enabled
        ? `[EmailTriage] enabled | every ${config.emailTriage.pollMinutes}m | model ${config.emailTriage.model} | ` +
          `accounts: ${connectedEmailAccounts().join(', ') || 'NONE CONFIGURED'}`
        : '[EmailTriage] disabled (EMAIL_TRIAGE_ENABLED is not true)',
);

console.log(
    config.household.enabled
        ? `[Household] enabled | roommate target: ${config.household.roommateTarget ? 'set' : 'NOT SET'} | ` +
          `balance alert > ${config.household.balanceAlertThreshold} | approval > ${config.household.approvalThreshold}`
        : '[Household] disabled (HOUSEHOLD_ENABLED is not true)',
);

void tick();
setInterval(() => { void tick(); }, TICK_MS);
void remindersTimer();
setInterval(() => { void remindersTimer(); }, REMINDER_TICK_MS);
void pollActionsTimer();
setInterval(() => { void pollActionsTimer(); }, POLL_TICK_MS);
if (config.googleMapsApiKey && config.homeAddress) {
    void departuresTimer();
    setInterval(() => { void departuresTimer(); }, DEPARTURE_TICK_MS);
}
console.log(`[Departures] ${config.googleMapsApiKey && config.homeAddress ? 'enabled' : 'disabled (needs GOOGLE_MAPS_API_KEY and HOME_ADDRESS)'}`);
if (config.emailTriage.enabled) {
    void emailTriageTimer();
    setInterval(() => { void emailTriageTimer(); }, config.emailTriage.pollMinutes * 60 * 1000);
}
