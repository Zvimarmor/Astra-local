import { getCalendarClient } from './google-auth';
import { config } from './config';
import { addDays, parseTimeInput, toLocalIso } from './local-time';

/**
 * Google Calendar Tools
 *
 * Ported from the AWS WhatsApp Bot — identical functionality.
 * Uses the same service account and calendar ID.
 */

const TIMEZONE = config.timezone;

/** Compact a raw Google event into the few fields the model actually needs. */
function compactEvent(e: any) {
    return {
        id: e.id,
        title: e.summary || '(no title)',
        start: e.start?.dateTime || e.start?.date || null,
        end: e.end?.dateTime || e.end?.date || null,
        all_day: Boolean(e.start?.date && !e.start?.dateTime),
        location: e.location || undefined,
        colorId: e.colorId || undefined,
    };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Resolve an event id or part of a title to exactly one upcoming event. A title that matches
 * several returns the candidates: neither a delete nor a move may guess.
 */
async function resolveEvent(calendar: any, needle: string): Promise<{ raw?: any; result?: Record<string, any> }> {
    const res = await calendar.events.list({
        calendarId: config.calendarId,
        timeMin: new Date().toISOString(),
        timeZone: TIMEZONE,
        maxResults: 250,
        singleEvents: true,
        orderBy: 'startTime',
    });
    const upcoming = (res.data.items || []) as any[];
    const byId = upcoming.find(e => e.id === needle);
    if (byId) return { raw: byId };
    const matches = upcoming.filter(e => String(e.summary || '').toLowerCase().includes(needle.toLowerCase()));
    if (!matches.length) return { result: { status: 'error', error: `No upcoming event matching "${needle}".` } };
    if (matches.length > 1) {
        return { result: {
            status: 'ambiguous',
            message: `${matches.length} upcoming events match "${needle}" — nothing was changed. Ask which one, then pass its id.`,
            events: matches.slice(0, 10).map(compactEvent),
        } };
    }
    return { raw: matches[0] };
}

export const calendarTools = {
    list_calendar_events: {
        name: "list_calendar_events",
        description: "List upcoming events from the user's Google Calendar.",
        parameters: {
            type: "object",
            properties: {
                maxResults: { type: "number", description: "Number of events to return (default: 10, or 50 with a date range)" },
                from: { type: "string", description: "First day, YYYY-MM-DD (default: now)" },
                to: { type: "string", description: "Last day, inclusive, YYYY-MM-DD" },
                query: { type: "string", description: "Only events containing this text" }
            }
        },
        execute: async (args: any) => {
            try {
                for (const k of ['from', 'to']) {
                    if (args[k] && !(DATE.test(args[k]) && parseTimeInput(`${args[k]}T00:00:00`) !== null)) {
                        return { status: "error", error: `${k} must be a date as YYYY-MM-DD.` };
                    }
                }
                if (args.from && args.to && args.to < args.from) return { status: "error", error: "to is before from." };
                const midnight = (d: string) => new Date(parseTimeInput(`${d}T00:00:00`)! * 1000).toISOString();
                const calendar = getCalendarClient();
                const res = await calendar.events.list({
                    calendarId: config.calendarId,
                    timeMin: args.from ? midnight(args.from) : new Date().toISOString(),
                    timeMax: args.to ? midnight(addDays(args.to, 1)) : undefined,
                    q: args.query || undefined,
                    timeZone: TIMEZONE,
                    maxResults: args.maxResults || (args.from || args.to ? 50 : 10),
                    singleEvents: true,
                    orderBy: 'startTime',
                });
                const events = (res.data.items || []).map(compactEvent);
                return { status: "success", count: events.length, events };
            } catch (err: any) {
                console.error("[Calendar] Error listing events:", err.message);
                return { status: "error", error: err.message };
            }
        }
    },

    add_calendar_event: {
        name: "add_calendar_event",
        description: "Add a new event to the user's Google Calendar. Times should be in ISO format.",
        parameters: {
            type: "object",
            properties: {
                summary: { type: "string", description: "Title of the event" },
                location: { type: "string", description: "Location or meeting link" },
                description: { type: "string", description: "Notes for the event" },
                startDateTime: { type: "string", description: "ISO start time, e.g. 2026-04-21T14:00:00" },
                endDateTime: { type: "string", description: "ISO end time, e.g. 2026-04-21T15:00:00" },
                colorId: { type: "string", description: "Google Calendar colorId (1-11) for context-aware color coding" }
            },
            required: ["summary", "startDateTime", "endDateTime"]
        },
        execute: async (args: any) => {
            if (typeof args.summary !== 'string' || typeof args.startDateTime !== 'string' || typeof args.endDateTime !== 'string') {
                return { status: "error", error: "Invalid argument format. summary, startDateTime, and endDateTime must be strings." };
            }

            try {
                const calendar = getCalendarClient();
                const res = await calendar.events.insert({
                    calendarId: config.calendarId,
                    requestBody: {
                        summary: args.summary,
                        location: args.location,
                        description: args.description,
                        start: { dateTime: args.startDateTime, timeZone: TIMEZONE },
                        end: { dateTime: args.endDateTime, timeZone: TIMEZONE },
                        colorId: args.colorId || undefined,
                    },
                });
                console.log(`[Calendar] Added event: "${args.summary}" at ${args.startDateTime}`);
                return { status: "success", message: `Added "${args.summary}"`, event: compactEvent(res.data) };
            } catch (err: any) {
                console.error(`[Calendar] Failed to add event "${args.summary}":`, err.message);
                return { status: "error", error: err.message };
            }
        }
    },

    update_calendar_event: {
        name: "update_calendar_event",
        description: "Move, rename or edit one event. Only the given fields change; a new start alone keeps the length.",
        parameters: {
            type: "object",
            properties: {
                eventId: { type: "string", description: "Google event id, or part of the event title" },
                startDateTime: { type: "string" }, endDateTime: { type: "string" },
                summary: { type: "string" }, location: { type: "string" }, description: { type: "string" }, colorId: { type: "string" }
            },
            required: ["eventId"]
        },
        execute: async (args: any) => {
            const needle = String(args.eventId || '').trim();
            if (!needle) return { status: "error", error: "eventId must be an event id or part of the title." };
            const patch: any = {};
            for (const k of ['summary', 'location', 'description', 'colorId']) if (args[k] !== undefined) patch[k] = args[k];
            const start = parseTimeInput(args.startDateTime), end = parseTimeInput(args.endDateTime);
            if ((args.startDateTime && start === null) || (args.endDateTime && end === null)) {
                return { status: "error", error: "Could not read the new time. Use ISO, e.g. 2026-06-23T16:00:00. Nothing was changed." };
            }
            if (!Object.keys(patch).length && start === null && end === null) return { status: "error", error: "Nothing to change: pass a new start, end, title, location, description or colorId." };
            try {
                const calendar = getCalendarClient();
                const found = await resolveEvent(calendar, needle);
                if (!found.raw) return found.result!;
                const before = compactEvent(found.raw);
                if (start !== null || end !== null) {
                    const oldStart = before.all_day ? null : parseTimeInput(before.start);
                    const oldEnd = before.all_day ? null : parseTimeInput(before.end);
                    const s = start ?? oldStart;
                    if (s === null) return { status: "error", error: "This is an all-day event; pass a start time to turn it into a timed one." };
                    const e = end ?? s + (oldStart !== null && oldEnd !== null ? oldEnd - oldStart : 3600);
                    if (e <= s) return { status: "error", error: "The event would end before it starts. Nothing was changed." };
                    // date: null clears the all-day form when an all-day event gets a time.
                    patch.start = { dateTime: toLocalIso(s), timeZone: TIMEZONE, date: null };
                    patch.end = { dateTime: toLocalIso(e), timeZone: TIMEZONE, date: null };
                }
                const res = await calendar.events.patch({ calendarId: config.calendarId, eventId: found.raw.id, requestBody: patch });
                return { status: "success", message: `Updated "${before.title}"`, before, event: compactEvent(res.data) };
            } catch (err: any) {
                console.error(`[Calendar] Failed to update event "${needle}":`, err.message);
                return { status: "error", error: err.message };
            }
        }
    },

    delete_calendar_event: {
        name: "delete_calendar_event",
        description:
            "Delete an event from the user's Google Calendar. Accepts either a Google event id " +
            "(as returned by list_calendar_events) or part of the event title. A title that matches " +
            "more than one upcoming event deletes nothing and returns the candidates to choose from.",
        parameters: {
            type: "object",
            properties: {
                eventId: { type: "string", description: "Google event id, or part of the event title" }
            },
            required: ["eventId"]
        },
        execute: async (args: any) => {
            if (typeof args.eventId !== 'string' || args.eventId.trim() === '') {
                return { status: "error", error: "eventId must be a non-empty string (event id or part of the title)." };
            }
            const needle = args.eventId.trim();

            try {
                const calendar = getCalendarClient();

                const found = await resolveEvent(calendar, needle);
                if (!found.raw) return found.result!;
                const target = compactEvent(found.raw);

                await calendar.events.delete({ calendarId: config.calendarId, eventId: target.id! });
                console.log(`[Calendar] Deleted event: "${target.title}" at ${target.start}`);
                return { status: "success", message: `Deleted "${target.title}"`, event: target };
            } catch (err: any) {
                console.error(`[Calendar] Failed to delete event "${needle}":`, err.message);
                return { status: "error", error: err.message };
            }
        }
    }
};
