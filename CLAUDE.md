# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Astra is a private personal AI assistant running on a Mac Mini M4 (16GB). It is **not a standalone app** — it is a set of TypeScript tools/services that plug into a separately-installed **OpenClaw gateway**, which drives the **Gemini API** (`gemini-flash-latest`) and exposes the agent over a chat channel (currently Telegram `@Astra_beta_bot`; a WhatsApp media listener also exists). This repo owns the *tools, skills, knowledge, and background services* — OpenClaw itself and its config (`~/.openclaw/openclaw.json`) live outside the repo.

## Build & run

`npm test` runs every regression script (throwaway DB, sends nothing; build first). `scripts/test-core.js` covers tasks, projects, recurring, money windows, memory and planning. There are **two separate TypeScript build targets**:

```bash
npm run build            # tsc: tools/**  -> dist/         (rootDir ./tools)
npm run build:services   # tsc: services/** -> dist-services/ (rootDir ./services)
npm run build:all        # both
```

- `tools/` compiles **flat** into `dist/` (because `rootDir` is `./tools`). So `tools/mcp-server.ts` → `dist/mcp-server.js`, `tools/registry/index.ts` → `dist/registry/index.js`. There is **no `dist/tools/` directory** — be careful: any path that references `dist/tools/...` is wrong and the MCP server will fail to launch silently.
- After changing anything under `tools/`, you must `npm run build` for OpenClaw to pick it up (it runs the compiled `dist/` JS, not the `.ts`).
- Background services are launched manually / via launchd, e.g. `node dist-services/whatsapp-listener.js`, `node dist-services/dashboard.js`.

## Architecture: how a message becomes a tool call

```
Telegram ─► OpenClaw gateway (~/.openclaw, port 18789) ─► Gemini API (gemini-flash-latest)
                     │                                          │ decides tool call
                     │  spawns MCP server (stdio) ◄─────────────┘
                     ▼
   node dist/mcp-server.js  (tools/mcp-server.ts)
                     │  ListTools / CallTool
                     ▼
   toolRegistry (tools/registry/index.ts) ─► 7 mega-tools (registry/mega-tools.ts)
                     │                        action-dispatch ──► tools/<domain>.ts execute()
                     │
                     ▼
   tools/storage.ts (better-sqlite3, data/memory.db)  +  Google Calendar / IMAP / Immich / Piper
```

Key point: tools reach the model **only** through MCP. `tools/mcp-server.ts` is a `@modelcontextprotocol/sdk` stdio server that exposes `toolRegistry` over `ListTools`/`CallTool`. OpenClaw is told to spawn it via `mcp.servers.astra-tools` in `~/.openclaw/openclaw.json`. The configured `args` path **must** point at the actual build output (`dist/mcp-server.js`).

### The tool registry pattern

Every domain file under `tools/` (`tasks.ts`, `expenses.ts`, `budget.ts`, `calendar.ts`, `habits.ts`, `immich.ts`, `email.ts`, `voice.ts`, etc.) exports a single object named `<domain>Tools`, where each entry is:

```ts
{ name, description, parameters /* JSON Schema */, execute: async (args) => Record<string, any> }
```

**The model does NOT see these domain objects.** `tools/registry/index.ts` no longer spreads them — it exports only `megaTools` from `tools/registry/mega-tools.ts`, which advertises **14 action-dispatched "mega-tools"** (`manage_tasks`, `manage_projects`, `manage_finances`, `manage_household`, `manage_nutrition`, `manage_calendar`, `manage_transit`, `manage_habits`, `manage_memory`, `manage_notes`, `manage_music`, `manage_email`, `assistant_utils`, plus the actionless `plan_day` — see `/tools` for the live action count) and routes each `action` into the domain `execute()` underneath. One more block (`manage_photos`) is **commented out** in `mega-tools.ts`, as is its `HELP_META` entry.

So to add a capability you usually add an **action** to an existing mega-tool (extend its `action` enum + the dispatch `switch`), not a new top-level tool. `execute()` should catch its own errors and return `{ status: "error", error }` rather than throwing — the MCP layer wraps throws as `isError`, but the established convention is to return structured results. `docs/TOOL-INVENTORY.md` holds the verified live inventory and the three places tools get switched on/off.

**Tasks are a rolling queue, not a dated list (2026-08-23).** `tasks` carries two dates with
different meanings: `deadline` (hard, external, rare — the only thing that can make a task overdue)
and `planned_date` (soft, self-assigned, rolled forward to today automatically by
`storage.rollOverTasks()` when the day passes). Lifecycle lives in `state`
(`inbox`/`planned`/`rolled_over`/`waiting`/`done`), which refines `status` rather than replacing it —
`status` is still the coarse Pending/Completed authority every legacy reader uses. `due_date`
survives only as a legacy read mirror of `COALESCE(deadline, planned_date)`; do not branch on it.
`tools/duration-heuristics.ts` infers `estimated_minutes` from the title and must stay rule-based —
it runs inside the deterministic scheduler tick. `tools/task-queue.ts` holds the shared ranking +
the 70% capacity factor used by `plan_day` and the free-slot suggester.

### Three tool profiles — the guest and household agents

`ASTRA_PROFILE` selects which surface `tools/mcp-server.ts` serves: unset/`owner` → the full
mega-tool set + `tools/private/*`; `guest` → **only** `tools/registry/guest-tools.ts`
(`track_nutrition`); `household` → **only** `tools/registry/household-profile.ts` (`manage_household`
acting as the roommate). Any other value serves **no tools** (fail closed). OpenClaw registers each as a
separate MCP server off the same build and routes one WhatsApp number to the isolated agent `gf`, another
to `house`. **`tools/registry/index.ts` must keep loading
`mega-tools` via a branched `require()`, never a top-level `import`** — a static import would
execute storage/tasks/calendar (and `run_claude_code`) inside the guest process. Same rule for
`guest-tools.ts`: it must not import any owner module. Full design + verification commands in
`docs/GUEST-AGENT.md`.

**Shared household (2026-11-10).** `tools/household.ts` holds shared expenses, settlements and the house
shopping list for the owner and his roommate, on its own SQLite handle (like `nutrition-store.ts`), so the
roommate's process never loads `storage.ts`. `makeHouseholdTool(actor)` closes over WHO is acting: the
owner server builds it as `'zvi'`, the household server as `'michal'`. The model can't pick the identity,
and approve/reject/delete are checked against it. Expenses split 50/50; anything over ₪500 or a plumber
waits for the *other* person's approval and doesn't count until then. The tools never send. They queue
rows in `household_outbox` with recipients set in code, and the scheduler delivers them on its tick,
holding them through quiet hours. Rows to the owner fall back to Telegram/email; rows to the roommate go
to her WhatsApp only. Off unless `HOUSEHOLD_ENABLED=true`; her number is `HOUSEHOLD_ROOMMATE_TARGET` in
`.env`, never in the repo. `npm run test:household` (throwaway DB, sends nothing). Full write-up in
`docs/HOUSEHOLD.md`.

**The owner tracks calories too (2026-11-15).** `manage_nutrition` is the guest's nutrition module
built for a second user: `makeNutritionTools(userId)` closes over the user id (`'owner'`, vs. the guest's
`'gf'`). The guest's surface is unchanged and her process still loads only its five modules. The
owner's tool adds **saved foods** (`nutrition_saved_food`): values he taught once, logged by name with
`servings` (0.5 = half). Matching is by words; an ambiguous name returns the candidates instead of
guessing. Aroma's site blocks automated fetches from this host, so `skills/nutrition_tracking/SKILL.md`
ranks sources: his own numbers, then a saved food, then Aroma's published figure found via search,
then a labelled estimate. It offers to save the result. `npm run test:nutrition`.

**Short messages, reminders, departures and the habits poll (2026-12-29).** Every scheduled message is
built in `services/report-format.ts` and is short by the owner's request: top 3 tasks plus a count of
the rest. Don't grow them back. `npm run test:messages` covers all of the below.
- **Reminders** (`tools/reminders.ts`, `manage_tasks` `set_reminder`): exact-hour pings, stored in Israel
  wall-clock time, sent on their own 20s timer, quiet hours included (the user picked the hour).
- **"Time to leave"** (`services/departures.ts`): one Directions lookup per located event, 3h ahead, message
  15 min before leaving. Links, vague places and trips over 150 min are skipped.
- **Weather and Shabbat times** (`services/day-info.ts`): Open-Meteo and Hebcal, keyless, city-level only.
- **Email deadlines**: the triage call also returns `deadline`; stored in `email_invites` with
  `kind='deadline'`, and "yes" makes it a task.
- **Habits poll** (`tools/habit-poll.ts`): 08:00 except Saturday. The WhatsApp plugin ignores poll votes, so
  `scripts/patch-whatsapp-habit-poll.js` (in `npm run patch:whatsapp`; re-run after plugin updates) hands
  them to `dist/habit-poll.js` inside the gateway. It must import neither `config.ts` nor `storage.ts`.
  Votes are encrypted with a secret seen only when our own poll is echoed back, so it's stored in `habit_polls`.

**Polls whose ticks act (2026-12-29).** One mechanism for five polls: today's tasks (08:00), new mail (11:00 and 18:00),
slipping tasks → calendar (Sunday 09:00), mailing lists (every 4 weeks). `npm run test:polls`.
- `tools/action-polls.ts` stores each option with what it refers to (`action_polls`) and sends the poll;
  `tools/habit-poll.ts` in the gateway only records votes; `services/poll-actions.ts` acts on them every 15s
  (mail and unsubscribes a minute after the last tick) and undoes on un-tick, except for an unsubscribe.
- **The tick is the approval.** The chat model has only `offer_delete` / `offer_unsubscribe`, which send a poll.
  Never expose `trashMail` / `restoreMail` / `unsubscribe` from `tools/mailbox.ts` as a tool action: the model reads
  untrusted mail. Deleting is always a move to Trash. Unsubscribing is RFC 8058 one-click only, for
  DKIM-verified senders, to public addresses, without following redirects.
- The mail report covers everything since the last one (`mail_report.since.<account>`), read mail included, using
  the triage summaries, which are therefore stored for all mail. The university mailbox is reported as text and
  can't be deleted from unless `npm run auth:gmail:huji -- --allow-delete` was run (scope `gmail.modify`; done here).
- Urgent mail goes out at once, with its "add it?" question and an offer to draft a reply. Events and deadlines that
  aren't urgent (`email_invites.urgent = 0`) wait for the mail update, as a poll (kind `invite`).

**Telegram is silent unless wanted (2026-12-30).** `openclaw-plugin/astra-telegram-switch` is a linked OpenClaw
plugin (`openclaw plugins install --link <absolute path>`, not a patch, so OpenClaw updates keep it). Its
`before_dispatch` hook calls `dist/telegram-switch.js`, which drops an owner message before any model or
transcription unless: the switch is on (`/on`, until `/off` or an idle hour), it starts with "אסטרה", is a slash
command, replies to Astra, or WhatsApp is down. It fails open. "Telegram doesn't answer" is therefore normal: try
`/on` first. State: `settings` key `telegram.awake_until`. Same import rules as `habit-poll.ts`; restart the gateway
after changing it. `npm run test:telegram-switch`. OpenClaw's early "typing…" cue is hard-coded, so hiding it for
ignored messages is a patch to OpenClaw itself: re-run `npm run patch:telegram` after an OpenClaw update.

### State & config

- **The MCP server's cwd is `~/.openclaw`, not this repo.** Build paths from `config.projectRoot`, never `process.cwd()`: saved facts were lost this way until 2026-12-29. They now live only in `pending_facts` (`status='approved'`), read with `manage_memory` `list`. Its stdout is the MCP protocol, so `mcp-server.ts` imports `stdio-guard.ts` first.
- **Never build a date with `toISOString()`**: it is UTC. Use `todayStr()`, `dateOffsetStr()`, `monthStartStr()`.
- `completeTask`/`deleteTask` act on exactly one task; a title that matches several returns `status: "ambiguous"` with candidates.

- **All persistent state is local SQLite** at `data/memory.db` via `tools/storage.ts` (tables: `messages`, `tasks`, `recurring_tasks`, `habits`, `expenses`, `income`, `budgets`, `pending_facts`, `whatsapp_media`). No Google Sheets. The DB module opens the connection and creates tables on import.
- **`tools/config.ts`** is the single source of runtime config; it loads `.env` (via dotenv) and centralizes everything (Gemini key/model, timezone `Asia/Jerusalem`, IMAP accounts, Piper TTS paths, Immich, dashboard). Read config from here, not `process.env` directly.
- IDs use human-friendly prefixes (tasks are `T1`, `T2`, …); many tools accept either the ID or a partial title match.

### Skills vs. tools (don't confuse them)

- `tools/` = executable code the model can call.
- `skills/<name>/*.md` = OpenClaw `SKILL.md` instruction files that tell the model *when* to use which tools and how to behave (activation phrases, parameter hints, scheduler behavior). They are prose, not code, and are loaded by OpenClaw. When you change a tool's name/signature, update the matching `SKILL.md` so the model's guidance stays in sync.
- `knowledge/*.md` = markdown RAG knowledge base (personal notes, routines, learned facts) indexed by OpenClaw for context.

### Background services (`services/`, build to `dist-services/`)

These are **standalone long-running processes, independent of OpenClaw and the agent**:

- `whatsapp-listener.ts` — read-only Baileys listener. Deliberately has **no exports** and **never calls `sendMessage`**, so the LLM has no code path to send WhatsApp messages; it only downloads incoming media into `data/media/whatsapp/` and records metadata in the shared DB. Preserve this isolation — do not export from it or add send capability.
- `dashboard.ts` (+ `dashboard.html`) — local status dashboard.
- `immich-organizer.ts` — Immich photo organization.
- `scheduler.ts` — **proactive scheduler** (launchd `com.astra.scheduler`). Deterministic: on a 60s tick it reads the `schedules` table, and for each due job builds a message **straight from SQLite** and pushes it to Telegram via the Bot API. The 5 core jobs have **no LLM in the loop** — they can't hallucinate "I sent it", and they kept working unchanged through the Gemini migration precisely because no model sits in their path. Core jobs: `recurring_gen` (07:00, generates tasks from templates), `morning_briefing` (08:00), `budget_check` (12:00, silent unless alerts), `email_digest` (17:00, silent if nothing), `evening_review` (20:00). Two **analytical** jobs — `weekly_recap` (Sat 20:30) and `monthly_finance_review` (daily 21:00, self-gates to the last day of the month) — are now **fully deterministic too** (as of 2026-07-06): they used to pass their SQLite-built draft through a qwen3 "reword it warmly" call, but that call shared Ollama's single KV slot and evicted the interactive gateway's cached prompt prefix, making the user's next chat a ~35s cold-prefill turn. The phrasing was cosmetic, so `phraseWithLLM()` was dropped — the draft is the message. (**Sends now go via WhatsApp** through the OpenClaw gateway CLI, not Telegram's Bot API — see `tools/whatsapp-send.ts`.) The `music_alarm` job path was re-enabled 2026-08-06 (spotifyd was only ever *stopped*, never uninstalled — see `docs/TOOL-INVENTORY.md` §9). It must stay enabled in lockstep with the `manage_music` chat tool: with the tool on and this case off, `set_alarm` writes an alarm row that nothing ever fires. Idempotency = `schedule_runs UNIQUE(schedule_id, run_date)` (one send per day; "fire late, once" on catch-up). Quiet hours: night 22:00–07:00 + Shabbat (Fri 18:00→Sat 20:00) — except `recurring_gen` (and `music_alarm` when re-enabled). It `require()`s the compiled `dist/` tool modules (`storage.js`, `email-digest.js`, `whatsapp-send.js`) at runtime, so **`npm run build` must run before `build:services`** for it to work.

## Hard-won gotchas

- **The engine moved to the Gemini API on 2026-08-06** (was local Ollama `qwen3:8b`). As the *primary* Ollama pinned ~7.6GB on this 16GB box and left the machine swapping (compressor was at 8.4GB). Since 2026-10-13 it runs again, but only as the **last fallback** with a 2-minute keep-alive (see the 2026-10-13 bullet below) — idle it holds no model in RAM, so don't stop it to "save memory".
  - The old 8B constraints (4096 default `num_ctx`, tool-schema overflow, loops on hallucinated tool calls, "keep the active tool count small") **no longer bind** — `gemini-flash-latest` has a 1M-token context. Tight, flat tool schemas are still good practice, but they're no longer load-bearing.
  - **Model ids are a trap.** `gemini-1.5-flash` and `gemini-2.5-flash` return 404 "no longer available to new users" on keys created recently. Use the `gemini-flash-latest` alias. Check what a key can actually call with `curl -H "x-goog-api-key: $KEY" https://generativelanguage.googleapis.com/v1beta/models`. Note the list endpoint advertises far more models than the key can actually *generate* with — listing is not permission.
  - **`gemini-flash-latest` is capped at 20 requests/day on the free tier** (it currently aliases `gemini-3.6-flash`; quota id `GenerateRequestsPerDayPerProjectPerModel-FreeTier`, `quotaValue: 20`). That is ~20 chat turns per *day* for the whole project, and it is shared with everything else on the key. When it's gone every call returns 429 `RESOURCE_EXHAUSTED` until the quota resets. `gemini-flash-lite-latest` is a **separate, far roomier bucket** and is the configured `fallback#1` for exactly this reason — keep a fallback configured.
  - **A dead model chain fails silently on the chat channel.** With no fallback, OpenClaw logs `model fallback decision … chain_exhausted` → `failover decision … surface_error` → `Embedded agent failed before reply`, and then sends **nothing**. On WhatsApp/Telegram the user sees the typing indicator and then silence — no error message ever reaches the chat. So "bot types then goes quiet" is a *provider* symptom, not an Astra bug: check the gateway log first, don't go looking in `tools/`.
  - **2026-10-13: Google 503 "overloaded" took out BOTH Gemini models at once** (separate quota buckets don't help when the provider itself is overloaded), and "what are my tasks" died before any tool ran. Two fixes, both outside `tools/`:
    1. **The silence itself** was the WhatsApp plugin: `resolveWhatsAppDeliverablePayload()` drops every `isError` payload, so OpenClaw's own error reply never left the box. `npm run patch:whatsapp` now also applies `scripts/patch-whatsapp-failure-notice.js`, which turns a *final* error payload into a short Hebrew note from `dist/failure-notice.js` (edit the wording + `npm run build`, no re-patch). Same re-run-after-`openclaw plugins update` rule as the unauthorized-sender patch.
    2. **A local last resort**: `ollama/qwen2.5:7b` is the 3rd model in the chain, served by launchd **`com.astra.ollama`** (`~/Library/LaunchAgents/com.astra.ollama.plist`, *not* `brew services` — don't run both, they fight over :11434). `OLLAMA_KEEP_ALIVE=2m` means the ~5.6GB is only resident during an outage. `OLLAMA_CONTEXT_LENGTH=32768` is **mandatory** (and also this model's maximum): OpenClaw does not pass the registry's `contextWindow` as `num_ctx`, so at Ollama's 4096 default the ~10k-token prompt is truncated (`truncated = 1` in `/opt/homebrew/var/log/ollama.log`) and the turn fails as `incomplete_result`. qwen2.5, not qwen3 — qwen3:8b fails question-phrased turns through the harness (openclaw#101445). Outage replies are slow (~110s cold) and English-leaning; that's the trade.
  - **2026-11-05: the Ollama fallback failed with context overflow on a busy day's session.** The prompt budget is `contextWindow` minus `agents.defaults.compaction.reserveTokens`; at 8,000 it was 24,768, a 26,000-token session exceeded it even after compaction, and the retry was refused as `already_compacted_recently`. The log still says `candidate_succeeded`, so look for `[context-overflow-recovery]` instead. The reserve is now 4,000 (budget 28,768). **Don't raise `OLLAMA_CONTEXT_LENGTH` or `contextWindow` past 32,768 for qwen2.5:7b:** the model's `n_ctx_train` is 32,768 and Ollama silently caps it (`requested context size too large for model`), so a higher `contextWindow` makes OpenClaw send prompts that get truncated. A prompt this size takes about 3m50s: the first attempt hits the 120s idle timeout and the automatic retry succeeds from Ollama's cache. qwen2.5's compaction summaries are also unreliable (it invented an unrelated "machine learning, Flask" goal), and they stay in the session until `/new` or the 04:00 daily reset.
  - **2026-11-12: a 3h13m freeze was qwen2.5 generating without end.** Gemini returned 429 then 503, the turn fell to Ollama, and qwen2.5 looped for 156,698 output tokens. Every message queued behind it until a manual gateway restart. Three OpenClaw defaults allowed it, and all three are now set:
    - **Output cap:** OpenClaw sends `num_predict` only from the model's **`params`**, never from `maxTokens`, so the `maxTokens: 2048` on qwen2.5 did nothing. It is now `params.num_predict: 2048`.
    - **Turn ceiling:** `agents.defaults.timeoutSeconds` defaults to **48 hours** and is now **300**. The 120s LLM idle timeout never fired because tokens kept streaming. When the ceiling hits, Ollama cancels the request and WhatsApp gets the Hebrew timeout notice from `failure-notice.ts`. Don't lower it to ~120s: a legitimate Ollama turn takes 2–4.5 min, and a max-length reply took 276s in testing.
    - **Stalled-run abort:** `diagnostics.stuckSessionAbortMs: 300000`. The default logged `observe_only` every 6 minutes for 3 hours and never aborted.
    - This wasn't a stale lock: the session lane was held by a live run. The only lock file is the gateway's own PID lock, which OpenClaw clears itself, so don't add a lock-file purge.
    - Every MCP tool call is also capped at 30s by `tools/tool-timeout.ts`, with `manage_email` at 90s and `run_claude_code` on its own 10-minute limit. `npm run test:tool-timeout` checks it.
  - **2026-12-29: current chain** is `google/gemini-flash-lite-latest` → `google-backup/gemini-3.1-flash-lite` → `google-backup/gemini-flash-lite-latest` → `ollama/qwen2.5:7b`. `google-backup` is the same free key registered as a second provider: after a 503 OpenClaw puts the whole provider's auth in a ~30s cooldown, so a fallback on the same `google` provider was rejected without a request being sent. Its key comes from `~/.openclaw/bin/astra-gemini-key.sh`, which reads `.env`. `models.providers.ollama.timeoutSeconds` is 280, because the default 120s cut off every long local reply. Rollback copy: `~/.openclaw/openclaw.json.pre-google-backup-2026-12-29` (contains secrets).
  - **OpenClaw has its own cron, separate from `services/scheduler.ts`.** Six jobs from June 2026 (`morning_briefing`, `evening_summary`, `email_digest`, `budget_check`, `recurring_tasks`, `photo_organizer`) kept running 10 full agent turns a day (~25-45k input tokens each) on the shared Gemini key, and every one failed at delivery. Disabled 2026-12-29 (`openclaw cron list --all`); don't re-enable them, the scheduler does this work.
  - `generateContent` is served on **v1beta**, not v1.
  - The API intermittently returns a **404 with an empty body** for a model that works on retry. A genuine "model not found" always carries a JSON error body — `tools/gemini.ts` retries empty-bodied failures for this reason. Rapid back-to-back probing makes *every* model 404 this way for a minute or two, so an empty-bodied 404 storm means "you're being throttled", **not** "these models are retired".
  - **Privacy posture changed**: prompts (tasks, expenses, email digests, notes) now leave the machine and go to Google. This repo used to be local-only.
- After editing tools, rebuild and confirm the MCP server actually connects (a wrong `dist/...` path fails silently — the model just behaves as if it has no tools).
- `~/.openclaw/openclaw.json` is auto-managed by OpenClaw (it keeps timestamped `.bak`/`.last-good` copies). Prefer `openclaw` CLI commands (`openclaw mcp ...`, `openclaw models set/fallbacks add`) over hand-editing. As of 2026-08-06 the active chat channel is **WhatsApp** (`channels.whatsapp.enabled: true`, `+972539037993`) and since 2026-12-14 **Telegram is enabled too, for the owner only**, as the chat channel during WhatsApp outages (see the WhatsApp logouts bullet). `commands.ownerAllowFrom` lists both `telegram:1005480492` and the owner's WhatsApp number.
- **Debugging the live chat path**: the gateway's human-readable log is `~/Library/Logs/openclaw/gateway.log`; the full structured JSON log (one object per line, with the real provider error bodies) is `/tmp/openclaw/openclaw-<date>.log`. `openclaw agent -m "..." --agent main` runs a single turn through the real gateway + model chain without sending anything to a chat channel — the fastest way to tell "is the engine broken" from "is the channel broken".
- **Skills are loaded from `~/.openclaw/workspace/skills/`, NOT from this repo's `skills/`.** They are independent copies and they have silently drifted before (a stale live skill was pointing the model at an `assistant_utils(action="web_search")` action that no longer exists). Editing `skills/` here changes nothing until you copy it across — see `docs/TOOL-INVENTORY.md` §5 for the drift check.
  **A skill without YAML frontmatter (`name:` + `description:`) is silently ignored (found
  2026-12-29).** OpenClaw lists only skills that have it in the prompt's `<available_skills>`,
  and the model reads a SKILL.md only through that list. Until then none of Astra's skills had
  it, so the model worked from the tool descriptions alone. Check with `openclaw skills info
  <name> --agent main` ("Visible to model: yes"). The description decides when the model opens
  the file, so it should name the triggers. All of the owner's skills have one since 2026-12-29 (the guest's
  `nutrition` skill still doesn't). Keep descriptions short: they are in every prompt.
- **`web_search` runs on a local SearXNG** (`127.0.0.1:8888`, launchd `com.astra.searxng`) since 2026-08-06; DuckDuckGo IP-blocks this host and Gemini's Google Search grounding is blocked on the free-tier key. `json` must stay in SearXNG's `search.formats` or the provider silently gets HTML back. Details + gotchas in `docs/TOOL-INVENTORY.md` §8.
- **Unauthorized WhatsApp DMs never reach this repo (2026-09-21).** OpenClaw's WhatsApp plugin drops them inside `checkInboundAccessControl()` — its caller does `if (!access.allowed) return null` *before* dispatch — so no MCP tool, no `message:received` hook (it needs a `sessionKey`) and no agent ever sees a message from an unapproved number. Don't go looking for a place in `tools/` to answer them; there isn't one, and no config key customizes the pairing text. The polite Hebrew redirect is therefore a **patch to the installed plugin**, applied by `npm run patch:whatsapp` and living outside the repo under `~/.openclaw/npm/projects/openclaw-whatsapp-*/…/dist/access-control-*.js` — **re-run it after every `openclaw plugins update`, then restart the gateway** (`npm run patch:whatsapp:check` reports status). The patched code `require()`s `dist/unauthorized-notice.js`, which deliberately imports neither `config.ts` (dotenv would inject our `.env`, `PORT` included, into the gateway process) nor `storage.ts`; it fails closed and is rate-limited to one notice per sender per 7 days via the `unauthorized_sender_notices` table. The number it quotes is **`OWNER_PRIMARY_NUMBER` in `.env`**, not a literal — this repo is public, so don't hardcode it back; the module parses that one key out of the file itself rather than calling dotenv, and sends nothing at all if it's unset. Editing the text only needs `npm run build`, not a re-patch. Full write-up in `docs/WHATSAPP-UNAUTHORIZED-NOTICE.md`.
- **WhatsApp logouts and relinking from the phone (2026-11-12).** There were five full logouts (Jul 19 → Nov 12). Each was a `401 … (conflict)` in the early morning, shortly after a reconnect. OpenClaw treats it as terminal and wipes `credentials/whatsapp`. The likely driver is reconnect churn: about 14 reconnects a day, most of them the plugin's own hard-coded "app-silent" watchdog (status 499, after 2h without an inbound message, or 30 min right after a reconnect). `scripts/patch-whatsapp-watchdog.js` (in `npm run patch:whatsapp`) raises both windows to 8h; the 5-minute dead-transport check is untouched. When the scheduler's watchdog finds WhatsApp **logged out** (`linked=false`), `tools/whatsapp-relink.ts` sends the login QR to the owner's Telegram through the gateway RPC `web.login.start`/`web.login.wait`, and updates that same image as the code refreshes. A new QR is requested from the chat ("שלחי QR" → `assistant_utils` `whatsapp_qr`, which sets `relink.requested_at` for the scheduler). **Since 2026-12-14 OpenClaw's Telegram channel is on** (owner only: `dmPolicy: allowlist`, `allowFrom: ["1005480492"]`), so the owner can chat with Astra on Telegram during an outage. That's why the scheduler no longer polls the bot with `getUpdates`: two pollers on one bot conflict (409). During an outage `notifyOwner` sends regular messages to **Telegram only**; email is used just for the watchdog's single "down" notice and the "back" notice, both in Hebrew. **`web.login.start` stops the WhatsApp channel first, so never call it while linked**; `startRelink()` re-probes before each start, and `force` is never passed. Ruled out as causes: Mac sleep (`caffeinate`), a second gateway, the old listener, the `channels status` probe (no socket), and plugin updates (none since 2026-06-19).
- **Never `brew services start spotifyd`** — it regenerates the plist and drops `--config-path` (device then registers under the wrong name and every playback call fails) and `ProcessType Interactive` (the audio-stutter fix). Use `launchctl bootstrap` with `~/Library/LaunchAgents/homebrew.mxcl.spotifyd.plist`. See `docs/TOOL-INVENTORY.md` §9.

**Google Tasks needs user OAuth, not the service account (2026-10-13).** `tools/google-tasks.ts`
mirrors the queue to an "Astra Tasks" list. Calendar works off `data/service_account.json` only
because the calendar is *shared* with that account; Tasks has no sharing, so a service account
would write to its own invisible store. The mirror instead runs on a refresh token
(`data/google_tasks_token.json`, written once by `npm run auth:google-tasks` from a "Desktop app"
OAuth client in `data/google_oauth_client.json`; both gitignored). No token = silently off. SQLite
stays the source of truth: content flows Astra→Google on every `manage_tasks` write and on
reconcile (new rows, rollovers); only **completion** flows back, pulled by `list`/`suggest`/
`plan_day` (throttled to once per 2 min) and forced by the morning briefing. A task deleted in
Google is unlinked (`google_task_id = '-'`), never re-created. Every sync path is best-effort and
never fails the task action. The MCP server caches "no token" — restart the gateway after auth.
If the consent screen is left in "Testing" mode the refresh token dies after 7 days.

**Email triage is the scheduler's one path with an LLM in it (2026-11-04), and it's opt-in.**
`services/email-triage.ts` runs on its own timer in the scheduler process when
`EMAIL_TRIAGE_ENABLED=true`: every 15 min it classifies new unread mail from the last 24h and sends
one WhatsApp alert if a mail needs a decision or has an event within 48h; anything else is stored
in `email_triage` as metadata only. The night holds alerts (sent at 07:00); urgent mail is sent on Shabbat
too, and the Friday 18:00 mail update goes out although the quiet starts then (`services/quiet-rules.ts`). A pass with no new mail makes no Gemini call. A transient
model failure records nothing, so mail is retried; content the model can't classify becomes an alert.
**Email text is attacker-controlled, so it reaches the chat model only as a one-sentence summary**
from a separate tool-less `generateText()` call (`manage_email action="digest"`). The exception is
`action="read"`, which the user asks for to draft a reply. **There is deliberately no send tool:**
`manage_email` can't change the mailbox (deleting goes through a poll, see above) and replies are drafts the user sends themselves. A skill rule alone isn't
enforcement, so adding a send tool would need a code-level confirmation gate. The personal account
needs `IMAP_USER`/`IMAP_PASSWORD` in `.env`; with them empty, the 17:00 digest skips as if the inbox
were empty. **The university account uses the Gmail API, not IMAP**, because HUJI's Workspace blocks
App Passwords: `config.gmailAccounts` routes it in `email-fetcher.ts`, on a `gmail.readonly` token in
`data/gmail_huji_token.json` (gitignored) from `npm run auth:gmail:huji`. Its message ids are strings,
so `manage_email`'s `uid` is a string. The token is read per call, so no restart is needed after auth. `npm run test:email-triage -- --live` checks it on sample payloads (two Gemini requests).

**Email invitations become a calendar question (2026-11-15).** The same triage classifier also returns
an optional `invitation` (title, date, start/end, location; any future date, not only 48h). Valid ones
go to `email_invites`, and once per invitation (outside quiet hours) the owner gets "📅 היי, תרצה
שנוסיף את האירוע הזה ליומן?". An invitation that doesn't need a decision is not repeated in the urgent
alert. On "yes", the agent calls `manage_email` `invites` → `add_invite(invite_id)`, which inserts the
**stored** row (all-day supported, 1h default length), so the event isn't retyped from untrusted mail.
Nothing is added without his yes. Only new *unread* mail from the last 24h is scanned.
`npm run test:email-invites`.

**Transit uses a different Google credential than Calendar (2026-08-27).** `tools/transit.ts` calls
the Maps **Directions API**, which is key-authenticated (`GOOGLE_MAPS_API_KEY`) and does *not*
accept the service-account OAuth that `tools/calendar.ts` uses — so having Calendar working tells
you nothing about whether transit will. "Directions API" must be enabled on the Cloud project
separately or every call returns `REQUEST_DENIED`. With no key the tool degrades to a Hebrew
"not configured" message rather than throwing. `HOME_ADDRESS` is the default trip origin.
The Directions API also plans **forward only** — an `arrival_time`/`departure_time` in the past is
rejected, so the tool checks for that itself and answers in Hebrew instead of surfacing
`INVALID_REQUEST`.

## Secrets

`.env`, `data/service_account.json`, and `data/whatsapp_auth/` hold live credentials and are gitignored. The repo has prior GitGuardian history around `.env.immich` — keep real secrets in `.env*` (untracked) and only commit `.env*.example` templates.
