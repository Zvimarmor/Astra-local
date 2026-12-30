#!/usr/bin/env node
/** The Telegram on/off switch, through the real plugin entry. Throwaway DB, sends nothing. npm run test:telegram-switch */
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'astra-tg-')); process.env.DB_PATH = path.join(tmp, 'test.db');
const log = console.log; console.log = () => {}; const s = require('../dist/storage.js'); const W = require('../dist/telegram-switch.js'); console.log = log;
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; log(`  ${c ? '✓' : '✗'} ${n}`); };
(async () => {
    let hook; (await import('../openclaw-plugin/astra-telegram-switch/index.js')).default.register({ on: (name, fn) => { if (name === 'before_dispatch') hook = fn; } });
    const m = (content, x = {}) => ({ channel: 'telegram', content, ...x }), T = Date.now();
    const silent = r => r?.handled === true && !r.text, through = r => r === undefined;
    ok(silent(hook(m('לקנות חלב'))) && silent(hook(m('<media:audio>'))) && silent(hook(m(''))), 'quiet by default, voice notes included');
    ok(through(hook(m('לקנות חלב', { channel: 'whatsapp' }))) && through(hook(m('x', { channel: undefined }))), 'WhatsApp and everything else are untouched');
    ok(['אסטרה, מה יש לי היום?', 'אסטרה', 'היי אסטרה מה קורה', 'Astra: hi', '*אסטרה* תזכירי לי'].every(t => through(hook(m(t)))), 'called by name → answers');
    ok(['אסטרהנט', 'דיברתי עם אסטרה אתמול', 'astral', 'היי מה קורה'].every(t => silent(hook(m(t)))), 'a passing mention is not a call');
    ok(silent(hook(m('ותודה'))), 'a call by name does not leave her on');
    ok(through(hook(m('/new'))) && through(hook(m('/tools'))) && through(hook(m('כן', { replyToSender: 'Astra' }))) && silent(hook(m('כן', { replyToSender: 'Zvi' }))), 'commands and replies to her go through');
    ok(hook(m('/on')).text.startsWith('🟢') && through(hook(m('לקנות חלב'))), '/on');
    ok(through(W.decide(m('x'), T + 50 * 60000)) && through(W.decide(m('x'), T + 100 * 60000)), 'stays on while he keeps writing');
    ok(silent(W.decide(m('x'), T + 161 * 60000)), 'and goes quiet after an hour');
    s.setSetting('telegram.awake_until', '0');
    const I = W.ignoresTelegramMessage;
    ok(I({ text: 'לקנות חלב' }) && I({ voice: {} }) && I({ caption: 'תמונה' }) && !I({ text: 'אסטרה, מה השעה?' }) && !I({ text: '/off' }) && !I({ text: 'כן', reply_to_message: { from: { first_name: 'Astra' } } }), 'no typing cue exactly when a message is ignored');
    hook(m('/on')); ok(!I({ text: 'x' }), 'typing shows while she is on'); ok(hook(m('/off@Astra_beta_bot')).text.startsWith('🌙') && silent(hook(m('x'))), '/off');
    s.setSetting('watchdog.whatsapp.state', 'down'); ok(through(hook(m('שלחי QR'))) && hook(m('/off')).text.includes('זמינה כאן'), 'always on while WhatsApp is down');
    s.setSetting('watchdog.whatsapp.state', 'ok'); s.setSetting('watchdog.whatsapp.fail_streak', '1'); ok(through(hook(m('x'))), 'also before the outage is announced');
    s.setSetting('watchdog.whatsapp.fail_streak', '0'); ok(silent(hook(m('x'))), 'quiet again once it is back');
    const Database = require('better-sqlite3'); const d = new Database(process.env.DB_PATH); d.exec('ALTER TABLE settings RENAME TO gone'); const e = console.error; console.error = () => {};
    ok(through(hook(m('x'))), 'a broken database lets messages through'); console.error = e;
    log(`\n${pass} passed, ${fail} failed`); fs.rmSync(tmp, { recursive: true, force: true }); process.exit(fail ? 1 : 0);
})();
