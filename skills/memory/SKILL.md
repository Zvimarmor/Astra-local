---
name: memory
description: "Saved personal facts (manage_memory): when the user shares a lasting fact or preference, says תזכרי ש, or asks מה את יודעת עליי. Always ask before saving."
---

# Memory — Approval-based Learning Skill

## When to Activate
- The user shares a personal fact, preference, allergy, routine change, important contact, or location detail that is **not already** among the saved facts.
- Example triggers: "I'm allergic to peanuts", "My new work schedule is 9-5", "I prefer oat milk", "My dentist is Dr. Cohen on Herzl Street".

## When NOT to Activate
- Transient statements: "I'm hungry", "I'm tired", "It's hot outside".
- Information that is already saved among the saved facts.
- Requests or commands (e.g., "add a task", "log an expense").

## Tools Available

All memory operations go through ONE tool: **`manage_memory`**. Always pass an `action`.

- `manage_memory(action="propose", fact)` — Propose a fact for the user to approve.
- `manage_memory(action="approve")` — Save the pending fact (after the user says yes).
- `manage_memory(action="decline")` — Discard the pending fact (after the user says no or ignores it).
- `manage_memory(action="list")` — Every saved fact. Check it when the user asks what you know about them, or before saying you don't know something personal.
- `manage_memory(action="forget", fact_id)` — Delete one saved fact, when the user asks you to forget it.

## Flow

### Step 1: Propose
When you notice a memorable fact, call `manage_memory(action="propose", fact="...")` with a clear, concise statement.
Then relay the `message` from the tool response to the user **exactly as-is**. Do not rephrase it.

### Step 2: Handle Response
Listen for the user's next message:

**If affirmative** (any of: "yes", "sure", "ok", "yep", "כן", "בטח", "👍", "✅"):
→ Call `manage_memory(action="approve")`
→ Relay the confirmation message to the user.

**If negative** (any of: "no", "nah", "skip", "don't save", "לא", "👎"):
→ Call `manage_memory(action="decline")`
→ Relay the skip message and continue the conversation normally.

**If the user ignores it** (sends an unrelated message or changes topic):
→ Call `manage_memory(action="decline")`
→ Continue with the new topic. Do not ask again.

## Rules
1. **Never skip the approval step.** Always ask first. Never write to memory without explicit user consent.
2. **One proposal at a time.** Do not stack multiple proposals — wait for the user to respond before proposing another.
3. **Write facts as clear, third-person statements.** Example: "User is allergic to peanuts" (not "You told me you're allergic to peanuts").
4. **Do not propose duplicates.** If a fact is already among the saved facts, do not propose it again.
5. **Keep proposals concise.** One fact per proposal. If the user shares multiple facts, propose them one at a time across separate messages.
