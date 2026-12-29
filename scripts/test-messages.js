#!/usr/bin/env node
/**
 * Scheduled messages, reminders, "time to leave", calendar edits, email deadlines and the
 * habits poll. Throwaway DB, fake calendar and routes, nothing sent.
 *   npm run build:all && npm run test:messages
 */
const crypto = require('crypto'); const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-msg-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
process.env.GOOGLE_TASKS_TOKEN_PATH = path.join(tmp, 'none.json');
const dist = f => path.join(__dirname, '..', 'dist', f), svc = f => path.join(__dirname, '..', 'dist-services', f);
let cal = []; let lastList, lastPatch;
const authPath = require.resolve(dist('google-auth.js'));
require.cache[authPath] = { id: authPath, filename: authPath, loaded: true, exports: { getCalendarClient: () => ({ events: {
    list: async r => { lastList = r; return { data: { items: cal } }; },
    patch: async r => { lastPatch = r; return { data: { ...cal.find(e => e.id === r.eventId), ...r.requestBody } }; },
} }) } };
const log = console.log; console.log = () => {};
const s = require(dist('storage.js')); const { reminderTools: R, resolveRemindAt } = require(dist('reminders.js'));
const { calendarTools: C } = require(dist('calendar.js')); const { emailInviteTools: I } = require(dist('email-invites.js'));
const H = require(dist('habit-poll.js')); const F = require(svc('report-format.js'));
const { runDeparturePass, isPlace } = require(svc('departures.js')); const D = require(svc('day-info.js')); const T = require(svc('email-triage.js'));
const { toLocalIso } = require(dist('local-time.js'));
console.log = log;
let pass = 0, fail = 0;
const ok = (c, n, g) => { if (c) { pass++; log(`  ✓ ${n}`); } else { fail++; log(`  ✗ ${n}${g !== undefined ? ` — got ${JSON.stringify(g)}` : ''}`); } };
const today = s.todayStr();

(async () => {
    log('messages');
    const task = (title, x = {}) => ({ id: 'T1', title, priority: 'medium', ...x });
    const base = { name: 'צבי', date: '2026-12-30', tz: 'Asia/Jerusalem', info: ['🌧️ 7–12 מעלות'], events: [] };
    let m = F.morningMessage({ ...base, ranked: Array.from({ length: 12 }, (_, i) => task(`משימה ${i}`)) });
    ok((m.match(/• משימה/g) || []).length === 3 && m.includes('ועוד 9 פתוחות') && m.split('\n').length <= 12, 'three tasks and a count of the rest', m);
    ok(m.startsWith('☀️ *בוקר טוב צבי* · יום ד׳ 30.12'), 'header', m.split('\n')[0]);
    m = F.morningMessage({ ...base, events: null, ranked: Array.from({ length: 5 }, (_, i) => task(`דחוף ${i}`, { deadline: '2026-12-29' })) });
    ok((m.match(/הדד-ליין עבר/g) || []).length === 5 && m.includes('לא הצלחתי לקרוא את היומן'), 'missed deadlines are never cut; a calendar failure is said', m);
    m = F.morningMessage({ ...base, ranked: [task('מחר', { planned_date: '2026-12-31' }), task('ממתין', { state: 'waiting' })] });
    ok(m.includes('אין משימות להיום') && !m.includes('ממתין'), 'future and waiting tasks are not today', m);
    ok(F.clip('א'.repeat(100)).length === 60, 'long titles are cut');
    ok(F.mailMessage([], []) === null && F.mailMessage([], ['האוניברסיטה']).includes('לא הצלחתי'), 'mail: silent when empty, says when a box failed');
    ok(F.staleMessage(Array.from({ length: 7 }, () => task('x'))).includes('ועוד 2'), 'stale list is capped');

    log('\nweather and Shabbat');
    ok(D.weatherLine({ daily: { temperature_2m_min: [7], temperature_2m_max: [12.2], precipitation_probability_max: [78], weather_code: [61] } }) === '🌧️ 7–12 מעלות, 78% סיכוי לגשם', 'weather line');
    ok(D.weatherLine({}) === null, 'bad weather data gives no line');
    const heb = { items: [{ category: 'candles', date: '2027-01-01T16:06:00+02:00' }, { category: 'havdalah', date: '2027-01-02T17:22:00+02:00' }] };
    ok(D.shabbatLine(heb, '2027-01-01') === '🕯️ כניסת שבת 16:06 · יציאה 17:22' && D.shabbatLine(heb, '2026-12-31') === null, 'Shabbat line only on the day', D.shabbatLine(heb, '2027-01-01'));

    log('\nreminders');
    const now = toLocalIso(Math.floor(Date.now() / 1000)).slice(0, 16);
    ok(/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(resolveRemindAt('18:00')) && resolveRemindAt('18:00') > now, 'HH:MM is the next time it comes round');
    ok(resolveRemindAt('2026-02-31T10:00') === null && resolveRemindAt('25:00') === null && resolveRemindAt('soon') === null, 'bad times refused');
    ok((await R.set_reminder.execute({ title: 'x', remind_at: '2020-01-01T10:00' })).status === 'error', 'past time refused');
    let r = await R.set_reminder.execute({ title: 'להתקשר לאמא', in_minutes: 30 });
    ok(r.status === 'success' && s.getPendingReminders(now).length === 0 && s.getPendingReminders().length === 1, 'set, and not due yet', r);
    ok((await R.cancel_reminder.execute({ reminder_id: r.reminder_id })).status === 'success' && s.getPendingReminders().length === 0, 'cancel');
    s.addReminder('כדור', '2026-03-26T08:00', 'daily'); let rem = s.getPendingReminders()[0];
    s.finishReminder(rem, '2026-03-28T09:00', true);
    ok(s.getPendingReminders()[0].remind_at === '2026-03-29T08:00', 'daily keeps its hour across DST and skips missed days', s.getPendingReminders()[0]);

    log('\ntime to leave');
    ok(isPlace('רחוב הדוגמה 1, ירושלים') && !isPlace('https://meet.google.com/x') && !isPlace('גג') && !isPlace('Zoom'), 'links and vague places are skipped');
    const MIN = 60000, t0 = Date.parse('2026-12-30T12:00:00Z'); let clock = t0, quiet = false, routes = [], sent = [];
    let evs = [{ id: 'a', title: 'אימון', location: 'רחוב הדוגמה 1, ירושלים', start: t0 + 120 * MIN, end: t0 + 180 * MIN }];
    const deps = { events: async () => evs, get: s.getDeparture, save: s.saveDeparture, quiet: () => quiet, now: () => clock, timezone: 'Asia/Jerusalem',
        notify: async (_s, text) => { sent.push(text); return { delivered: true }; },
        route: async a => { routes.push(a); return { status: 'success', recommended: { depart_epoch: (t0 + 80 * MIN) / 1000, duration_minutes: 35, lines: ['🚌 אוטובוס 71'] } }; } };
    await runDeparturePass(deps); await runDeparturePass(deps);
    ok(routes.length === 1 && sent.length === 0, 'one route lookup, nothing sent early');
    clock = t0 + 66 * MIN; await runDeparturePass(deps); await runDeparturePass(deps);
    ok(sent.length === 1 && sent[0].startsWith('🚪 *לצאת ב-15:20* לאימון (16:00)') && sent[0].includes('אוטובוס 71'), 'sent once, 15 minutes before leaving', sent);
    evs = [{ ...evs[0], start: t0 + 240 * MIN, end: t0 + 300 * MIN }]; clock = t0 + 100 * MIN; await runDeparturePass(deps);
    ok(routes.length === 2, 'a moved event gets a new route');
    sent = []; evs = [{ id: 'p', title: 'הרצאה', location: 'קמפוס הדוגמה', start: clock - 60 * MIN, end: clock + 30 * MIN }, { id: 'q', title: 'פגישה', location: 'קמפוס הדוגמה', start: clock + 60 * MIN, end: clock + 90 * MIN }, { id: 'z', title: 'ערב', location: 'כיכר הדוגמה 1', start: clock + 150 * MIN, end: clock + 200 * MIN }];
    await runDeparturePass(deps);
    ok(s.getDeparture(`q@${evs[1].start}@קמפוס הדוגמה`).status === 'skipped' && routes[2].origin === 'קמפוס הדוגמה', 'same place is skipped; the next trip starts there', routes[2]);
    evs = [{ id: 'f', title: 'x', location: 'כתובת לא קיימת', start: clock + 60 * MIN, end: clock + 90 * MIN }];
    let calls = 0; const bad = st => ({ ...deps, route: async () => { calls++; return { status: 'error', error: 'x', google_status: st }; } });
    await runDeparturePass(bad('OVER_QUERY_LIMIT')); await runDeparturePass(bad('NOT_FOUND')); await runDeparturePass(bad('NOT_FOUND'));
    ok(calls === 2, 'a temporary failure is retried, an unknown address is not', calls);

    log('\ncalendar');
    cal = [{ id: 'e1', summary: 'פגישה עם רוני', start: { dateTime: '2027-01-05T14:00:00+02:00' }, end: { dateTime: '2027-01-05T15:30:00+02:00' } }, { id: 'e2', summary: 'פגישה עם דנה', start: { date: '2027-01-06' }, end: { date: '2027-01-07' } }];
    r = await C.update_calendar_event.execute({ eventId: 'רוני', startDateTime: '2027-01-05T16:00:00' });
    ok(r.status === 'success' && lastPatch.requestBody.start.dateTime === '2027-01-05T16:00:00' && lastPatch.requestBody.end.dateTime === '2027-01-05T17:30:00', 'moving keeps the length', lastPatch && lastPatch.requestBody);
    lastPatch = null;
    ok((await C.update_calendar_event.execute({ eventId: 'פגישה', startDateTime: '2027-01-05T16:00:00' })).status === 'ambiguous' && !lastPatch, 'ambiguous title changes nothing');
    ok((await C.update_calendar_event.execute({ eventId: 'e1', startDateTime: 'later' })).status === 'error' && (await C.update_calendar_event.execute({ eventId: 'e1', endDateTime: '2027-01-05T13:00:00' })).status === 'error' && !lastPatch, 'bad times refused');
    await C.update_calendar_event.execute({ eventId: 'e1', summary: 'חדש' });
    ok(JSON.stringify(lastPatch.requestBody) === '{"summary":"חדש"}', 'only the given field changes');
    await C.list_calendar_events.execute({ from: '2027-01-03', to: '2027-01-09' });
    ok(lastList.timeMin === '2027-01-02T22:00:00.000Z' && lastList.timeMax === '2027-01-09T22:00:00.000Z', 'date range covers whole Israeli days', lastList);

    log('\nemail deadlines');
    const p = T.parseClassifications(JSON.stringify([{ id: 0, needs_action: false, event_soon: false, deadline: { title: 'להגיש מועמדות למלגה', date: s.dateOffsetStr(20), start: '' } }]), 1).get(0);
    ok(p.deadline && p.deadline.title === 'להגיש מועמדות למלגה' && !p.invitation, 'deadline parsed');
    s.recordEmailInvite({ account: 'u', message_key: 'k#deadline', sender: 'מזכירות <a@b.c>', subject: 'מלגה', title: p.deadline.title, event_date: p.deadline.date, start_time: null, end_time: null, location: null, kind: 'deadline' });
    s.recordEmailInvite({ account: 'u', message_key: 'k2', sender: 's', subject: 's', title: 'הרצאה', event_date: s.dateOffsetStr(3), start_time: '12:00', end_time: null, location: 'אולם 1' });
    const pend = s.getPendingEmailInvites(today), q = T.formatInviteQuestion(pend);
    ok(q.includes('📅 1. הרצאה') && q.includes('📌 2. להגיש') && q.split('\n').length === 4, 'one short question for both', q);
    s.markEmailInvitesAsked(pend.map(x => x.id));
    r = await I.add_invite.execute({ invite_id: pend[1].id });
    const added = s.getPendingTasks('all').find(t => t.title === p.deadline.title);
    ok(r.status === 'success' && added && added.deadline === p.deadline.date, 'yes → a task with that deadline', r);
    ok(s.getToldEmailKeys('u', ['k', 'k2', 'other']).size === 2, 'the 17:00 mail message leaves these out');

    log('\nhabits poll');
    s.addHabit('מדיטציה', 'daily'); s.addHabit('לכתוב ביומן', 'daily'); s.addHabit('ריצה ארוכה', 'weekly');
    ok(s.getHabitsForPoll().length === 3, 'poll offers all three');
    const secret = crypto.randomBytes(32), pollId = '3EB0ABC', me = '972500000001@s.whatsapp.net', him = '972500000002@s.whatsapp.net';
    const self = { jid: '972500000001:7@s.whatsapp.net', lid: '111:7@lid' };
    const poll = { key: { id: pollId, fromMe: true, remoteJid: him }, message: { messageContextInfo: { messageSecret: secret }, pollCreationMessageV3: { name: `${H.HABIT_POLL_PREFIX} · יום ד׳`, options: s.getHabitsForPoll().map(optionName => ({ optionName })) } } };
    ok(H.onWhatsAppMessage(poll, self) === true, 'own poll registered');
    // Encrypt the way a WhatsApp phone does (mirrors Baileys' decryptPollVote).
    const hm = (d, k) => crypto.createHmac('sha256', k).update(d).digest();
    const vote = (names, creator = me, voter = him, key = { remoteJid: him }) => {
        const k = hm(Buffer.concat([Buffer.from(pollId + creator + voter + 'Poll Vote'), Buffer.from([1])]), hm(secret, Buffer.alloc(32)));
        const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv); c.setAAD(Buffer.from(`${pollId}\0${voter}`));
        const plain = Buffer.concat(names.map(n => Buffer.concat([Buffer.from([0x0a, 32]), crypto.createHash('sha256').update(n).digest()])));
        const body = Buffer.concat([c.update(plain), c.final()]);
        return { key: { id: 'v', fromMe: false, ...key }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: pollId }, vote: { encPayload: Buffer.concat([body, c.getAuthTag()]), encIv: iv } } } };
    };
    const done = () => s.getHabitDays(1).filter(h => h.days).map(h => h.name).join();
    H.onWhatsAppMessage(vote(['מדיטציה', 'ריצה ארוכה']), self);
    ok(done() === 'מדיטציה,ריצה ארוכה', 'ticks are logged', done());
    H.onWhatsAppMessage(vote(['מדיטציה'], '111@lid', '222@lid', { remoteJid: '222@lid', remoteJidAlt: him }), self);
    ok(done() === 'מדיטציה', 'an un-tick removes it; private (LID) ids work too', done());
    s.logHabit('לכתוב ביומן'); H.onWhatsAppMessage(vote([]), self);
    ok(done() === 'לכתוב ביומן', 'clearing the poll keeps what was logged in chat', done());
    ok(H.onWhatsAppMessage({ key: {}, message: { conversation: 'היי' } }, self) === false, 'ordinary messages pass through');
    ok(H.onWhatsAppMessage({ key: { fromMe: false, remoteJid: him }, message: poll.message }, self) === false, "someone else's poll is ignored");
    // The real library must be able to read what we read: check the format against Baileys itself.
    const root = path.join(os.homedir(), '.openclaw/npm/projects');
    const proj = fs.existsSync(root) && fs.readdirSync(root).find(x => x.startsWith('openclaw-whatsapp-'));
    const lib = proj && path.join(root, proj, 'node_modules/@openclaw/whatsapp/node_modules/baileys/lib/Utils/process-message.js');
    if (lib && fs.existsSync(lib)) {
        const { decryptPollVote } = await import(lib);
        const v = vote(['מדיטציה']).message.pollUpdateMessage.vote;
        const out = decryptPollVote(v, { pollCreatorJid: me, pollMsgId: pollId, pollEncKey: secret, voterJid: him });
        ok(Buffer.from(out.selectedOptions[0]).equals(crypto.createHash('sha256').update('מדיטציה').digest()), "same format as WhatsApp's library");
    }

    log(`\n${pass} passed, ${fail} failed`);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
