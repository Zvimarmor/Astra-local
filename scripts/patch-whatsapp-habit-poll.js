#!/usr/bin/env node
/**
 * Patch the installed @openclaw/whatsapp plugin so ticks in the morning habits poll are logged.
 * The plugin can send a poll but ignores the votes. This adds one call at the top of its message
 * loop, to dist/habit-poll.js, which keeps only our own habits poll and its votes.
 * Same contract as the other patch-whatsapp-*.js: idempotent, refuses a changed plugin, and
 * lazy + fail-open (a broken dist/ means the message is handled as before).
 *
 *   node scripts/patch-whatsapp-habit-poll.js [--check|--revert]
 *
 * Re-run (npm run patch:whatsapp) after every `openclaw plugins update`, then restart the gateway.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MARKER = 'ASTRA-HABIT-POLL';
const MODULE = path.join(__dirname, '..', 'dist', 'habit-poll.js');
const ROOT = path.join(os.homedir(), '.openclaw', 'npm', 'projects');

const PREAMBLE = `// ${MARKER}: habits poll votes (lazy; CJS from ESM).
import { createRequire as __astraPollCreateRequire } from "node:module";
const __astraPollRequire = __astraPollCreateRequire(import.meta.url);
function __astraHabitPoll(msg, self) {
\ttry { return __astraPollRequire(${JSON.stringify(MODULE)}).onWhatsAppMessage(msg, self) === true; }
\tcatch (err) { console.error("[${MARKER}] unavailable:", String(err).slice(0, 200)); return false; }
}
// ${MARKER}: end
`;
const BEFORE = `\t\t\tconst receiveOrder = nextReceiveOrder++;\n`;
const HOOK = `\t\t\tif (__astraHabitPoll(msg, self)) continue; // ${MARKER}\n`;

function findTarget() {
    if (!fs.existsSync(ROOT)) return null;
    for (const p of fs.readdirSync(ROOT).filter(x => x.startsWith('openclaw-whatsapp-'))) {
        const dist = path.join(ROOT, p, 'node_modules', '@openclaw', 'whatsapp', 'dist');
        if (!fs.existsSync(dist)) continue;
        for (const f of fs.readdirSync(dist).filter(x => /^monitor-.*\.js$/.test(x))) {
            const full = path.join(dist, f);
            if (fs.readFileSync(full, 'utf8').includes('const handleMessagesUpsert = async')) return full;
        }
    }
    return null;
}

const target = findTarget();
if (!target) { console.error('✗ could not find the WhatsApp plugin monitor bundle'); process.exit(1); }
const src = fs.readFileSync(target, 'utf8');
const patched = src.includes(MARKER);
const mode = process.argv[2];
if (mode === '--check') {
    console.log(`${patched ? '✓ patched' : '✗ NOT patched'} (habit poll): ${target}`);
    process.exit(patched ? 0 : 1);
}
if (mode === '--revert') {
    // Strips only this patch, so the other patches in the same file stay.
    if (patched) fs.writeFileSync(target, src.replace(PREAMBLE, '').replace(HOOK, ''));
    console.log('✓ habit poll patch removed. Now run: openclaw gateway restart');
    process.exit(0);
}
if (patched) { console.log(`✓ already patched (habit poll): ${target}`); process.exit(0); }
if (!fs.existsSync(MODULE)) { console.error(`✗ ${MODULE} is missing. Run npm run build first.`); process.exit(1); }
if (src.split(BEFORE).length !== 2) {
    console.error('✗ the plugin internals changed; update BEFORE in this script. Not forcing the patch.');
    process.exit(1);
}
fs.writeFileSync(target, PREAMBLE + src.replace(BEFORE, HOOK + BEFORE));
console.log(`✓ patched (habit poll): ${target}\n  now run: openclaw gateway restart`);
