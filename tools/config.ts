import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import os from 'os';

/**
 * Resolve the project root independently of process.cwd().
 *
 * IMPORTANT: OpenClaw's gateway spawns the MCP server with its own working
 * directory (~/.openclaw), NOT the repo. If paths are derived from
 * process.cwd(), `.env` is never found and better-sqlite3 throws
 * "directory does not exist" on import — the MCP server dies with
 * "Connection closed" and the model silently loses every Astra tool.
 * Anchor everything to the compiled file location instead.
 */
function findProjectRoot(start: string): string {
    let dir = start;
    for (let i = 0; i < 6; i++) {
        if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    return path.resolve(start, '..');
}

const PROJECT_ROOT = findProjectRoot(__dirname);

dotenv.config({ path: path.join(PROJECT_ROOT, '.env') });

export const config = {
    /** Repo root, resolved by walking up from this file. Handy for anything that
     *  needs a path relative to the project rather than to the compiled dist/. */
    projectRoot: PROJECT_ROOT,
    ownerPhoneNumber: (process.env.OWNER_PHONE_NUMBER || '').replace(/\D/g, ''),
    calendarId: (process.env.CALENDAR_ID || 'primary').trim(),
    serviceAccountPath: process.env.SERVICE_ACCOUNT_PATH || path.join(PROJECT_ROOT, 'data', 'service_account.json'),

    // Google Tasks mirror (tools/google-tasks.ts). NOT the service account above: a
    // service account has its own private Tasks store that the user can never see,
    // and Tasks has no "share with" the way Calendar does — so this needs real user
    // OAuth. `oauthClientPath` is the "Desktop app" OAuth client JSON from Cloud
    // Console; `tokenPath` is written by `npm run auth:google-tasks`. No token file
    // => the mirror is silently off and every task tool behaves exactly as before.
    googleTasks: {
        oauthClientPath: process.env.GOOGLE_OAUTH_CLIENT_PATH || path.join(PROJECT_ROOT, 'data', 'google_oauth_client.json'),
        tokenPath: process.env.GOOGLE_TASKS_TOKEN_PATH || path.join(PROJECT_ROOT, 'data', 'google_tasks_token.json'),
        listName: (process.env.GOOGLE_TASKS_LIST_NAME || 'Astra Tasks').trim(),
    },
    // Gemini API — replaced the local Ollama endpoint (2026-08-06) to free the
    // ~7.6GB of RAM qwen3:8b was pinning on this 16GB Mac Mini.
    //
    // Model note: `gemini-1.5-flash` and `gemini-2.5-flash` are retired for new
    // API keys ("no longer available to new users"). `gemini-flash-latest` is
    // the current free-tier alias and is what this key can actually call —
    // verify with `geminiHealth()` before pinning a specific version here.
    gemini: {
        apiKey: (process.env.GEMINI_API_KEY || '').trim(),
        model: (process.env.GEMINI_MODEL || 'gemini-flash-latest').trim(),
        timeoutMs: parseInt(process.env.GEMINI_TIMEOUT_MS || '60000', 10),
    },
    timezone: process.env.TIMEZONE || 'Asia/Jerusalem',

    // Google Maps Directions API — public-transit / commute planning (tools/transit.ts).
    // This is a plain API key from Google Cloud, NOT the service account used for
    // Calendar: Directions is a key-authenticated REST API and does not accept
    // service-account OAuth. Enable "Directions API" on the project or every call
    // comes back REQUEST_DENIED. Empty key => the tool answers with a Hebrew
    // "no key configured" message instead of throwing.
    googleMapsApiKey: (process.env.GOOGLE_MAPS_API_KEY || '').trim(),
    // Default trip origin when the user doesn't name one ("how do I get to X?").
    homeAddress: (process.env.HOME_ADDRESS || '').trim(),
    // Hours that focused work is offered for (the Sunday poll that books tasks which keep slipping).
    focusHours: {
        start: parseInt(process.env.FOCUS_START_HOUR || '9', 10),
        end: parseInt(process.env.FOCUS_END_HOUR || '14', 10),
    },
    // City for the briefing's weather and Shabbat times (default Jerusalem). City-level on
    // purpose: these go to public services, so never put a home address here.
    city: {
        latitude: parseFloat(process.env.CITY_LATITUDE || '31.78'),
        longitude: parseFloat(process.env.CITY_LONGITUDE || '35.22'),
        geonameid: (process.env.CITY_GEONAMEID || '281184').trim(),
    },

    // Driving fuel-cost estimates (tools/trip-cost.ts). The live price is scraped from
    // the local SearXNG (the same instance OpenClaw's web_search uses); these are only
    // the fallbacks when that lookup fails. ILS per litre, VAT included.
    searxngUrl: (process.env.SEARXNG_URL || 'http://127.0.0.1:8888').trim(),
    fuelPriceDefaults: {
        '95': parseFloat(process.env.FUEL_PRICE_95_DEFAULT || '7.77'),
        diesel: parseFloat(process.env.FUEL_PRICE_DIESEL_DEFAULT || '12.49'),
    },
    whitelistJids: (process.env.WHITELIST_JIDS || '').split(',').map(j => j.trim()).filter(Boolean),
    dbPath: process.env.DB_PATH || path.join(PROJECT_ROOT, 'data', 'memory.db'),

    // IMAP — Read-only email access (no SMTP)
    imapAccounts: {
        personal: {
            host: process.env.IMAP_HOST || 'imap.gmail.com',
            port: parseInt(process.env.IMAP_PORT || '993', 10),
            user: process.env.IMAP_USER || '',
            password: process.env.IMAP_PASSWORD || '',
        },
        // University moved to the Gmail API (gmailAccounts below). To go back to IMAP,
        // restore this and remove it from gmailAccounts.
        // university: {
        //     host: process.env.IMAP_HOST_UNI || 'imap.gmail.com',
        //     port: parseInt(process.env.IMAP_PORT_UNI || '993', 10),
        //     user: process.env.IMAP_USER_UNI || '',
        //     password: process.env.IMAP_PASSWORD_UNI || '',
        // },
    } as Record<string, { host: string; port: number; user: string; password: string }>,

    // Gmail API accounts. HUJI's Google Workspace blocks App Passwords, so IMAP can't
    // log in there. Uses the OAuth client in googleTasks.oauthClientPath with its own
    // gmail.readonly token, written by `npm run auth:gmail:huji`.
    gmailAccounts: {
        university: {
            tokenPath: process.env.GMAIL_HUJI_TOKEN_PATH || path.join(PROJECT_ROOT, 'data', 'gmail_huji_token.json'),
            domain: (process.env.GMAIL_HUJI_DOMAIN || 'mail.huji.ac.il').trim(),
        },
    } as Record<string, { tokenPath: string; domain: string }>,

    // Piper TTS (local text-to-speech)
    piperBinaryPath: process.env.PIPER_BINARY_PATH || '/opt/homebrew/bin/piper',
    piperVoiceModel: process.env.PIPER_VOICE_MODEL || path.join(os.homedir(), 'piper-voices', 'en-us-amy-medium.onnx'),
    ttsOutputDir: path.join(PROJECT_ROOT, 'data', 'media', 'tts'),

    // Second-brain notes vault — Obsidian-compatible markdown (.md with [[wikilinks]])
    vaultDir: process.env.VAULT_DIR || path.join(PROJECT_ROOT, 'vault'),

    // Dashboard
    dashboardPort: parseInt(process.env.DASHBOARD_PORT || '3001', 10),
    dashboardToken: process.env.DASHBOARD_TOKEN || '',

    // Immich Photo Server
    immichBaseUrl: process.env.IMMICH_BASE_URL || 'http://localhost:2283',
    immichApiKey: process.env.IMMICH_API_KEY || '',

    // Spotify (Web API playback control → spotifyd Connect device)
    spotify: {
        clientId: process.env.SPOTIFY_CLIENT_ID || '',
        clientSecret: process.env.SPOTIFY_CLIENT_SECRET || '',
        refreshToken: process.env.SPOTIFY_REFRESH_TOKEN || '',
        // The spotifyd device_name on this Mac (see ~/.config/spotifyd/spotifyd.conf)
        deviceName: process.env.SPOTIFY_DEVICE_NAME || 'Astra_Mac_Mini',
    },

    // WhatsApp (PRIMARY channel). Proactive scheduler + voice replies send via the
    // OpenClaw gateway CLI (`openclaw message send --channel whatsapp`), which reuses
    // the single linked WhatsApp session — WhatsApp has no bot HTTP API of its own.
    whatsapp: {
        // Where proactive/voice messages are delivered — your personal number, E.164 (e.g. +9725...).
        ownerTarget: (process.env.WHATSAPP_OWNER_TARGET || '').trim(),
        // Astra's own linked WhatsApp number (the dedicated SIM), E.164 — informational only.
        selfNumber: (process.env.WHATSAPP_SELF_NUMBER || '').trim(),
        // OpenClaw channel account id (see `openclaw channels list`).
        account: (process.env.WHATSAPP_ACCOUNT || 'default').trim(),
        // Absolute path to the openclaw CLI — launchd's PATH usually omits /opt/homebrew/bin.
        openclawBin: (process.env.OPENCLAW_BIN || '/opt/homebrew/bin/openclaw').trim(),
    },

    // Guest user (the second person Astra talks to, via a separate OpenClaw agent
    // bound to her number — see docs/GUEST-AGENT.md). She reaches an isolated tool
    // surface (registry/guest-tools.ts) and her proactive messages go here.
    guest: {
        // Her WhatsApp number, E.164. Empty ⇒ her scheduler jobs are skipped entirely.
        whatsappTarget: (process.env.GUEST_WHATSAPP_TARGET || '').trim(),
        // 18:00 nudge fires only when at least this many kcal are still unused.
        eveningNudgeThreshold: parseInt(process.env.GUEST_NUDGE_THRESHOLD_KCAL || '700', 10),
        // Her messages are hers: the owner's Shabbat quiet window does not apply to
        // her jobs by default. Set false to make her jobs respect it too.
        bypassShabbat: (process.env.GUEST_BYPASS_SHABBAT || 'true').toLowerCase() !== 'false',
    },

    // Shared household with a roommate (tools/household.ts, docs/HOUSEHOLD.md). The
    // roommate talks to her own isolated agent (ASTRA_PROFILE=household) and gets the
    // household alerts and digests here. The number lives in .env because the repo is public.
    household: {
        // Roommate's WhatsApp number, E.164. Empty ⇒ messages meant for her are dropped and logged.
        roommateTarget: (process.env.HOUSEHOLD_ROOMMATE_TARGET || '').trim(),
        // Off ⇒ the scheduler sends nothing household-related (the chat tools still work).
        enabled: (process.env.HOUSEHOLD_ENABLED || 'false').toLowerCase() === 'true',
        // Alert both when one owes the other more than this (₪).
        balanceAlertThreshold: parseFloat(process.env.HOUSEHOLD_BALANCE_ALERT || '400'),
        // A single expense above this (₪) waits for the other roommate's approval.
        approvalThreshold: parseFloat(process.env.HOUSEHOLD_APPROVAL_THRESHOLD || '500'),
        // Months (1-12) in which each bill is expected, checked from billCheckDay. Empty or
        // unset ⇒ no reminder for that bill (an explicitly empty value in .env counts).
        billMonths: {
            electricity: process.env.HOUSEHOLD_BILL_MONTHS_ELECTRICITY ?? '',
            water: process.env.HOUSEHOLD_BILL_MONTHS_WATER ?? '',
            arnona: process.env.HOUSEHOLD_BILL_MONTHS_ARNONA ?? '',
            gas: process.env.HOUSEHOLD_BILL_MONTHS_GAS ?? '',
            internet: process.env.HOUSEHOLD_BILL_MONTHS_INTERNET ?? '',
        } as Record<string, string>,
        billCheckDay: parseInt(process.env.HOUSEHOLD_BILL_CHECK_DAY || '15', 10),
    },

    // Telegram (LEGACY channel → now the out-of-band ALERT carrier). Kept for easy
    // revert; used by the scheduler watchdog to warn when WhatsApp is down.
    // Token also lives in ~/.openclaw/openclaw.json.
    telegram: {
        botToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
        ownerChatId: (process.env.TELEGRAM_OWNER_CHAT_ID || '').trim(),
    },

    // Background urgent-email triage (services/email-triage.ts, run by the scheduler).
    // Opt-in: when on, bodies of new unread mail go to Gemini and alerts go to WhatsApp.
    emailTriage: {
        enabled: (process.env.EMAIL_TRIAGE_ENABLED || 'false').toLowerCase() === 'true',
        pollMinutes: Math.max(5, parseInt(process.env.EMAIL_TRIAGE_POLL_MIN || '15', 10)),
        windowHours: parseInt(process.env.EMAIL_TRIAGE_WINDOW_HOURS || '24', 10),
        batchSize: Math.max(1, parseInt(process.env.EMAIL_TRIAGE_BATCH_SIZE || '10', 10)),
        // Also used by the on-demand digest. Lite has the roomy quota; a pass with no
        // new mail makes no call at all.
        model: (process.env.EMAIL_TRIAGE_MODEL || 'gemini-flash-lite-latest').trim(),
        // Consecutive failed passes before the owner is told (12 × 15min = 3h).
        failureNoticeAfter: Math.max(1, parseInt(process.env.EMAIL_TRIAGE_FAILURE_NOTICE_AFTER || '12', 10)),
    },

    // SMTP — SEND-side email, used ONLY for out-of-band alerts (normal email is
    // read-only IMAP above). Defaults to Gmail; creds fall back to the personal
    // IMAP account since a Gmail app password works for both IMAP and SMTP.
    smtp: {
        host: (process.env.SMTP_HOST || 'smtp.gmail.com').trim(),
        port: parseInt(process.env.SMTP_PORT || '465', 10),
        user: (process.env.SMTP_USER || '').trim(),
        password: (process.env.SMTP_PASSWORD || '').trim(),
        from: (process.env.SMTP_FROM || '').trim(),
    },

    // Where out-of-band alert emails go (the watchdog's email fallback).
    alertEmail: (process.env.ALERT_EMAIL || '').trim(),

    // Proactive scheduler (services/scheduler.ts → dist-services/scheduler.js)
    // Deterministic, no LLM: reads SQLite and pushes formatted messages on a timer.
    scheduler: {
        tickSeconds: parseInt(process.env.SCHEDULER_TICK_SECONDS || '60', 10),
        // Nightly quiet window (no proactive messages). Local hours, Asia/Jerusalem.
        quietNightStart: parseInt(process.env.SCHEDULER_QUIET_NIGHT_START || '22', 10),
        quietNightEnd: parseInt(process.env.SCHEDULER_QUIET_NIGHT_END || '7', 10),
        // Shabbat quiet window (approximate, no sunset math). Friday >= start hour
        // through Saturday < end hour. Errs toward MORE quiet, which is safe.
        quietShabbat: (process.env.SCHEDULER_QUIET_SHABBAT || 'true').toLowerCase() !== 'false',
        shabbatStartHourFri: parseInt(process.env.SCHEDULER_SHABBAT_START_FRI || '18', 10),
        shabbatEndHourSat: parseInt(process.env.SCHEDULER_SHABBAT_END_SAT || '20', 10),

        // Channel watchdog — polls WhatsApp (primary) health and alerts out of band
        // (Telegram + email) when it's down. Bypasses quiet hours: a dead primary
        // channel matters at 3am too.
        //
        // Alerting is EDGE-TRIGGERED and deduped in SQLite (settings table), so a
        // multi-day outage produces ONE alert, not one per failed probe. Reminders
        // are opt-in and off by default — set reminderHours>0 for a periodic nudge.
        watchdogEnabled: (process.env.SCHEDULER_WATCHDOG || 'true').toLowerCase() !== 'false',
        watchdogProbeMinutes: Math.max(1, parseInt(process.env.SCHEDULER_WATCHDOG_PROBE_MIN || '5', 10)),
        // Consecutive failed probes required before alerting — debounces the brief
        // "not linked" window during a normal gateway restart (3 × 5min = 15min).
        watchdogFailuresBeforeAlert: Math.max(1, parseInt(process.env.SCHEDULER_WATCHDOG_FAILURES || '3', 10)),
        // Repeat-nag interval while still down. 0 (default) = alert exactly once
        // per outage, then stay quiet until it recovers.
        watchdogReminderHours: Math.max(0, parseFloat(process.env.SCHEDULER_WATCHDOG_REMINDER_HOURS || '0')),
    },
};

// Boot-time validation
if (!config.ownerPhoneNumber) {
    console.warn('[Config] ⚠ OWNER_PHONE_NUMBER is not set!');
} else {
    console.log(`[Config] Owner number: ...${config.ownerPhoneNumber.slice(-4)}`);
}
if (!config.gemini.apiKey) {
    console.warn('[Config] ⚠ GEMINI_API_KEY is not set — cloud inference will fail!');
} else {
    console.log(`[Config] Gemini: ${config.gemini.model} (key ...${config.gemini.apiKey.slice(-4)})`);
}
console.log(`[Config] DB: ${config.dbPath}`);
