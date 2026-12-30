#!/usr/bin/env node
/**
 * Patch the installed OpenClaw so Telegram shows no "typing…" for a message Astra is ignoring
 * (tools/telegram-switch.ts). OpenClaw sends that cue before the switch's hook runs, and
 * agents.defaults.typingMode doesn't cover it.
 * Same contract as patch-whatsapp-*.js: idempotent, refuses changed code, lazy + fail-open.
 * Cosmetic: without it the switch still works, only the cue comes back.
 *
 *   node scripts/patch-telegram-typing.js [--check|--revert]
 *
 * Re-run (npm run patch:telegram) after every OpenClaw update, then restart the gateway.
 */
const fs = require('fs');
const path = require('path');

const MARKER = 'ASTRA-TG-TYPING';
const MODULE = path.join(__dirname, '..', 'dist', 'telegram-switch.js');
const DIST = process.env.OPENCLAW_DIST || '/opt/homebrew/lib/node_modules/openclaw/dist';
const PREAMBLE = `// ${MARKER}: no typing cue for ignored messages (lazy; CJS from ESM).
import { createRequire as __astraTgCreateRequire } from "node:module";
const __astraTgRequire = __astraTgCreateRequire(import.meta.url);
function __astraTgQuiet(msg, isGroup) {
\ttry { return !isGroup && __astraTgRequire(${JSON.stringify(MODULE)}).ignoresTelegramMessage(msg) === true; }
\tcatch { return false; }
}
// ${MARKER}: end
`;
const BEFORE = `\tconst sendTyping = async () => {\n\t\tawait withTelegramApiErrorLogging({\n\t\t\toperation: "sendChatAction",\n`;
const HOOK = `\t\tif (__astraTgQuiet(msg, isGroup)) return; // ${MARKER}\n`;
const AFTER = BEFORE.replace('=> {\n', `=> {\n${HOOK}`);

const target = fs.readdirSync(DIST).filter(f => /^bot-.*\.js$/.test(f)).map(f => path.join(DIST, f))
    .find(f => fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes('const buildTelegramMessageContext = async'));
if (!target) { console.error('✗ could not find the Telegram bot bundle in OpenClaw'); process.exit(1); }
const src = fs.readFileSync(target, 'utf8');
const patched = src.includes(MARKER);
const mode = process.argv[2];
if (mode === '--check') {
    console.log(`${patched ? '✓ patched' : '✗ NOT patched'} (telegram typing): ${target}`);
    process.exit(patched ? 0 : 1);
}
if (mode === '--revert') {
    if (patched) fs.writeFileSync(target, src.replace(PREAMBLE, '').replace(HOOK, ''));
    console.log('✓ telegram typing patch removed. Now run: openclaw gateway restart');
    process.exit(0);
}
if (patched) { console.log(`✓ already patched (telegram typing): ${target}`); process.exit(0); }
if (!fs.existsSync(MODULE)) { console.error(`✗ ${MODULE} is missing. Run npm run build first.`); process.exit(1); }
if (src.split(BEFORE).length !== 2) { console.error('✗ OpenClaw changed; update BEFORE in this script. Not forcing the patch.'); process.exit(1); }
fs.writeFileSync(target, PREAMBLE + src.replace(BEFORE, AFTER));
console.log(`✓ patched (telegram typing): ${target}\n  now run: openclaw gateway restart`);
