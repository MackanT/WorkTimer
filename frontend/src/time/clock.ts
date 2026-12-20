/**
 * The user's clock (CLAUDE.md "The clock and time zones"; spec
 * next-ui-build-2 C4): calendar time on the clock of the user's zone (an IANA
 * name, from /api/me), never this browser's own. One copy for the forms and
 * the stop dialog (ticket 07): the day and time at an instant there, the
 * instant a day and a time there stand for, as the server reads them (an end
 * time read after its start, build 3's decision 45, and a start typed from a
 * past time read at now, decision 47), today there, and how far ahead of now a
 * time may be.
 */

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/**
 * How far ahead of now a time picked on the user's clock may be: the
 * server's 2 minutes for a start (spec B6, decision 34; src/clock.py's
 * AHEAD_LIMIT).
 */
export const AHEAD_MS = 2 * MINUTE_MS;

/** A moment on a clock: its day (YYYY-MM-DD) and its time (HH:MM). */
export interface WallClock {
  date: string;
  time: string;
}

const clocks = new Map<string, Intl.DateTimeFormat | null>();

/** The clock of `zone` (an IANA name); null for a zone this browser does not know. */
export function clockOf(zone: string): Intl.DateTimeFormat | null {
  let format = clocks.get(zone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      format = null;
    }
    clocks.set(zone, format);
  }
  return format;
}

/**
 * The day and time at `instant` (ms) on the clock of `zone` (an IANA name):
 * undefined while the zone is not known, and for one this browser does not
 * know. Never this browser's own clock.
 */
export function wallClockAt(instant: number, zone: string | undefined): WallClock | undefined {
  const format = zone === undefined ? null : clockOf(zone);
  if (!format) return undefined;
  const parts: Record<string, string> = {};
  for (const part of format.formatToParts(new Date(instant))) parts[part.type] = part.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

/** Today on the clock of `zone`, YYYY-MM-DD; "" while the zone is not known, or not known here. */
export function todayIn(zone: string | undefined, now: number = Date.now()): string {
  return wallClockAt(now, zone)?.date ?? "";
}

/** A day and a time read as if on UTC's clock (ms); NaN for one not complete. */
export function asUtc({ date, time }: WallClock): number {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const clock = /^(\d{2}):(\d{2})/.exec(time);
  if (!day || !clock) return NaN;
  return Date.UTC(+day[1], +day[2] - 1, +day[3], +clock[1], +clock[2]);
}

/** How far the clock of `zone` is ahead of UTC at `instant`, in ms (0 for a zone not known). */
export function offsetAt(instant: number, zone: string): number {
  const wall = wallClockAt(instant, zone);
  const minute = Math.floor(instant / MINUTE_MS) * MINUTE_MS;
  return wall ? asUtc(wall) - minute : 0;
}

/**
 * The instant (ms) a day and a time on the clock of `zone` stand for, as the
 * server reads them (Python's zoneinfo, fold 0): in the hour a clock change
 * repeats, its first time; in the hour one skips, with the offset before the
 * change. NaN for a day or time not complete.
 */
export function instantOf(wall: WallClock, zone: string): number {
  const utc = asUtc(wall);
  if (Number.isNaN(utc)) return NaN;
  const before = utc - offsetAt(utc - DAY_MS, zone);
  const after = utc - offsetAt(utc + DAY_MS, zone);
  const real = [before, after].filter((instant) => instant + offsetAt(instant, zone) === utc);
  return real.length ? Math.min(...real) : before;
}

/**
 * The instant (ms) a typed end time stands for, read after `start` (ms), as
 * the server reads it (decision 45; src/clock.py's end_instant): instantOf's
 * first pass, unless that is before `start`; then, in the hour the autumn
 * change repeats, its second pass when that is not before `start`. Any other
 * time reads as instantOf reads it. The caller refuses an end the rule still
 * puts before its start. NaN for a day or time not complete.
 */
export function endInstantOf(wall: WallClock, zone: string, start: number): number {
  const first = instantOf(wall, zone);
  if (!(first < start)) return first;
  const utc = asUtc(wall);
  const second = utc - offsetAt(utc + DAY_MS, zone); // with the offset after a change
  const repeated = second > first && second + offsetAt(second, zone) === utc;
  return repeated && second >= start ? second : first;
}

/**
 * The instant (ms) a typed start stands for, read at `now` (ms), as the server
 * reads it (decision 47; src/clock.py's start_instant): in the hour the autumn
 * change repeats, its second pass, the later of its two times, when that is
 * not more than AHEAD_MS ahead of `now`; else instantOf's first pass. Any
 * other time reads as instantOf reads it. The caller refuses a start the rule
 * still puts more than AHEAD_MS ahead. NaN for a day or time not complete.
 */
export function startInstantOf(wall: WallClock, zone: string, now: number): number {
  const first = instantOf(wall, zone);
  if (Number.isNaN(first)) return NaN;
  const utc = asUtc(wall);
  const second = utc - offsetAt(utc + DAY_MS, zone); // with the offset after a change
  const repeated = second > first && second + offsetAt(second, zone) === utc;
  return repeated && !isTooFarAhead(second, now) ? second : first;
}

/** The 2-minute check: `instant` is more than AHEAD_MS after `now` (both ms). */
export function isTooFarAhead(instant: number, now: number): boolean {
  return instant - now > AHEAD_MS;
}
