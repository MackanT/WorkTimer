import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, REVOKE_FILE_AFTER_MS } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  ALL_SOURCES,
  CLEAR,
  DOWNLOAD,
  LIVE,
  LogSection,
  PAUSE,
  PAUSED,
  RESUME,
} from "./LogSection";
import { CLEARED, CLEARED_NOTE, NO_LINES, NO_MATCH, POLL_MS, type LogLine } from "./logLines";

type Me = components["schemas"]["Me"];

/** Wednesday 23 December 2026, 15:42:30 in Stockholm (the mockup's). */
const NOW = new Date("2026-12-23T14:42:30Z");

const ME: Me = {
  user_key: 1,
  is_owner: true,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.9.0",
  accent: "amber",
};

/** A line logged at 15:20:<seq> in Stockholm. */
function line(seq: number, level: string, source: string, message: string): LogLine {
  const ss = String(seq % 60).padStart(2, "0");
  return { seq, level, source, message, time: `2026-12-23T15:20:${ss}.500000+01:00` };
}

const LINES: LogLine[] = [
  line(1, "INFO", "AppCore", "Signed in: starting the tracker engine"),
  line(2, "INFO", "DevOps", "Granvik DevOps: connected"),
  line(3, "WARNING", "DevOps", "Acme Jira: the token expires in 12 days"),
  line(4, "ERROR", "DevOps", "Acme Jira: work item ACME-118 not found (404)"),
  line(5, "DEBUG", "Database", "Pool warmed up"),
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Server {
  /** The user's buffer, oldest first. */
  lines: LogLine[];
  /** The server's boot id: another after a restart. */
  boot: string;
  /** The `after` of each GET /api/log, in order. */
  asked: number[];
  /** Every request: method and path. */
  requests: string[];
  /** An answer instead of the buffer's, for the next GET /api/log. */
  next?: () => Response | Promise<Response>;
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockServer(lines: LogLine[] = LINES): Server {
  server = { lines: [...lines], boot: "first-boot", asked: [], requests: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      server.requests.push(`${method} ${url.pathname}`);
      if (method === "GET" && url.pathname === "/api/me") return json(ME);
      if (method === "GET" && url.pathname === "/api/log") {
        const after = Number(url.searchParams.get("after"));
        server.asked.push(after);
        const answer = server.next;
        server.next = undefined;
        if (answer) return answer();
        const kept = server.lines;
        return json({
          lines: kept.filter((item) => item.seq > after),
          last: kept.length ? kept[kept.length - 1].seq : 0,
          boot: server.boot,
        });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
  return server;
}

/** A line enters the user's buffer. */
function log(item: LogLine) {
  server.lines.push(item);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function user() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

/** The section, its first answer shown. */
async function renderLog() {
  const queryClient = createQueryClient();
  queryClient.setQueryData(["me"], ME);
  const view = render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={queryClient}>
        <LogSection />
      </QueryClientProvider>
    </FluentProvider>,
  );
  await screen.findByRole("log", { name: "Log lines, newest first" });
  return view;
}

function lines() {
  return screen.getByRole("log", { name: "Log lines, newest first" });
}

/** The lines shown, top to bottom, each "time level source message". */
function rows(): string[] {
  return [...lines().querySelectorAll("[data-seq]")].map((row) =>
    [...row.children].map((cell) => cell.textContent).join(" "),
  );
}

function countLine() {
  return screen.getByText(/^Showing \d+ of \d+ lines?, newest first\./);
}

/** The next poll: POLL_MS later, its answer shown. */
async function nextPoll() {
  const before = server.asked.length;
  await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
  await waitFor(() => expect(server.asked.length).toBeGreaterThan(before));
  await act(() => vi.advanceTimersByTimeAsync(0));
}

describe("the lines", () => {
  it("shows the user's lines newest first: time, level, source and message", async () => {
    mockServer();
    await renderLog();

    expect(rows()).toEqual([
      "15:20:05 DEBUG Database Pool warmed up",
      "15:20:04 ERROR DevOps Acme Jira: work item ACME-118 not found (404)",
      "15:20:03 WARN DevOps Acme Jira: the token expires in 12 days",
      "15:20:02 INFO DevOps Granvik DevOps: connected",
      "15:20:01 INFO AppCore Signed in: starting the tracker engine",
    ]);
    expect(countLine()).toHaveTextContent(
      "Showing 5 of 5 lines, newest first. WorkTimer keeps your last 2,000 lines while it runs.",
    );
    expect(server.asked).toEqual([0]);
  });

  it("colours the levels as D13: INFO grey, WARNING yellow, ERROR and CRITICAL red, DEBUG dim", async () => {
    mockServer([...LINES, line(6, "CRITICAL", "Database", "Stopped answering")]);
    await renderLog();

    const colour = (level: string) =>
      (lines().querySelector(`[data-level="${level}"]`) as HTMLElement).style.color;
    expect(colour("INFO")).toBe("rgb(148, 163, 184)"); // slate-400
    expect(colour("WARNING")).toBe("rgb(253, 224, 71)");
    expect(colour("ERROR")).toBe("rgb(248, 113, 113)");
    expect(colour("CRITICAL")).toBe("rgb(248, 113, 113)");
    expect(colour("DEBUG")).toBe("rgb(100, 116, 139)"); // slate-500
    expect(lines().querySelector('[data-level="CRITICAL"]')).toHaveTextContent("CRIT");
  });

  it("says so when the user has no lines yet", async () => {
    mockServer([]);
    await renderLog();

    expect(rows()).toEqual([]);
    expect(lines()).toHaveTextContent(NO_LINES);
    expect(countLine()).toHaveTextContent(/^Showing 0 of 0 lines, newest first\./);
  });
});

describe("polling", () => {
  it("asks after the newest seq every 3 s, the new lines on top", async () => {
    mockServer();
    await renderLog();

    log(line(6, "INFO", "AppCore", "Timer started: Demo Webshop · Checkout"));
    await nextPoll();

    expect(server.asked).toEqual([0, 5]);
    expect(rows()[0]).toBe("15:20:06 INFO AppCore Timer started: Demo Webshop · Checkout");
    expect(rows()).toHaveLength(6);

    await nextPoll();
    expect(server.asked).toEqual([0, 5, 6]);
    expect(rows()).toHaveLength(6); // nothing new, nothing twice
  });

  it("waits while the browser tab is hidden, and asks at once when it is shown again", async () => {
    mockServer();
    await renderLog();
    let state: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    document.dispatchEvent(new Event("visibilitychange"));

    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 4));
    expect(server.asked).toEqual([0]); // nothing asked while hidden

    log(line(6, "INFO", "AppCore", "Back"));
    state = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(rows()[0]).toBe("15:20:06 INFO AppCore Back"));
    expect(server.asked).toEqual([0, 5]);
  });

  it("starts again from 0 when the server restarted", async () => {
    mockServer();
    await renderLog();

    // The server restarted: its new buffer's newest seq is below the page's.
    server.lines = [
      line(1, "INFO", "AppCore", "WorkTimer started"),
      line(2, "INFO", "DevOps", "Hi"),
    ];
    await nextPoll();

    await waitFor(() =>
      expect(rows()).toEqual([
        "15:20:02 INFO DevOps Hi",
        "15:20:01 INFO AppCore WorkTimer started",
      ]),
    );
    expect(server.asked).toEqual([0, 5, 0]); // again from 0, at once
  });

  it("starts again from 0 when the server restarted with another boot, its last above the page's", async () => {
    mockServer();
    await renderLog();

    // The server restarted, and the seq every user shares has passed the
    // page's 5 already: its own lines run 1-8, and asked after 5 it would
    // answer only 6-8.
    server.boot = "second-boot";
    server.lines = Array.from({ length: 8 }, (_, i) =>
      line(i + 1, "INFO", "AppCore", `New process #${i + 1}`),
    );
    await nextPoll();

    await waitFor(() => expect(rows()).toHaveLength(8));
    expect(rows()).toEqual(
      [...server.lines].reverse().map((item) => `15:20:0${item.seq} INFO AppCore ${item.message}`),
    );
    expect(lines()).not.toHaveTextContent("Signed in: starting the tracker engine");
    expect(server.asked).toEqual([0, 5, 0]); // again from 0, at once

    log(line(9, "INFO", "AppCore", "Still the second boot"));
    await nextPoll();
    expect(server.asked).toEqual([0, 5, 0, 8]);
    expect(rows()[0]).toBe("15:20:09 INFO AppCore Still the second boot");
  });

  it("shows a failed request's error and goes on polling", async () => {
    mockServer();
    await renderLog();

    server.next = () => json({ detail: "The log is not there" }, 500);
    await nextPoll();
    expect(await screen.findByText("The log is not there")).toBeInTheDocument();
    expect(rows()).toHaveLength(5); // the lines stay

    log(line(6, "INFO", "AppCore", "Fine again"));
    await nextPoll();
    await waitFor(() => expect(screen.queryByText("The log is not there")).toBeNull());
    expect(rows()[0]).toBe("15:20:06 INFO AppCore Fine again");
  });

  it("stops once the tab is signed out", async () => {
    mockServer();
    await renderLog();

    server.next = () => json({ detail: "Not signed in" }, 401);
    await nextPoll();
    const asked = server.asked.length;
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 4));
    expect(server.asked).toHaveLength(asked);
  });

  it("stops when the section is no longer shown", async () => {
    mockServer();
    const view = await renderLog();

    view.unmount();
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 4));
    expect(server.asked).toEqual([0]);
  });
});

describe("Pause and Resume", () => {
  it("holds new lines back while paused, and Resume asks at once", async () => {
    mockServer();
    await renderLog();
    const u = user();
    expect(screen.getByRole("status")).toHaveTextContent(LIVE);

    await u.click(screen.getByRole("button", { name: PAUSE }));
    expect(screen.getByRole("status")).toHaveTextContent(PAUSED);
    expect(screen.getByRole("button", { name: RESUME })).toBeInTheDocument();

    log(line(6, "INFO", "AppCore", "While paused"));
    const asked = server.asked.length;
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS * 4));
    expect(server.asked).toHaveLength(asked);
    expect(rows()).toHaveLength(5);

    await u.click(screen.getByRole("button", { name: RESUME }));
    expect(screen.getByRole("status")).toHaveTextContent(LIVE);
    await waitFor(() => expect(rows()[0]).toBe("15:20:06 INFO AppCore While paused"));
    expect(server.asked).toHaveLength(asked + 1);
  });

  it("drops the answer on its way when paused", async () => {
    mockServer();
    await renderLog();
    const u = user();

    let answer: (response: Response) => void = () => {};
    server.next = () => new Promise<Response>((resolve) => (answer = resolve));
    await act(() => vi.advanceTimersByTimeAsync(POLL_MS));
    await waitFor(() => expect(server.asked).toHaveLength(2));
    await u.click(screen.getByRole("button", { name: PAUSE }));
    answer(
      json({ lines: [line(6, "INFO", "AppCore", "Too late")], last: 6, boot: server.boot }),
    );
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(rows()).toHaveLength(5);
  });
});

describe("the filters", () => {
  it("by level: the chosen button pressed, the lines and the count following", async () => {
    mockServer();
    await renderLog();
    const u = user();
    const levels = screen.getByRole("group", { name: "Level" });
    const choice = (name: string) => within(levels).getByRole("button", { name });
    expect(choice("All")).toHaveAttribute("aria-pressed", "true");

    await u.click(choice("Warnings and errors"));
    expect(choice("Warnings and errors")).toHaveAttribute("aria-pressed", "true");
    expect(choice("All")).toHaveAttribute("aria-pressed", "false");
    expect(rows().map((row) => row.split(" ")[1])).toEqual(["ERROR", "WARN"]);
    expect(countLine()).toHaveTextContent(/^Showing 2 of 5 lines/);

    await u.click(choice("Errors"));
    expect(rows().map((row) => row.split(" ")[1])).toEqual(["ERROR"]);
    expect(countLine()).toHaveTextContent(/^Showing 1 of 5 lines/);
  });

  it("by source: the sources the lines have", async () => {
    mockServer();
    await renderLog();
    const u = user();
    const select = screen.getByRole("combobox", { name: "Source" });
    expect([...select.querySelectorAll("option")].map((option) => option.textContent)).toEqual([
      ALL_SOURCES,
      "AppCore",
      "Database",
      "DevOps",
    ]);

    await u.selectOptions(select, "DevOps");
    expect(rows().every((row) => row.split(" ")[2] === "DevOps")).toBe(true);
    expect(rows()).toHaveLength(3);

    await u.selectOptions(select, ALL_SOURCES);
    expect(rows()).toHaveLength(5);
  });

  it("by a search over message and source, with the no-match text", async () => {
    mockServer();
    await renderLog();
    const u = user();
    const search = screen.getByRole("searchbox", { name: "Search the log" });

    await u.type(search, "acme jira");
    expect(rows()).toHaveLength(2);
    await u.clear(search);
    await u.type(search, "database");
    expect(rows()).toEqual(["15:20:05 DEBUG Database Pool warmed up"]);

    await u.type(search, " nothing");
    expect(rows()).toEqual([]);
    expect(lines()).toHaveTextContent(NO_MATCH);
    expect(countLine()).toHaveTextContent(/^Showing 0 of 5 lines/);
  });
});

describe("Clear", () => {
  it("empties the view only, and new lines keep coming", async () => {
    mockServer();
    await renderLog();
    const u = user();

    await u.click(screen.getByRole("button", { name: CLEAR }));
    expect(rows()).toEqual([]);
    expect(lines()).toHaveTextContent(CLEARED);
    expect(countLine()).toHaveTextContent(/^Showing 0 of 0 lines/);
    expect(notifications).toEqual([{ text: CLEARED_NOTE, intent: "success", sticky: false }]);
    // Nothing asked of the server but the log: its buffer is untouched.
    expect(server.requests.every((request) => request.startsWith("GET "))).toBe(true);

    log(line(6, "WARNING", "DevOps", "Rate limited, trying again in 30 s"));
    await nextPoll();
    expect(rows()).toEqual(["15:20:06 WARN DevOps Rate limited, trying again in 30 s"]);
    expect(countLine()).toHaveTextContent(/^Showing 1 of 1 line, newest first\./);
  });
});

describe("Download", () => {
  it("saves the lines shown, under now on the user's clock", async () => {
    mockServer();
    await renderLog();
    const u = user();
    const blobs: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      blobs.push(blob);
      return "blob:log";
    });
    // jsdom has no object URLs.
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = createObjectURL;
        static revokeObjectURL = vi.fn();
      },
    );
    const saved: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });

    await u.click(
      within(screen.getByRole("group", { name: "Level" })).getByRole("button", {
        name: "Warnings and errors",
      }),
    );
    await u.click(screen.getByRole("button", { name: DOWNLOAD }));

    expect(saved).toEqual(["worktimer_log_2026-12-23_1542.txt"]);
    expect(blobs[0].type).toBe("text/plain;charset=utf-8");
    expect(await blobs[0].text()).toBe(
      "2026-12-23 15:20:04  ERROR     DevOps  Acme Jira: work item ACME-118 not found (404)\n" +
        "2026-12-23 15:20:03  WARNING   DevOps  Acme Jira: the token expires in 12 days\n",
    );
    await act(() => vi.advanceTimersByTimeAsync(REVOKE_FILE_AFTER_MS));
  });
});
