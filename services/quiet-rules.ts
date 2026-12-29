/** What still goes out during the owner's quiet hours (pure; scripts/test-polls.js). */
export type QuietReason = 'night' | 'shabbat' | '';

/** The last mail update of the week is Friday 18:00, exactly when the Shabbat quiet starts. */
export function mailUpdateAllowed(reason: QuietReason, dow: number, hour: number, scheduledHour: number): boolean {
    return reason === '' || (reason === 'shabbat' && dow === 5 && hour === scheduledHour);
}

/** Urgent mail is sent on Shabbat too (his request, 2026-12-29); only the night holds it. */
export const holdsUrgentMail = (reason: QuietReason) => reason === 'night';
