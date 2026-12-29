---
name: daily_briefing
description: "On-demand daily summary in chat: סיכום יומי, מה יש לי היום, בריפינג, daily summary. Which tools to call and the Hebrew format."
---

# Daily Briefing Skill

The 08:00 briefing is sent by the background scheduler, not by you. This skill is for when the user
asks for one in chat: "סיכום יומי", "מה יש לי היום?", "בריפינג".

## Tools
- `manage_calendar(action="list", from=<today>, to=<today>)`
- `manage_tasks(action="list", filter="today")`

## Format: short
The user asked for short, clear, focused messages. Hebrew only, at most about 12 lines:
```
📅 *ביומן*
• 10:00 פגישת צוות
• 15:00 הרצאה

🎯 *הכי חשוב היום*
• לסיים את המצגת
• לשלוח טופס 📌 דד-ליין היום
ועוד 9 פתוחות
```
- Three tasks at most, plus every missed or same-day deadline. Then a count of the rest.
- Full list only when asked ("תראי לי הכול").
- No greeting paragraphs, habits, money or motivation lines. No task ids unless asked.
- Only a missed hard `deadline` is late. A rolled-over task is not "באיחור".
- If a tool failed, say so in one line. Never write "no events" when the calendar wasn't read.
