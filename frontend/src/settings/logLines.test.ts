import { describe, expect, it } from "vitest";
import {
  clearLog,
  CLEARED,
  countText,
  downloadName,
  downloadText,
  EMPTY_LOG,
  emptyText,
  isFiltered,
  LEVEL_CHOICES,
  levelLabel,
  levelTone,
  lineStamp,
  lineTime,
  MAX_LINES,
  mergeLines,
  NO_FILTER,
  NO_LINES,
  NO_MATCH,
  POLL_MS,
  restarted,
  shownLines,
  sourceChoices,
  visibleLines,
  type LogAnswer,
  type LogLine,
  type LogState,
} from "./logLines";

/** A line logged at 15:<minute>:00 in Stockholm on 23 December 2026. */
function line(seq: number, level: string, source: string, message: string, minute = seq): LogLine {
  const mm = String(minute % 60).padStart(2, "0");
  return { seq, level, source, message, time: `2026-12-23T15:${mm}:04.250000+01:00` };
}

/** The mockup's lines, oldest first. */
const LINES: LogLine[] = [
  line(1, "INFO", "AppCore", "Signed in: starting the tracker engine"),
  line(2, "INFO", "DevOps", "Granvik DevOps: connected"),
  line(3, "WARNING", "DevOps", "Acme Jira: the token expires in 12 days"),
  line(4, "INFO", "Database", "Backup saved: worktimer_20261223_1531.json.gz"),
  line(5, "ERROR", "DevOps", "Acme Jira: work item ACME-118 not found (404)"),
  line(6, "CRITICAL", "Database", "The database stopped answering"),
  line(7, "DEBUG", "AppCore", "Cache refreshed"),
];

/** The server's boot id while it runs; a restart draws another. */
const BOOT = "3f2a9c";

function answer(
  lines: LogLine[],
  last = lines.length ? lines[lines.length - 1].seq : 0,
  boot = BOOT,
): LogAnswer {
  return { lines, last, boot };
}

function seqs(lines: readonly LogLine[]): number[] {
  return lines.map((item) => item.seq);
}

describe("polling", () => {
  it("asks every 3 s, and keeps as many lines as the server", () => {
    expect(POLL_MS).toBe(3_000);
    expect(MAX_LINES).toBe(2_000);
  });
});

describe("merging the answers", () => {
  it("takes the first answer's lines and asks after the newest", () => {
    const state = mergeLines(EMPTY_LOG, 0, answer(LINES.slice(0, 3)));
    expect(seqs(state.lines)).toEqual([1, 2, 3]);
    expect(state.after).toBe(3);
    expect(state.cleared).toBeNull();
  });

  it("adds the lines after the newest, in seq order, and never one twice", () => {
    const first = mergeLines(EMPTY_LOG, 0, answer(LINES.slice(0, 3)));
    // An overlapping answer, out of order: only 4 and 5 are new.
    const next = mergeLines(first, 3, answer([LINES[4], LINES[2], LINES[3]], 5));
    expect(seqs(next.lines)).toEqual([1, 2, 3, 4, 5]);
    expect(next.after).toBe(5);
  });

  it("keeps the page as it is when nothing is new", () => {
    const first = mergeLines(EMPTY_LOG, 0, answer(LINES.slice(0, 3)));
    expect(mergeLines(first, 3, answer([], 3))).toBe(first);
  });

  it("keeps the newest 2,000 lines, asking after the newest", () => {
    const many = Array.from({ length: 1_500 }, (_, i) =>
      line(i + 1, "INFO", "AppCore", `#${i + 1}`),
    );
    const more = Array.from({ length: 800 }, (_, i) => line(i + 1_501, "INFO", "AppCore", "more"));
    const state = mergeLines(mergeLines(EMPTY_LOG, 0, answer(many)), 1_500, answer(more));
    expect(state.lines).toHaveLength(MAX_LINES);
    expect(state.lines[0].seq).toBe(301);
    expect(state.lines[MAX_LINES - 1].seq).toBe(2_300);
    expect(state.after).toBe(2_300);
  });

  it("keeps the boot of its last answer, also one without new lines", () => {
    const first = mergeLines(EMPTY_LOG, 0, answer([]));
    expect(first).toEqual({ ...EMPTY_LOG, boot: BOOT });
    expect(mergeLines(first, 0, answer([]))).toBe(first);
    expect(mergeLines(first, 0, answer(LINES.slice(0, 2))).boot).toBe(BOOT);
  });

  it("takes the first answer, with no boot kept yet, as no restart", () => {
    expect(EMPTY_LOG.boot).toBeNull();
    expect(restarted(EMPTY_LOG, 0, answer(LINES))).toBe(false);
    expect(seqs(mergeLines(EMPTY_LOG, 0, answer(LINES)).lines)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("starts again from 0 on another boot, also when its last is above the page's after", () => {
    // The page has 1-7 and a Clear mark; the server restarted, and its shared
    // seq has passed 7 already: the new process's lines 1-12, asked after 7.
    const state = clearLog(mergeLines(EMPTY_LOG, 0, answer(LINES)));
    const started = Array.from({ length: 12 }, (_, i) =>
      line(i + 1, "INFO", "AppCore", `New #${i + 1}`),
    );
    const restart = answer(started.slice(7), 12, "b71e04");
    expect(restarted(state, 7, answer([], 7))).toBe(false);
    expect(restarted(state, 7, restart)).toBe(true);

    const again = mergeLines(state, 7, restart);
    // Nothing kept, the answer's 8-12 neither: the page asks again from 0.
    expect(again).toEqual({ ...EMPTY_LOG, boot: "b71e04" });
    expect(again.lines).toEqual([]);

    const fresh = mergeLines(again, 0, answer(started, 12, "b71e04"));
    expect(restarted(again, 0, answer(started, 12, "b71e04"))).toBe(false);
    expect(seqs(visibleLines(fresh))).toEqual(seqs(started)); // the new process's 1-12
    expect(fresh.lines.map((item) => item.message)).not.toContain(LINES[0].message);
    expect(fresh.cleared).toBeNull();
  });

  it("also starts again from 0 when the server's newest seq is below the page's", () => {
    const state = clearLog(mergeLines(EMPTY_LOG, 0, answer(LINES)));
    expect(restarted(state, 7, answer([], 7))).toBe(false);
    expect(restarted(state, 7, answer([], 0))).toBe(true);
    expect(restarted(state, 7, answer([], 3))).toBe(true);
    expect(restarted(EMPTY_LOG, 0, answer([], 0))).toBe(false);

    const again = mergeLines(state, 7, answer([], 3));
    expect(again).toEqual({ ...EMPTY_LOG, boot: BOOT }); // nothing kept, from 0, no Clear mark
    const fresh = mergeLines(again, 0, answer([line(1, "INFO", "AppCore", "Started")]));
    expect(seqs(visibleLines(fresh))).toEqual([1]);
  });
});

describe("Clear", () => {
  it("takes the lines the page has out of the view, and lets new ones in", () => {
    const state = mergeLines(EMPTY_LOG, 0, answer(LINES.slice(0, 4)));
    const cleared = clearLog(state);
    expect(cleared.cleared).toBe(4);
    expect(cleared.lines).toEqual(state.lines); // the page keeps them; the server too
    expect(visibleLines(cleared)).toEqual([]);

    const next = mergeLines(cleared, 4, answer(LINES.slice(4, 6), 6));
    expect(seqs(visibleLines(next))).toEqual([5, 6]);
    expect(next.cleared).toBe(4);
  });

  it("before any line, still counts as a Clear", () => {
    expect(clearLog(EMPTY_LOG).cleared).toBe(0);
    expect(visibleLines(EMPTY_LOG)).toEqual([]);
  });
});

describe("the filters", () => {
  it("offers the mockup's three levels", () => {
    expect(LEVEL_CHOICES.map((choice) => choice.label)).toEqual([
      "All",
      "Warnings and errors",
      "Errors",
    ]);
  });

  it("shows every line, newest first, without a filter", () => {
    expect(seqs(shownLines(LINES, NO_FILTER))).toEqual([7, 6, 5, 4, 3, 2, 1]);
    expect(isFiltered(NO_FILTER)).toBe(false);
  });

  it("by level: warnings and errors, or errors alone (CRITICAL with them, DEBUG never)", () => {
    expect(seqs(shownLines(LINES, { ...NO_FILTER, level: "warnings" }))).toEqual([6, 5, 3]);
    expect(seqs(shownLines(LINES, { ...NO_FILTER, level: "errors" }))).toEqual([6, 5]);
    expect(isFiltered({ ...NO_FILTER, level: "errors" })).toBe(true);
  });

  it("by source", () => {
    expect(seqs(shownLines(LINES, { ...NO_FILTER, source: "DevOps" }))).toEqual([5, 3, 2]);
    expect(isFiltered({ ...NO_FILTER, source: "DevOps" })).toBe(true);
  });

  it("by a search over message and source, any case, spaces around it ignored", () => {
    expect(seqs(shownLines(LINES, { ...NO_FILTER, search: "  acme JIRA " }))).toEqual([5, 3]);
    expect(seqs(shownLines(LINES, { ...NO_FILTER, search: "database" }))).toEqual([6, 4]);
    expect(isFiltered({ ...NO_FILTER, search: "   " })).toBe(false);
    expect(isFiltered({ ...NO_FILTER, search: "x" })).toBe(true);
  });

  it("all three at once", () => {
    const filter = { level: "warnings" as const, source: "DevOps", search: "acme" };
    expect(seqs(shownLines(LINES, filter))).toEqual([5, 3]);
    expect(shownLines(LINES, { ...filter, search: "nothing like it" })).toEqual([]);
  });

  it("offers the sources the lines have, A to Z, and keeps the chosen one", () => {
    expect(sourceChoices(LINES, null)).toEqual(["AppCore", "Database", "DevOps"]);
    expect(sourceChoices(LINES.slice(0, 1), null)).toEqual(["AppCore"]);
    expect(sourceChoices([], "DevOps")).toEqual(["DevOps"]); // after a Clear
    expect(sourceChoices([], null)).toEqual([]);
  });
});

describe("the texts", () => {
  it("counts the lines shown of those in the view, as the mockup words it", () => {
    expect(countText(3, 12)).toBe(
      "Showing 3 of 12 lines, newest first. WorkTimer keeps your last 2,000 lines while it runs.",
    );
    expect(countText(1, 1)).toBe(
      "Showing 1 of 1 line, newest first. WorkTimer keeps your last 2,000 lines while it runs.",
    );
    expect(countText(0, 0)).toBe(
      "Showing 0 of 0 lines, newest first. WorkTimer keeps your last 2,000 lines while it runs.",
    );
    expect(countText(1_234, 2_000)).toMatch(/^Showing 1,234 of 2,000 lines,/);
  });

  it("says why nothing shows: no match, cleared, or nothing yet", () => {
    const state: LogState = mergeLines(EMPTY_LOG, 0, answer(LINES));
    expect(NO_MATCH).toBe("No lines match. Change the level, the source or the search.");
    expect(CLEARED).toBe("Cleared. New lines show up here as they come.");
    expect(emptyText({ ...NO_FILTER, search: "x" }, state)).toBe(NO_MATCH);
    expect(emptyText({ ...NO_FILTER, search: "x" }, clearLog(state))).toBe(NO_MATCH);
    expect(emptyText(NO_FILTER, clearLog(state))).toBe(CLEARED);
    expect(emptyText(NO_FILTER, EMPTY_LOG)).toBe(NO_LINES);
  });

  it("names the levels as the mockup's narrow column does, and colours them as D13", () => {
    expect(["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"].map(levelLabel)).toEqual([
      "DEBUG",
      "INFO",
      "WARN",
      "ERROR",
      "CRIT",
    ]);
    expect(["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"].map(levelTone)).toEqual([
      "debug",
      "info",
      "warning",
      "error",
      "error",
    ]);
    expect(levelLabel("NOTICE")).toBe("NOTICE");
    expect(levelTone("NOTICE")).toBe("info");
  });

  it("shows the time on the user's clock as the API gives it, never this browser's", () => {
    expect(lineTime(LINES[0])).toBe("15:01:04");
    expect(lineStamp(LINES[0])).toBe("2026-12-23 15:01:04");
    const utc = { ...LINES[0], time: "2026-12-23T14:01:04Z" };
    expect(lineTime(utc)).toBe("14:01:04");
    expect(lineStamp(utc)).toBe("2026-12-23 14:01:04");
    const whole = { ...LINES[0], time: "2026-12-23T09:05:00-05:00" };
    expect(lineTime(whole)).toBe("09:05:00");
  });
});

describe("Download", () => {
  it("writes the lines given, in their order, one a line with the columns lined up", () => {
    const shown = shownLines(LINES.slice(0, 5), NO_FILTER);
    expect(downloadText(shown)).toBe(
      "2026-12-23 15:05:04  ERROR     DevOps    Acme Jira: work item ACME-118 not found (404)\n" +
        "2026-12-23 15:04:04  INFO      Database  Backup saved: worktimer_20261223_1531.json.gz\n" +
        "2026-12-23 15:03:04  WARNING   DevOps    Acme Jira: the token expires in 12 days\n" +
        "2026-12-23 15:02:04  INFO      DevOps    Granvik DevOps: connected\n" +
        "2026-12-23 15:01:04  INFO      AppCore   Signed in: starting the tracker engine\n",
    );
  });

  it("writes CRITICAL in full, and nothing for no lines", () => {
    expect(downloadText([LINES[5]])).toBe(
      "2026-12-23 15:06:04  CRITICAL  Database  The database stopped answering\n",
    );
    expect(downloadText([])).toBe("");
  });

  it("names the file by now on the user's clock", () => {
    // 14:42 UTC on 23 December 2026: 15:42 in Stockholm, 09:42 in New York.
    const now = Date.UTC(2026, 11, 23, 14, 42, 30);
    expect(downloadName(now, "Europe/Stockholm")).toBe("worktimer_log_2026-12-23_1542.txt");
    expect(downloadName(now, "America/New_York")).toBe("worktimer_log_2026-12-23_0942.txt");
    // Past midnight there: the next day.
    expect(downloadName(now, "Pacific/Kiritimati")).toBe("worktimer_log_2026-12-24_0442.txt");
  });

  it("names none while the zone is not known, or not known here", () => {
    const now = Date.UTC(2026, 11, 23, 14, 42);
    expect(downloadName(now, undefined)).toBeNull();
    expect(downloadName(now, "Not/A_Zone")).toBeNull();
  });
});
