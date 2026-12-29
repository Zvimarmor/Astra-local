#!/usr/bin/env node
/**
 * Email invitation tests: parsing, the triage pass (invite asked, not double-alerted,
 * held in quiet hours), and the stored-invite lifecycle. Throwaway DB, fake model,
 * nothing sent, no calendar call.   npm run build:all && npm run test:email-invites
 */
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-invites-'));
process.env.DB_PATH = path.join(tmp, 'test.db');
const log = console.log; console.log = () => {};
const storage = require(path.join(__dirname, '..', 'dist', 'storage.js'));
const t = require(path.join(__dirname, '..', 'dist-services', 'email-triage.js'));
const { emailInviteTools } = require(path.join(__dirname, '..', 'dist', 'email-invites.js'));
console.log = log;
let pass = 0, fail = 0;
const ok = (c, n, g) => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${g !== undefined ? ` — got ${JSON.stringify(g)}` : ''}`); } };

(async () => {
    console.log('parsing');
    ok(JSON.stringify(t.parseInvitation({ title: 'סמינר מחלקה', date: '2026-11-20', start: '14:00', end: '15:30', location: 'חדר 202' })) ===
        JSON.stringify({ title: 'סמינר מחלקה', date: '2026-11-20', start: '14:00', end: '15:30', location: 'חדר 202' }), 'full invitation');
    ok(t.parseInvitation({ title: 'x', date: '20/11/2026' }) === null, 'non-ISO date → none');
    ok(t.parseInvitation({ title: '', date: '2026-11-20' }) === null, 'no title → none');
    ok(t.parseInvitation(null) === null, 'null → none');
    const r = t.parseInvitation({ title: 'ערב', date: '2026-11-20', start: '25:00', end: '10:00' });
    ok(r && r.start === null && r.end === null, 'bad time → all-day, no end', r);
    ok(t.parseInvitation({ title: 'a', date: '2026-11-20', start: '15:00', end: '14:00' }).end === null, 'end before start dropped');
    ok(t.isUpcomingInvitation({ date: '2026-11-15' }, '2026-11-15') && !t.isUpcomingInvitation({ date: '2026-11-14' }, '2026-11-15')
        && !t.isUpcomingInvitation({ date: '2028-01-01' }, '2026-11-15'), 'today..+1y only');

    console.log('\ntriage pass');
    const now = new Date();
    const day = (n) => new Date(now.getTime() + n * 86400000).toLocaleDateString('sv-SE', { timeZone: 'Asia/Jerusalem' });
    const TODAY = day(0), PARTY = day(5);
    const emails = [
        { account: 'personal', messageKey: 'm1', from: 'דנה <dana@x.com>', subject: 'מוזמן ליום הולדת', date: now.toISOString(), body: 'יום שישי 20.11 ב-20:00 אצלי' },
        { account: 'university', messageKey: 'm2', from: 'Dean', subject: 'Exam moved', date: now.toISOString(), body: 'tomorrow 9am' },
        { account: 'personal', messageKey: 'm3', from: 'Shop', subject: 'Webinar!', date: now.toISOString(), body: 'buy' },
    ];
    const sent = [];
    let quiet = true;
    const deps = {
        fetchUnread: async () => [{ account: 'personal', status: 'ok', emails: [emails[0], emails[2]] }, { account: 'university', status: 'ok', emails: [emails[1]] }],
        generate: async () => '[]', // replaced below
        getTriagedKeys: storage.getTriagedEmailKeys, record: storage.recordEmailTriage,
        getPendingAlerts: storage.getPendingEmailAlerts, markAlertsSent: storage.markEmailAlertsSent,
        getSetting: storage.getSetting, setSetting: storage.setSetting,
        notify: async (subj, text) => { sent.push({ subj, text }); return { delivered: true }; },
        quiet: () => quiet, now: () => now, timezone: 'Asia/Jerusalem', windowHours: 24, batchSize: 10, failureNoticeAfter: 12,
        recordInvite: storage.recordEmailInvite, getPendingInvites: storage.getPendingEmailInvites, markInvitesAsked: storage.markEmailInvitesAsked,
    };
    // fetch order is [m1, m3, m2] → model ids 0,1,2 must match that order
    deps.generate = async (sys) => { ok(/invitation:/.test(sys), 'prompt asks for invitations'); return JSON.stringify([
        { id: 0, needs_action: false, event_soon: false, event_time: '', summary: 'הזמנה', proposed_action: '', invitation: { title: 'יום הולדת של דנה', date: PARTY, start: '20:00', end: '', location: '' } },
        { id: 1, needs_action: false, event_soon: false, event_time: '', summary: '', proposed_action: '', invitation: null },
        { id: 2, needs_action: true, event_soon: true, event_time: 'מחר 9:00', summary: 'מבחן הוזז', proposed_action: 'לבדוק', invitation: null },
    ]); };
    let res = await t.runEmailTriagePass(deps);
    ok(sent.length === 0 && res.held === 1, 'quiet hours: nothing sent, urgent held', res);
    ok(storage.getPendingEmailInvites(TODAY).length === 1, 'invitation stored as pending');
    quiet = false;
    res = await t.runEmailTriagePass(deps);
    ok(sent.length === 1 && sent[0].text.includes('מבחן הוזז') && sent[0].text.includes('לענות?') && !sent[0].text.includes('יום הולדת'), 'urgent mail goes out, offering a reply; the birthday waits', sent);
    sent.length = 0;
    await t.runEmailTriagePass(deps);
    ok(sent.length === 0, 'alerted only once');
    const waiting = storage.getPendingEmailInvites(TODAY);
    ok(waiting.length === 1 && waiting[0].urgent === 0 && t.formatInviteQuestion(waiting).includes('20:00'), 'the birthday is there for the 11:00 / 18:00 update');
    storage.markEmailInvitesAsked(waiting.map(r => r.id));
    const urgentRow = { account: 'u', message_key: 'now', sender: 's', subject: 's', title: 'פגישת חירום', event_date: day(1), start_time: '10:00', end_time: null, location: null, urgent: true };
    storage.recordEmailInvite(urgentRow);
    storage.recordEmailTriage({ account: 'u', message_key: 'now', sender: 's', subject: 's', received_at: '', needs_action: 1, event_soon: 1, summary: 'זימון דחוף', proposed_action: null, event_time: null, alert_status: 'pending' });
    res = await t.runEmailTriagePass(deps);
    ok(res.invites === 1 && sent.length === 1 && ['זימון דחוף', 'להוסיף ליומן?', 'פגישת חירום', 'לענות?'].every(x => sent[0].text.includes(x)), 'urgent mail with an event: one message, both questions', sent);
    ok((await emailInviteTools.list_alerts.execute()).alerts.some(a => a.summary === 'זימון דחוף'), 'chat can tell which mail he is answering');
    sent.length = 0;
    storage.setEmailInviteStatus(storage.getOpenEmailInvites(TODAY).find(r => r.title === 'פגישת חירום').id, 'declined');

    console.log('\nrepeats and Astra\'s own mail');
    const inv = (title, start, key, date = PARTY) => storage.recordEmailInvite({ account: 'u', message_key: key, sender: 's', subject: 's', title, event_date: date, start_time: start, end_time: null, location: null });
    inv('REMINDER: יום הולדת של דנה', '20:00', 'd1');
    ok(storage.getPendingEmailInvites(TODAY).length === 0, 'a reminder of a known event is not asked again');
    const same = (a, b, sa = null, sb = null) => storage.isSameInvite({ title: a, event_date: PARTY, start_time: sa }, { title: b, event_date: PARTY, start_time: sb });
    ok(same('ELSC Happy Hour', 'Happy Hour - ELSC'), 'reordered title = same');
    ok(!same('ELSC Special Seminar: Prof. Alice Example', 'ELSC Special Seminar: Prof. Bob Sample'), 'different speakers = different');
    ok(!same('Lab meeting', 'Lab meeting', '10:00', '14:00'), 'different hour = different');
    ok(t.isOwnAlert({ from: 'me@x.com', subject: '⚠️ Astra: WhatsApp channel is DOWN' }, ['me@x.com']) && t.isOwnAlert({ from: 'Me <ME@x.com>', subject: 'Astra: event invitation' }, ['me@x.com']), 'own alert recognised');
    ok(!t.isOwnAlert({ from: 'other@x.com', subject: 'Astra: hi' }, ['me@x.com']) && !t.isOwnAlert({ from: 'me@x.com', subject: 'note to self' }, ['me@x.com']), 'other mail still triaged');
    let gen = 0;
    const before = deps.generate; deps.generate = async () => { gen++; return '[]'; }; deps.ownAddresses = ['me@x.com'];
    const fetchBefore = deps.fetchUnread;
    deps.fetchUnread = async () => [{ account: 'personal', status: 'ok', emails: [{ account: 'personal', messageKey: 'own', from: 'me@x.com', subject: 'Astra: urgent email', date: '', body: '' }] }];
    await t.runEmailTriagePass(deps);
    ok(gen === 0 && sent.length === 0, 'own alert: no model call, nothing sent');
    deps.generate = before; deps.fetchUnread = fetchBefore;

    console.log('\nchat side');
    let l = await emailInviteTools.list_invites.execute();
    ok(l.count === 1 && l.invites[0].title === 'יום הולדת של דנה' && l.invites[0].start === '20:00', 'invites lists the asked one');
    ok(l.invites[0].in_latest_question === true, 'marked as the latest question');
    storage.recordEmailInvite({ account: 'u', message_key: 'later', sender: 's', subject: 's', title: 'סדנה אחרת', event_date: day(3), start_time: null, end_time: null, location: null });
    await new Promise(r => setTimeout(r, 1100));
    storage.markEmailInvitesAsked(storage.getPendingEmailInvites(TODAY).map(r => r.id));
    l = await emailInviteTools.list_invites.execute();
    ok(l.count === 2 && l.invites[0].title === 'סדנה אחרת' && l.invites[0].in_latest_question && !l.invites[1].in_latest_question, 'a plain yes covers only the newest question', l.invites);
    const id = l.invites[1].invite_id;
    let d = await emailInviteTools.add_invite.execute({ invite_id: 999 });
    ok(d.status === 'error', 'unknown id refused');
    d = await emailInviteTools.decline_invite.execute({ invite_id: id });
    ok(d.status === 'success', 'decline');
    l = await emailInviteTools.list_invites.execute();
    ok(l.count === 1, 'declined invitation no longer open');
    storage.recordEmailInvite({ account: 'personal', message_key: 'old', sender: 'x', subject: 'y', title: 'עבר', event_date: '2020-01-01', start_time: null, end_time: null, location: null });
    ok(storage.getPendingEmailInvites(TODAY).length === 0, 'past invitation expires instead of being asked');

    console.log(`\n${pass} passed, ${fail} failed`);
    fs.rmSync(tmp, { recursive: true, force: true });
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
