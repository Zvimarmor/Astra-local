#!/usr/bin/env node
/**
 * Polls whose ticks act: tasks, mail clean-up, unsubscribe, booking focus time.
 * Throwaway DB, fake mailbox/calendar/sending; nothing leaves the machine.
 *   npm run build:all && npm run test:polls
 */
const crypto = require('crypto'); const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-polls-'));
process.env.DB_PATH = path.join(tmp, 'test.db'); process.env.GOOGLE_TASKS_TOKEN_PATH = path.join(tmp, 'none.json');
process.env.GMAIL_HUJI_TOKEN_PATH = path.join(tmp, 'token.json'); process.env.SMTP_USER = 'me@example.com';
const dist = f => path.join(__dirname, '..', 'dist', f), svc = f => path.join(__dirname, '..', 'dist-services', f);
const fake = (f, exports) => { const p = require.resolve(dist(f)); require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
let cal = [], inserted = [], removed = [], sendOk = true, sentPolls = [], onSend = null;
fake('google-auth.js', { getCalendarClient: () => ({ events: {
    list: async r => ({ data: { items: cal.filter(e => Date.parse(e.end.dateTime) > Date.parse(r.timeMin) && Date.parse(e.start.dateTime) < Date.parse(r.timeMax)) } }),
    insert: async r => { inserted.push(r.requestBody); return { data: { id: `ev${inserted.length}` } }; },
    delete: async r => { removed.push(r.eventId); },
} }) });
fake('whatsapp-send.js', { sendWhatsAppPoll: async (q, o) => { sentPolls.push({ q, o }); if (onSend) onSend(q, o); return sendOk; }, sendWhatsAppText: async () => true });
const log = console.log; console.log = () => {}; const err = console.error; console.error = () => {};
const s = require(dist('storage.js')); const H = require(dist('habit-poll.js')); const A = require(dist('action-polls.js')); const M = require(dist('mailbox.js'));
const C = require(dist('mail-cleanup.js')); const P = require(dist('planner.js')); const { megaTools } = require(dist('registry/mega-tools.js'));
const F = require(svc('report-format.js')); const { runPollActions } = require(svc('poll-actions.js'));
console.log = log;
let pass = 0, fail = 0;
const ok = (c, n, g) => { if (c) { pass++; log(`  ✓ ${n}`); } else { fail++; log(`  ✗ ${n}${g !== undefined ? ` — got ${JSON.stringify(g)}` : ''}`); } };
const DAY = 86400000, me = '972500000001@s.whatsapp.net', him = '972500000002@s.whatsapp.net', self = { jid: me };
const hm = (d, k) => crypto.createHmac('sha256', k).update(d).digest();
const secret = crypto.randomBytes(32); let n = 0;
const echo = (q, o, fromMe = true) => { const id = `P${++n}`; return [id, H.onWhatsAppMessage({ key: { id, fromMe, remoteJid: him }, message: { messageContextInfo: { messageSecret: secret }, pollCreationMessageV3: { name: q, options: o.map(optionName => ({ optionName })) } } }, self)]; };
const vote = (pollId, names, key = secret) => {
    const k = hm(Buffer.concat([Buffer.from(pollId + me + him + 'Poll Vote'), Buffer.from([1])]), hm(key, Buffer.alloc(32)));
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', k, iv); c.setAAD(Buffer.from(`${pollId}\0${him}`));
    const body = Buffer.concat([c.update(Buffer.concat(names.map(x => Buffer.concat([Buffer.from([0x0a, 32]), crypto.createHash('sha256').update(x).digest()])))), c.final()]);
    return H.onWhatsAppMessage({ key: { id: 'v', remoteJid: him }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: pollId }, vote: { encPayload: Buffer.concat([body, c.getAuthTag()]), encIv: iv } } } }, self);
};
let last; onSend = (q, o) => { last = echo(q, o)[0]; };
const polls = () => s.getVotedPolls(0);

(async () => {
    let clock = Date.now(), msgs = [], calls = [], failWith = null;
    const deps = {
        polls, save: s.savePollApplied, now: () => clock, notify: async t => { msgs.push(t); },
        completeTask: async id => { const t = s.getTaskById(id); if (!t) return 'gone'; if (t.status === 'Completed') return 'already'; s.completeTask(id); return 'done'; },
        reopenTask: async id => { s.reopenTask(id); },
        trash: async (a, m) => { if (failWith) throw new Error(failWith); calls.push(['trash', a, m.map(x => x.key).join()]); return m.length; },
        restore: async (a, m) => { calls.push(['restore', a, m.map(x => x.key).join()]); return m.length; },
        unsubscribe: async u => { calls.push(['unsub', u]); return !u.includes('bad'); }, book: P.bookFocusSlot, unbook: P.unbookFocusSlot,
        addInvite: async id => { calls.push(['add', id]); return { ok: true, undo: { event_id: 'e' } }; }, removeInvite: async (id, u) => { calls.push(['remove', id, u.event_id]); },
    };
    const run = async (ahead = 0) => { clock = Date.now() + ahead; msgs = []; calls = []; await runPollActions(deps); };
    const status = id => s.getTaskById(id).status;

    log('sending and ticking');
    const today = s.todayStr();
    s.addTask('להגיש דוח', 'high', { plannedDate: today }); s.addTask('לקנות חלב', 'low', { plannedDate: today });
    const [t1, t2] = s.getPendingTasks('all').map(t => t.id).sort();
    ok(await A.sendActionPoll('task', 'שאלה', [{ label: 'להגיש דוח', ref: { id: t1 } }, { label: 'לקנות חלב', ref: { id: t2 } }]), 'poll sent');
    ok(vote(last, ['להגיש דוח']) === true, 'vote is taken'); await run();
    ok(status(t1) === 'Completed' && status(t2) === 'Pending' && !msgs.length, 'a tick closes just that task, silently');
    vote(last, []); await run(); ok(status(t1) === 'Pending', 'un-ticking reopens it');
    s.completeTask(t2); vote(last, ['לקנות חלב']); await run(); vote(last, []); await run();
    ok(status(t2) === 'Completed', 'un-ticking never reopens a task closed elsewhere');
    vote(last, ['להגיש דוח'], crypto.randomBytes(32)); await run(); ok(status(t1) === 'Pending', 'a forged vote does nothing');
    ok(echo('שאלה', ['x', 'y'], false)[1] === false, "someone else's poll is ignored");
    await A.sendActionPoll('task', 'אחת', [{ label: 'א', ref: { id: 'T999' } }]);
    ok(sentPolls.at(-1).o.length === 2, 'a single choice gets a do-nothing option'); vote(last, ['א', 'לא כרגע']); await run(); ok(!msgs.length, 'a deleted task is skipped');
    ok(new Set(A.uniqueLabels([1, 2, 3].map(() => ({ label: 'x'.repeat(130), ref: 1 }))).map(c => c.label)).size === 3 && A.uniqueLabels([{ label: 'x'.repeat(130), ref: 1 }])[0].label.length === 100, 'labels are unique and within the limit');
    sendOk = false;
    ok(await A.sendActionPoll('task', 'הגיע למרות הכל', [{ label: 'א', ref: 1 }, { label: 'ב', ref: 1 }]) === true, 'send reported failed but the poll arrived → counts as sent');
    const keep = onSend; onSend = null;
    ok(await A.sendActionPoll('task', 'נכשל', [{ label: 'א', ref: 1 }, { label: 'ב', ref: 1 }]) === false, 'a real failure is reported'); onSend = keep; sendOk = true;
    s.setSetting('watchdog.whatsapp.state', 'down'); ok(await A.sendActionPoll('task', 'x', [{ label: 'א', ref: 1 }]) === false, 'no poll while WhatsApp is down'); s.setSetting('watchdog.whatsapp.state', 'ok');

    log('\nmail report');
    const mail = (i, x = {}) => ({ account: 'personal', key: `<m${i}@x>`, gmailId: '', fromName: `שולח ${i}`, fromAddress: `s${i}@x.com`, subject: `נושא ${i}`, at: clock - i * 60000, unsubscribe: null, ...x });
    let box = { personal: Array.from({ length: 14 }, (_, i) => mail(i)), university: [mail('u', { account: 'university', at: clock - 5000 })] }, scans = [];
    const d = { scan: async (a, since) => { scans.push([a, since]); if (box[a] instanceof Error) throw box[a]; return box[a].filter(m => m.at > since); }, canDelete: a => a === 'personal', sendPoll: A.sendActionPoll, accounts: ['personal', 'university'], now: () => clock };
    s.recordEmailTriage({ account: 'personal', message_key: '<m0@x>', sender: 's', subject: 's', received_at: '', needs_action: 1, event_soon: 0, summary: 'צריך לחתום על טופס', proposed_action: null, event_time: null, alert_status: 'sent' });
    sentPolls = []; let r = await C.sendMailReport('יום ג׳', d);
    ok(r.polls === 2 && sentPolls[0].o.length === 12 && sentPolls[1].o.length === 2 && sentPolls[0].q.includes('(1/2)'), 'every mail is listed, 12 to a poll', sentPolls.map(p => p.o.length));
    ok(sentPolls[0].o[0] === '🚨 שולח 0: צריך לחתום על טופס' && sentPolls[0].o[1] === 'שולח 1: נושא 1', 'summary when there is one, subject otherwise', sentPolls[0].o[0]);
    ok(r.text === '📧 *האוניברסיטה* (1)\n• שולח u: נושא u', 'a read-only mailbox is reported as text', r.text);
    const mailPoll = last; r.commit(); sentPolls = []; r = await C.sendMailReport('יום ד׳', d); ok(!r.polls && !r.text, 'nothing is reported twice');
    box.university = new Error('timeout'); box.personal = [mail(50, { at: clock + 1 })]; sendOk = false; onSend = null; r = await C.sendMailReport('x', d); sendOk = true; onSend = keep;
    ok(r.text.includes('שולח 50') && r.text.includes('לא הצלחתי לבדוק את האוניברסיטה'), 'failed poll → text; a broken mailbox is named', r.text);
    ok(C.isOwnMail(mail(1, { fromAddress: 'me@example.com', subject: '⚠️ Astra: x' })) && !C.isOwnMail(mail(1, { subject: 'Astra: x' })), "only Astra's own alerts are left out");

    log('\ndeleting');
    const [o1, o2] = ['שולח 12: נושא 12', 'שולח 13: נושא 13'];
    vote(mailPoll, [o1]); await run(); ok(!calls.length, 'waits a minute after the tick');
    await run(61000); ok(calls.length === 1 && calls[0].join() === 'trash,personal,<m12@x>' && msgs[0].includes('מייל אחד בסל'), 'then moves exactly that mail', calls);
    await run(120000); ok(!calls.length && !msgs.length, 'never twice');
    vote(mailPoll, []); await run(61000); ok(calls[0][0] === 'restore' && msgs[0].includes('↩️'), 'un-ticking brings it back');
    vote(mailPoll, [o2]); failWith = 'no connection'; for (let i = 0; i < 2; i++) await run(61000); ok(!msgs.length, 'a failure is retried');
    await run(61000); ok(msgs[0]?.includes('לא הצלחתי'), 'and reported after three', msgs); await run(61000); ok(!msgs.length, 'once'); failWith = null;

    log('\nfrom chat');
    box = { personal: [...Array.from({ length: 14 }, (_, i) => mail(i, { fromName: 'TLDR', fromAddress: 'a@tldr.com', unsubscribe: 'https://tldr.com/u?1' })), mail(20, { fromName: 'דנה' }), mail(21, { fromName: 'Spam', unsubscribe: 'https://bad.com/u' }), ...[30, 31, 32].map(i => mail(i, { fromName: 'בלי קישור', fromAddress: 'n@x.com' })), mail(22, { fromName: 'Spam', fromAddress: 's21@x.com' }), mail(23, { fromName: 'Spam', fromAddress: 's21@x.com' })], university: [mail('u', { account: 'university', fromName: 'מזכירות', at: clock })] };
    sentPolls = []; r = await C.mailCleanupTools.offer_delete.execute({ query: 'tldr' }, d);
    ok(r.poll_sent && sentPolls[0].o[0] === 'TLDR · 14 מיילים' && r.message.includes('NOTHING is deleted'), 'many from one sender become one choice', sentPolls);
    ok(!calls.length && !JSON.stringify(r).includes('נושא'), 'asking deletes nothing and passes no mail text to the model');
    ok((await C.mailCleanupTools.offer_delete.execute({ query: 'מזכירות' }, d)).error.includes('read-only'), 'a read-only mailbox says so');
    ok((await C.mailCleanupTools.offer_delete.execute({}, d)).status === 'error', 'no query, no poll');
    const actions = megaTools.manage_email.parameters.properties.action.enum;
    ok(actions.includes('offer_delete') && !actions.some(a => /^(delete|trash|unsubscribe|send)/.test(a)), 'the model has no direct delete, unsubscribe or send', actions);

    log('\nunsubscribe');
    sentPolls = []; r = await C.offerUnsubscribe('', d); const up = last;
    ok(r.offered === 2 && sentPolls[0].o.join() === 'TLDR · 14 מיילים החודש,Spam · 3 מיילים החודש', 'offers frequent one-click senders only', sentPolls);
    ok((await C.offerUnsubscribe('', d)).status === 'none', 'and does not ask again next month');
    vote(up, sentPolls[0].o); await run(61000);
    ok(calls.length === 2 && msgs[0].includes('TLDR') && msgs[0].includes('לא הצלחתי') && msgs[0].includes('Spam'), 'reports what worked and what did not', msgs);
    await run(200000); vote(up, []); await run(61000); vote(up, sentPolls[0].o); await run(61000); ok(!calls.length, 'one request per sender, ever', calls);
    const u = 'https://x.com/u?a=1', g = 'mx.google.com; dkim=pass header.i=@x.com', p1 = 'List-Unsubscribe=One-Click';
    ok(M.oneClickUrl(`<mailto:a@x.com>, <${u}>`, p1, g) === u, 'one-click URL found');
    ok(!M.oneClickUrl(`<${u}>`, '', g) && !M.oneClickUrl(`<${u}>`, p1, 'mx.google.com; dkim=fail') && !M.oneClickUrl(`<${u}>`, p1, 'evil.com; dkim=pass'), 'unverified senders are refused');
    ok(['http://x.com/', 'https://127.0.0.1/', 'https://[::1]/', 'https://localhost/', 'https://x.com:8443/', 'https://a:b@x.com/'].every(x => !M.oneClickUrl(`<${x}>`, p1, g)), 'local and odd URLs are refused');
    ok(['127.0.0.1', '10.1.1.1', '192.168.1.5', '172.20.0.1', '169.254.1.1', '100.100.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', '2002:a00:1::'].every(x => !M.isPublicAddress(x)) && ['8.8.8.8', '2a00:1450:4001::1'].every(M.isPublicAddress), 'private addresses are refused');
    ok(M.headerValue('A: 1\r\nList-Unsubscribe: <https://x.com/\r\n a>\r\nB: 2', 'list-unsubscribe') === '<https://x.com/ a>', 'folded headers');
    ok(!M.canDelete('university'), 'no token → no deleting');
    fs.writeFileSync(process.env.GMAIL_HUJI_TOKEN_PATH, '{"scope":"https://www.googleapis.com/auth/gmail.readonly"}'); ok(!M.canDelete('university'), 'read-only token → no deleting');
    fs.writeFileSync(process.env.GMAIL_HUJI_TOKEN_PATH, '{"scope":"https://www.googleapis.com/auth/gmail.modify"}'); ok(M.canDelete('university'), 'modify token → deleting');

    log('\nfocus time');
    let sun = new Date(`${today}T12:00:00Z`); do sun = new Date(+sun + DAY); while (sun.getUTCDay() !== 0); const S0 = sun.toISOString().slice(0, 10), S1 = new Date(+sun + DAY).toISOString().slice(0, 10);
    const tz = new Date(`${S0}T09:00:00Z`).toLocaleTimeString('en-GB', { timeZone: 'Asia/Jerusalem', hour: '2-digit' }) - 9;
    const ev = (day, a, b) => ({ summary: 'x', start: { dateTime: `${day}T${a}:00+0${tz}:00` }, end: { dateTime: `${day}T${b}:00+0${tz}:00` } });
    cal = [ev(S0, '08:00', '09:30'), ev(S0, '11:00', '14:00'), ev(S1, '09:00', '14:00')];
    s.updateTask(t1, { estimatedMinutes: 45, plannedDate: today }); s.addTask('לקרוא מאמר', 'low', { estimatedMinutes: 90 });
    const t3 = s.getPendingTasks('all').find(t => t.title === 'לקרוא מאמר').id;
    const slots = await P.findFocusSlots(s.getPendingTasks('all').filter(t => [t1, t3].includes(t.id)), S0);
    const T2 = new Date(+sun + 2 * DAY).toISOString().slice(0, 10);
    ok(slots.length === 2 && slots.some(x => x.task_id === t3 && x.date === T2 && x.start === '09:00' && x.end === '10:30'), 'free slots in focus hours, one a day, around meetings', slots);
    await A.sendActionPoll('focus', 'לשבץ', slots.map(x => ({ label: x.title, ref: x }))); vote(last, ['לקרוא מאמר']); await run(20000);
    ok(inserted.length === 1 && inserted[0].start.dateTime === `${T2}T09:00:00` && s.getTaskById(t3).planned_date === T2 && msgs[0].startsWith('🗓️ ביומן'), 'a tick books it', inserted);
    vote(last, []); await run(20000); ok(removed[0] === 'ev1', 'un-ticking takes it off');
    cal.push(ev(T2, '09:30', '10:00')); vote(last, ['לקרוא מאמר']); await run(20000);
    ok(inserted.length === 1 && msgs[0].includes('תפוסה'), 'a slot that filled up is not double-booked', msgs);

    log('\nmail update times and invitations');
    ok(s.getSchedules().filter(x => x.job === 'email_digest').map(x => x.hour).join() === '11,18', 'mail update at 11:00 and 18:00');
    await A.sendActionPoll('invite', 'להוסיף?', [{ label: 'הרצאה', ref: { id: 7, title: 'הרצאה' } }]); vote(last, ['הרצאה']); await run(20000);
    ok(calls.join() === 'add,7' && msgs[0] === '✅ הוספתי: הרצאה', 'a tick adds the event', msgs); await run(30000); ok(!calls.length, 'once');
    vote(last, []); await run(20000); ok(calls.join() === 'remove,7,e', 'un-ticking takes it back out', calls);

    const Q = require(svc('quiet-rules.js'));
    ok(Q.mailUpdateAllowed('shabbat', 5, 18, 18) && !Q.mailUpdateAllowed('shabbat', 5, 19, 18) && !Q.mailUpdateAllowed('shabbat', 6, 11, 11) && !Q.mailUpdateAllowed('shabbat', 6, 18, 18) && !Q.mailUpdateAllowed('night', 5, 22, 22), 'Friday 18:00 is the last mail update of the week');
    ok(!Q.holdsUrgentMail('shabbat') && !Q.holdsUrgentMail('') && Q.holdsUrgentMail('night'), 'urgent mail goes out on Shabbat, not at night');

    log('\nmorning');
    const tk = (title, x = {}) => ({ id: 'T', title, priority: 'low', ...x }), base = { name: 'א', date: today, tz: 'Asia/Jerusalem', info: [], events: [], ranked: [tk('משימה')] };
    ok(!F.morningMessage({ ...base, tasksInPoll: true }).includes('משימה') && F.morningMessage(base).includes('משימה'), 'tasks are in the poll or in the text, not both');
    const far = s.dateOffsetStr(3), late = s.dateOffsetStr(-1), pt = F.pollTasks([...Array.from({ length: 9 }, (_, i) => tk(`${i}`)), tk('מחר', { planned_date: far }), tk('מחכה', { state: 'waiting' }), tk('עבר', { deadline: late, planned_date: far })], today);
    ok(pt.length === 6 && pt[0].title === 'עבר' && !pt.some(t => ['מחר', 'מחכה'].includes(t.title)), 'six at most, missed deadlines first', pt.map(t => t.title));

    log(`\n${pass} passed, ${fail} failed`); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
})().catch(e => { err(e); process.exit(1); });
