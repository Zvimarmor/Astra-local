/**
 * Hebrew formatting for every message the scheduler sends.
 *
 * SHORT ON PURPOSE (2026-12-29, the owner's request: "short, clear and focused"). A scheduled
 * message answers "what do I need to know now" and fits one phone screen: at most a few items,
 * and a count of what was left out, so a cut list never looks complete. The full lists are one
 * question away in chat. Don't grow these back into reports.
 *
 * PURE: no SQLite, no network. Plain rows in, strings out (scripts/test-messages.js).
 *
 * BIDI: a line must not BEGIN with an LTR token, or WhatsApp flips the bullet to the wrong side.
 */

/** WhatsApp bold (single asterisks — NOT markdown's double). */
export const b = (s: string) => `*${s}*`;

export const NIS = (n: number) => `${Math.round(n)} ₪`;

export function signedNIS(n: number): string {
    return `${n >= 0 ? '+' : '-'}${NIS(Math.abs(n))}`;
}

/** Cut at a word, so a long title takes one line. */
export function clip(s: string, max = 60): string {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    if (t.length <= max) return t;
    const cut = t.slice(0, max - 1);
    return `${(cut.lastIndexOf(' ') > max / 2 ? cut.slice(0, cut.lastIndexOf(' ')) : cut).trim()}…`;
}

export function daysBetween(fromDateStr: string, toDateStr: string): number {
    return Math.round((Date.parse(`${toDateStr}T12:00:00Z`) - Date.parse(`${fromDateStr}T12:00:00Z`)) / 86400000);
}

export function hebrewDays(n: number): string {
    if (n <= 0) return 'היום';
    if (n === 1) return 'יום אחד';
    if (n === 2) return 'יומיים';
    return `${n} ימים`;
}

/** "יום ד׳ 30.12" */
export function shortDay(dateStr: string): string {
    const d = new Date(`${dateStr}T12:00:00Z`);
    const wd = d.getUTCDay();
    return `${wd === 6 ? 'שבת' : `יום ${'אבגדהו'[wd]}׳`} ${d.getUTCDate()}.${d.getUTCMonth() + 1}`;
}

export function hebrewMonth(dateStr: string): string {
    return new Date(`${dateStr}T12:00:00Z`).toLocaleDateString('he-IL', { month: 'long', timeZone: 'UTC' });
}

const more = (n: number, what: string) => (n === 1 ? `ועוד אחת ${what}` : `ועוד ${n} ${what}`);

// ─── Rows ─────────────────────────────────────────────────────────────

export interface TaskLike {
    id: string;
    title: string;
    priority: string;
    /** Hard external deadline. The only thing that may be shown as missed. */
    deadline?: string | null;
    planned_date?: string | null;
    state?: string | null;
    rollover_count?: number | null;
}

/** Rolled this many times = avoided, worth a mention. */
export const CHRONIC_ROLLOVER_THRESHOLD = 3;

export interface EventLike { title: string; start: string; all_day: boolean }

function eventTime(iso: string, tz: string): string {
    return new Date(iso).toLocaleTimeString('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit' });
}

/** One line per event, all-day ones first. null = the calendar could not be read. */
function agendaLines(events: EventLike[] | null, tz: string): string[] {
    if (!events) return ['⚠️ לא הצלחתי לקרוא את היומן, כדאי להציץ בו.'];
    // Some clients save all-day events as 00:00; showing that hour would look like a night meeting.
    const allDay = (e: EventLike) => e.all_day || eventTime(e.start, tz) === '00:00';
    return [
        ...events.filter(allDay).map(e => `• ${clip(e.title)} (כל היום)`),
        ...events.filter(e => !allDay(e)).sort((a, z) => Date.parse(a.start) - Date.parse(z.start)).map(e => `• ${eventTime(e.start, tz)} ${clip(e.title)}`),
    ];
}

function deadlineNote(t: TaskLike, today: string): string {
    if (!t.deadline) return '';
    const d = daysBetween(today, t.deadline);
    if (d < 0) return ` 🔴 הדד-ליין עבר לפני ${hebrewDays(-d)}`;
    if (d === 0) return ' 📌 דד-ליין היום';
    if (d === 1) return ' 📌 דד-ליין מחר';
    return d <= 7 ? ` 📌 עד ${shortDay(t.deadline)}` : '';
}

// ─── Messages ─────────────────────────────────────────────────────────

export const TOP_TASKS = 3;

export const POLL_TASKS = 6;

/** The tasks for the morning poll: missed and same-day deadlines first, then the most important. */
export function pollTasks(ranked: TaskLike[], today: string): TaskLike[] {
    const open = ranked.filter(t => t.state !== 'waiting' && !(t.planned_date && t.planned_date > today && !(t.deadline && t.deadline <= today)));
    const must = open.filter(t => t.deadline && t.deadline <= today);
    return [...must, ...open.filter(t => !must.includes(t))].slice(0, POLL_TASKS);
}
export const pollTaskLabel = (t: TaskLike, today: string) => `${clip(t.title, 65)}${deadlineNote(t, today)}`;

/** The same tasks as text, for when the poll can't be sent. */
export const taskListMessage = (tasks: TaskLike[], today: string) =>
    compose([`🎯 ${b('המשימות של היום')}`, ...tasks.map(t => `• ${pollTaskLabel(t, today)}`)]);

/**
 * The morning message: the day's events and the three tasks that matter most.
 * `ranked` = open tasks, most important first (tools/task-queue.ts). Missed and same-day
 * deadlines always show, even past the limit of three. With `tasksInPoll` the tasks are left out:
 * they arrive right after it as a poll to tick.
 */
export function morningMessage(d: { name: string; date: string; tz: string; info: string[]; events: EventLike[] | null; ranked: TaskLike[]; tasksInPoll?: boolean }): string {
    const open = d.ranked.filter(t => t.state !== 'waiting');
    const must = open.filter(t => t.deadline && t.deadline <= d.date);
    const others = open.filter(t => !must.includes(t) && !(t.planned_date && t.planned_date > d.date));
    const top = [...must, ...others.slice(0, Math.max(0, TOP_TASKS - must.length))];
    const left = open.length - top.length;

    const L = [`☀️ ${b(`בוקר טוב ${d.name}`)} · ${shortDay(d.date)}`, ...d.info, ''];
    const agenda = agendaLines(d.events, d.tz);
    L.push(...(agenda.length ? [`📅 ${b('ביומן')}`, ...agenda] : ['📅 היומן פנוי היום']), '');
    if (d.tasksInPoll) return compose(L);
    if (top.length) {
        L.push(`🎯 ${b('הכי חשוב היום')}`, ...top.map(t => `• ${clip(t.title)}${deadlineNote(t, d.date)}`));
        if (left > 0) L.push(more(left, left === 1 ? 'פתוחה' : 'פתוחות'));
    } else {
        L.push('🎯 אין משימות להיום');
    }
    return compose(L);
}

/** Tomorrow at a glance. The job is off; kept short in case it is ever turned on again. */
export function eveningMessage(d: { tomorrow: string; tz: string; events: EventLike[] | null; tasks: TaskLike[] }): string {
    const due = d.tasks.filter(t => t.deadline === d.tomorrow);
    const agenda = agendaLines(d.events, d.tz);
    return compose([`🌙 ${b('מחר')} · ${shortDay(d.tomorrow)}`, ...(agenda.length ? agenda : ['היומן פנוי']), ...due.map(t => `📌 ${clip(t.title)}`)]);
}

export function deadlineMessage(tasks: TaskLike[], today: string): string | null {
    const due = tasks.filter(t => t.deadline && t.deadline <= today);
    return due.length ? compose([`📌 ${b('דד-ליינים')}`, ...due.map(t => `• ${clip(t.title)}${deadlineNote(t, today)}`)]) : null;
}

export function staleMessage(stale: TaskLike[]): string | null {
    if (!stale.length) return null;
    const L = [`🧹 ${b('מחכות כבר 3 שבועות')}`, ...stale.slice(0, 5).map(t => `• ${clip(t.title)}`)];
    if (stale.length > 5) L.push(more(stale.length - 5, stale.length === 6 ? 'נוספת' : 'נוספות'));
    return compose([...L, '', 'למחוק, או לקבוע להן יום?']);
}

export interface HabitWeek { name: string; frequency: string; days: number }

export function weeklyMessage(d: { today: string; completed: number; tasks: TaskLike[]; habits: HabitWeek[]; spent: number }): string {
    const L = [`📈 ${b('השבוע שלך')}`, `✅ ${d.completed} משימות הושלמו · ${d.tasks.length} פתוחות`];
    const active = d.habits.filter(h => h.days > 0);
    if (active.length) L.push(`🔁 ${active.map(h => (h.frequency === 'daily' ? `${h.name} ${h.days}/7` : `${h.name} ✓`)).join(' · ')}`);
    if (d.spent > 0) L.push(`💸 הוצאות: ${NIS(d.spent)}`);

    const soon = d.tasks.filter(t => t.deadline && daysBetween(d.today, t.deadline) <= 7).sort((a, z) => a.deadline!.localeCompare(z.deadline!));
    if (soon.length) L.push('', `📌 ${b('דד-ליינים השבוע')}`, ...soon.slice(0, 5).map(t => `• ${clip(t.title, 50)}${deadlineNote(t, d.today)}`));
    const chronic = d.tasks.filter(t => (t.rollover_count || 0) >= CHRONIC_ROLLOVER_THRESHOLD)
        .sort((a, z) => (z.rollover_count || 0) - (a.rollover_count || 0));
    if (chronic.length) L.push('', `⏳ ${b('נדחות שוב ושוב')}`, ...chronic.slice(0, 3).map(t => `• ${clip(t.title, 50)} (${t.rollover_count} פעמים)`));
    return compose(L);
}

export interface AlertLike { category: string; alert: string; spent: number; limit: number; percent: number }

export function budgetMessage(alerts: AlertLike[]): string | null {
    if (!alerts.length) return null;
    return compose([`💰 ${b('תקציב')}`, ...alerts.map(a => (a.alert === 'over'
        ? `🔴 ${a.category}: חריגה של ${NIS(a.spent - a.limit)}`
        : `🟡 ${a.category}: נשארו ${NIS(a.limit - a.spent)} מתוך ${NIS(a.limit)}`))]);
}

export function monthlyMoneyMessage(d: { date: string; income: number; expenses: number; categories: { category: string; total: number }[]; alerts: AlertLike[] }): string {
    const L = [`💰 ${b(`הכספים של ${hebrewMonth(d.date)}`)}`, `נכנס ${NIS(d.income)} · יצא ${NIS(d.expenses)} · מאזן ${signedNIS(d.income - d.expenses)}`];
    if (d.categories.length) L.push(`הכי הרבה: ${d.categories.slice(0, 3).map(c => `${c.category} ${NIS(c.total)}`).join(', ')}`);
    const over = d.alerts.filter(a => a.alert === 'over');
    if (over.length) L.push(`🔴 חריגה מהתקציב: ${over.map(a => a.category).join(', ')}`);
    return compose(L);
}

/** Drops blank lines that collected at the seams between optional sections. */
export function compose(lines: string[]): string {
    const out: string[] = [];
    for (const l of lines) {
        if (l === '' && (out.length === 0 || out[out.length - 1] === '')) continue;
        out.push(l);
    }
    while (out.length && out[out.length - 1] === '') out.pop();
    return out.join('\n');
}
