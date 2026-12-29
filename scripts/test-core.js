#!/usr/bin/env node
/**
 * Regression tests for the 2026-12-29 code scan: tasks, projects, recurring templates,
 * habits, month windows, saved facts, day planning. Throwaway DB, fake calendar, no
 * network, nothing sent.   npm run build && npm run test:core
 */
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-core-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.GOOGLE_TASKS_TOKEN_PATH = path.join(tmp, 'none.json'); // Google mirror off
process.env.TZ = 'Asia/Jerusalem';
const dist = (f) => path.join(__dirname, '..', 'dist', f);
let events = []; const inserted = [];
const authPath = require.resolve(dist('google-auth.js'));
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: {
    getCalendarClient: () => ({ events: {
        list: async () => ({ data: { items: events } }),
        insert: async (r) => { inserted.push(r.requestBody); return { data: { id: 'x', ...r.requestBody } }; },
    } }),
} };
const log = console.log; console.log = () => {};
const s = require(dist('storage.js'));
const { taskTools: T } = require(dist('tasks.js'));
const { projectTools: P } = require(dist('projects.js'));
const { memoryTools: M } = require(dist('memory.js'));
const { plannerTools } = require(dist('planner.js'));
const Database = require('better-sqlite3');
const raw = new Database(process.env.DB_PATH);
console.log = log;
let pass = 0, fail = 0;
const ok = (c, n, g) => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${g !== undefined ? ` — got ${JSON.stringify(g)}` : ''}`); } };
const titles = () => s.getPendingTasks('all').map(t => t.title);

(async () => {
    console.log('tasks');
    await T.add_task.execute({ title: 'לקנות חלב' });
    await T.add_task.execute({ title: 'לקנות מתנה' });
    let r = await T.delete_task.execute({ taskId: 'לקנות' });
    ok(r.status === 'ambiguous' && r.candidates.length === 2 && titles().length === 2, 'ambiguous delete removes nothing', r);
    r = await T.complete_task.execute({ taskId: 'לקנות' });
    ok(r.status === 'ambiguous' && titles().length === 2, 'ambiguous complete changes nothing', r);
    r = await T.delete_task.execute({ taskId: '' });
    ok(r.status === 'error' && titles().length === 2, 'empty reference deletes nothing', r);
    r = await T.delete_task.execute({ taskId: 'מתנה' });
    ok(r.status === 'success' && titles().join() === 'לקנות חלב', 'unique title deletes that one', r);
    r = await T.add_task.execute({ title: 'חדש' });
    ok(r.taskId === 'T3', 'id of a deleted task is not reused', r.taskId);
    ok((await T.complete_task.execute({ taskId: 't3' })).status === 'success', 'complete by id');
    ok((await T.delete_task.execute({ taskId: 'חדש' })).status === 'error', 'completed task not deletable by title');
    r = await T.add_task.execute({ title: 'x', planned_date: '2026-02-31' });
    ok(r.status === 'error' && !titles().includes('x'), 'impossible date refused, not dropped', r);
    r = await T.update_task.execute({ taskId: 'T1', deadline: 'next Friday' });
    ok(r.status === 'error', 'unreadable deadline refused', r);
    await T.wait_task.execute({ taskId: 'T1', waiting_on: 'דנה' });
    await T.wait_task.execute({ taskId: 'T1', waiting_on: 'clear' });
    ok(s.getTask('T1').state === 'inbox', 'un-parked undated task returns to the inbox', s.getTask('T1').state);

    console.log('\nprojects');
    await P.add_project.execute({ name: 'מבחן א' }); await P.add_project.execute({ name: 'מבחן ב' });
    ok((await P.delete_project.execute({ project: 'מבחן' })).status === 'error' && s.getProjects().length === 2, 'ambiguous project delete refused');
    ok((await P.delete_project.execute({ project: 'מבחן ב' })).status === 'success', 'exact name deletes');
    ok((await P.add_project.execute({ name: 'y', target_date: 'soon' })).status === 'error', 'bad target date refused');

    console.log('\nrecurring');
    const due = s.isRecurringDueOn;
    const m31 = { frequency: 'monthly', day_of_week: null, day_of_month: 31 };
    ok(due(m31, '2027-02-28') && due(m31, '2027-04-30') && !due(m31, '2027-01-30') && due(m31, '2027-01-31'), 'day 31 falls on the last day of short months');
    ok(due({ frequency: 'weekly', day_of_week: 0, day_of_month: null }, '2027-01-03'), 'weekly by weekday');
    s.addRecurringTask('יומי', 'medium', 'daily');
    ok(s.generateDueRecurringTasks() === 1 && s.generateDueRecurringTasks() === 0, 'generated once a day');
    raw.prepare('UPDATE recurring_tasks SET last_generated_date = ?').run(s.dateOffsetStr(-1));
    ok(s.generateDueRecurringTasks() === 0 && titles().filter(x => x === 'יומי').length === 1, 'no second copy while the first is open');
    const yday = new Date(`${s.dateOffsetStr(-1)}T12:00:00Z`).getUTCDay();
    s.addRecurringTask('שבועי חדש', 'medium', 'weekly', yday);
    ok(s.generateDueRecurringTasks() === 0, 'a new template is not back-filled');
    raw.prepare("UPDATE recurring_tasks SET created_at = ? WHERE title = 'שבועי חדש'").run(s.dateOffsetStr(-30));
    ok(s.generateDueRecurringTasks() === 1, 'a missed day is caught up');

    console.log('\nhabits, money, memory');
    s.addHabit('Run', 'daily'); s.logHabit('run'); const h1 = s.getHabitsWithStreaks()[0];
    s.addHabit('Run', 'weekly'); const h2 = s.getHabitsWithStreaks()[0];
    ok(h1.streak === 1 && h2.id === h1.id && h2.frequency === 'weekly' && h2.done_today, 'changing frequency keeps the history', h2);
    const [y, mo] = s.todayStr().split('-').map(Number);
    const prevLast = new Date(Date.UTC(y, mo - 1, 0)).toISOString().slice(0, 10);
    raw.prepare('INSERT INTO expenses (amount, category, description, date) VALUES (100, ?, ?, ?)').run('food', 'old', prevLast);
    s.addExpense(7, 'food', 'new'); s.setBudget('food', 50);
    ok(s.getExpenseSummary('month').total === 7 && s.getFinancialOverview('month').total_expenses === 7, "last month's final day is not counted", s.getExpenseSummary('month'));
    ok(s.checkBudgetAlerts()[0].spent === 7, 'budget uses this month only');
    await M.propose_new_fact.execute({ proposed_fact: 'אוהב קפה' });
    r = await M.approve_fact.execute({ approved: true });
    let l = await M.list_facts.execute();
    ok(r.status === 'saved' && l.count === 1 && l.facts[0].fact === 'אוהב קפה', 'approved fact is saved and readable', l);
    await M.forget_fact.execute({ id: l.facts[0].id });
    ok((await M.list_facts.execute()).count === 0, 'forget');

    console.log('\nplanning');
    const D = s.dateOffsetStr(2), N = s.dateOffsetStr(3), B = s.dateOffsetStr(1);
    await T.add_task.execute({ title: 'משימה לתכנון', planned_date: D, estimated_minutes: 60 });
    events = [
        { summary: 'לילה', start: { dateTime: `${B}T23:00:00+02:00` }, end: { dateTime: `${D}T10:00:00+02:00` } },
        { summary: 'מסיבה', start: { dateTime: `${D}T20:00:00+02:00` }, end: { dateTime: `${N}T01:00:00+02:00` } },
    ];
    r = await plannerTools.plan_day.execute({ date: D, write_to_calendar: true });
    ok(r.status === 'success' && r.free_minutes === 600, 'events crossing midnight block their hours', r.free_minutes ?? r);
    const mine = inserted.filter(e => /משימה לתכנון/.test(e.summary));
    ok(mine.length === 1, 'task booked once', inserted.length);
    events.push(...inserted.map(e => ({ ...e, start: { dateTime: `${e.start.dateTime}+02:00` }, end: { dateTime: `${e.end.dateTime}+02:00` } })));
    await plannerTools.plan_day.execute({ date: D, write_to_calendar: true });
    ok(inserted.filter(e => /משימה לתכנון/.test(e.summary)).length === 1, 're-planning does not book it twice');
    ok((await plannerTools.plan_day.execute({ date: s.dateOffsetStr(-1) })).status === 'error', 'past day refused');

    console.log(`\n${pass} passed, ${fail} failed`);
    raw.close(); fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
