/**
 * How near a tracker token's expiry is (spec next-ui-build-3, C8), for the
 * token warning (TokenWarning.tsx) and the Trackers list (TrackersList.tsx):
 * one copy since ticket 16. The levels are NiceGUI's token_expiry_level
 * (src/helpers.py): expired once the day has passed, critical within 7 days,
 * warning within 30, else ok. Days are counted on the user's calendar: the
 * caller gives today from their zone (clock.ts's todayIn), never this
 * browser's.
 */

/** A token expiring within this many days is warned about, in amber. */
export const WARN_DAYS = 30;
/** Within this many days, or once expired, the warning is red. */
export const CRITICAL_DAYS = 7;

/**
 * How near a token's expiry is, as NiceGUI's token_expiry_level judges it:
 * expired (past), critical (7 days or fewer), warning (30 or fewer), ok.
 */
export type ExpiryLevel = "expired" | "critical" | "warning" | "ok";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const DAY_MS = 24 * 60 * 60 * 1000;

/** The level of a token that expires `days` from today (negative once it has passed). */
export function expiryLevel(days: number): ExpiryLevel {
  if (days < 0) return "expired";
  if (days <= CRITICAL_DAYS) return "critical";
  if (days <= WARN_DAYS) return "warning";
  return "ok";
}

/** Whole days from `today` to `day`, both YYYY-MM-DD; negative once it has passed. */
export function daysFrom(today: string, day: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
}

/** "2026-11-05" → "5 Nov 2026", as the Trackers list and the warning show a day. */
export function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}
