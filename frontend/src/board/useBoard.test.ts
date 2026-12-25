import { QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import type { BoardView } from "./types";
import {
  boardOutdated,
  SEARCH_DELAY_MS,
  SYNC_CHECK_MS,
  SYNC_RUNNING_CHECK_MS,
  syncCheckInterval,
  useBoard,
  type BoardTab,
  type BoardTabs,
  type SyncStatus,
} from "./useBoard";

type Me = components["schemas"]["Me"];

/** Christmas Day 2026, 15:42 in Stockholm. */
const NOW = new Date("2026-12-25T14:42:00Z");

const ME: Me = {
  user_key: 3,
  is_owner: false,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.11.0",
  accent: "amber",
};

/** A tab as the seed's Demo trackers give them. */
function tab(key: string, types: string[], preferred: string, more: Partial<BoardTab> = {}) {
  const [customer, project = null] = key.split(" · ");
  return {
    key,
    label: key,
    customer_id: customer === "Demo Helpdesk" ? 7 : 6,
    customer,
    project,
    color: customer === "Demo Helpdesk" ? "#a78bfa" : "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types,
    preferred_type: preferred,
    moves_state: types.includes("Task") ? ["Task"] : [],
    ...more,
  } satisfies BoardTab;
}

const HELPDESK = tab("Demo Helpdesk", ["Sub-task", "Story", "Epic"], "Story");
const WEBSHOP = tab(
  "Demo Webshop · Webshop",
  ["Task", "User Story", "Feature", "Epic"],
  "User Story",
);
const PLATFORM = tab("Demo Webshop · Data Platform", ["Task", "Issue", "Epic"], "Issue");

const READY: BoardTabs = {
  state: "ready",
  syncing: false,
  tabs: [HELPDESK, WEBSHOP, PLATFORM],
  combined_levels: ["Epics", "Features", "Working items", "Tasks"],
};

const STATUS: SyncStatus = {
  state: "ready",
  running: false,
  last_sync: "2026-12-25T15:40:00+01:00",
  last_full_sync: "2026-12-25T03:10:00+01:00",
  last_result: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Server {
  board: BoardTabs;
  status: SyncStatus;
  /** Every request: method and path. */
  requests: string[];
  /** POST /api/tracker/sync's answer, instead of a started sync. */
  start?: () => Response;
  /** POST /api/tracker/connect's answer, instead of the trackers started again. */
  connect?: () => Response;
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockServer(given: Partial<Server> = {}): Server {
  server = { board: READY, status: STATUS, requests: [], ...given };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      server.requests.push(`${method} ${url.pathname}`);
      if (url.pathname === "/api/me") return json(ME);
      if (url.pathname === "/api/board") return json(server.board);
      if (url.pathname === "/api/tracker/sync" && method === "POST") {
        if (server.start) return server.start();
        server.status = { ...server.status, running: true };
        return json({ ...server.status, result_id: 4 }, 202);
      }
      if (url.pathname === "/api/tracker/sync") return json(server.status);
      if (url.pathname === "/api/tracker/connect" && method === "POST") {
        if (server.connect) return server.connect();
        // Within the pause the trackers start again at once: connecting.
        if (server.status.state === "not_connected") {
          server.status = { ...server.status, state: "connecting" };
          server.board = { ...server.board, state: "connecting" };
        }
        return json(server.status);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
  return server;
}

/** How many times `request` ("GET /api/board") was sent. */
function sent(request: string): number {
  return server.requests.filter((each) => each === request).length;
}

const BOARD = "GET /api/board";
const CHECK = "GET /api/tracker/sync";
const CONNECT = "POST /api/tracker/connect";

/** The hook in `view`, for user 3, with a client of the app's defaults. */
function renderBoard(view: BoardView = "board") {
  const queryClient = createQueryClient();
  queryClient.setQueryData(["me"], ME);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);
  const hook = renderHook((props: { view: BoardView }) => useBoard(props.view), {
    initialProps: { view },
    wrapper,
  });
  return { ...hook, queryClient };
}

/** The hook, its tabs and first sync status loaded. */
async function renderLoaded(view: BoardView = "board") {
  const rendered = renderBoard(view);
  await waitFor(() => expect(rendered.result.current.tab).not.toBeNull());
  await waitFor(() => expect(rendered.result.current.status).toBeDefined());
  return rendered;
}

/** `ms` later, what it set off answered. */
async function later(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
  await act(() => vi.advanceTimersByTimeAsync(0));
}

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
}

beforeEach(() => {
  window.localStorage.clear();
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
});

afterEach(() => {
  stopNotifying();
  Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the sync check's interval", () => {
  it("is 30 s, 5 s while a sync runs or the trackers connect, or could not", () => {
    expect(syncCheckInterval(undefined)).toBe(SYNC_CHECK_MS);
    expect(syncCheckInterval(STATUS)).toBe(30_000);
    expect(syncCheckInterval({ ...STATUS, running: true })).toBe(5_000);
    expect(syncCheckInterval({ ...STATUS, state: "connecting" })).toBe(SYNC_RUNNING_CHECK_MS);
    expect(syncCheckInterval({ ...STATUS, state: "not_connected" })).toBe(SYNC_RUNNING_CHECK_MS);
    expect(syncCheckInterval({ ...STATUS, state: "none" })).toBe(SYNC_CHECK_MS);
  });

  it("is none while the browser tab is hidden, or once signed out", () => {
    setVisibility("hidden");
    expect(syncCheckInterval({ ...STATUS, running: true })).toBe(false);
    setVisibility("visible");
    markSignedOut();
    expect(syncCheckInterval(STATUS)).toBe(false);
  });
});

describe("whether the board is out of date", () => {
  it("is when a sync's time or the state changed, or a sync ended", () => {
    expect(boardOutdated(STATUS, { ...STATUS, last_sync: "2026-12-25T15:45:00+01:00" })).toBe(
      true,
    );
    expect(boardOutdated(STATUS, { ...STATUS, last_full_sync: null })).toBe(true);
    expect(boardOutdated({ ...STATUS, state: "connecting" }, STATUS)).toBe(true);
    expect(boardOutdated({ ...STATUS, running: true }, STATUS)).toBe(true);
  });

  it("is not when nothing changed, or a sync has only started", () => {
    expect(boardOutdated(STATUS, { ...STATUS })).toBe(false);
    expect(boardOutdated(STATUS, { ...STATUS, running: true })).toBe(false);
    expect(
      boardOutdated(STATUS, {
        ...STATUS,
        last_result: { id: 2, full: false, ok: true, message: "Sync done", finished_at: "x" },
      }),
    ).toBe(false);
  });
});

describe("staying current", () => {
  it("checks the sync status every 30 s", async () => {
    mockServer();
    await renderLoaded();
    expect(sent(CHECK)).toBe(1);

    await later(SYNC_CHECK_MS - 1_000);
    expect(sent(CHECK)).toBe(1);
    await later(1_000);
    expect(sent(CHECK)).toBe(2);
    await later(SYNC_CHECK_MS);
    expect(sent(CHECK)).toBe(3);
    // Nothing changed: the board was not asked for again.
    expect(sent(BOARD)).toBe(1);
  });

  it("checks every 5 s while a sync runs, and every 30 s once it has ended", async () => {
    mockServer({ status: { ...STATUS, running: true } });
    await renderLoaded();

    await later(SYNC_RUNNING_CHECK_MS);
    expect(sent(CHECK)).toBe(2);
    await later(SYNC_RUNNING_CHECK_MS);
    expect(sent(CHECK)).toBe(3);

    server.status = STATUS;
    await later(SYNC_RUNNING_CHECK_MS);
    expect(sent(CHECK)).toBe(4);
    await later(SYNC_RUNNING_CHECK_MS * 2);
    expect(sent(CHECK)).toBe(4);
    await later(SYNC_CHECK_MS - SYNC_RUNNING_CHECK_MS * 2);
    expect(sent(CHECK)).toBe(5);
  });

  it("checks every 5 s while the trackers connect", async () => {
    mockServer({
      board: { ...READY, state: "connecting", tabs: [], combined_levels: [] },
      status: { ...STATUS, state: "connecting", last_sync: null, last_full_sync: null },
    });
    const { result } = renderBoard();
    await waitFor(() => expect(result.current.status).toBeDefined());

    await later(SYNC_RUNNING_CHECK_MS);
    expect(sent(CHECK)).toBe(2);
  });

  it("checks every 5 s while the trackers could not connect, until they do", async () => {
    const notConnected = {
      ...READY,
      state: "not_connected" as const,
      tabs: [],
      combined_levels: [],
    };
    mockServer({
      board: notConnected,
      status: { ...STATUS, state: "not_connected", last_sync: null, last_full_sync: null },
    });
    const { result } = renderBoard();
    await waitFor(() => expect(result.current.tabs.data?.state).toBe("not_connected"));
    expect(result.current.tab).toBeNull();
    expect(result.current.sync.ready).toBe(false);

    await later(SYNC_RUNNING_CHECK_MS);
    expect(sent(CHECK)).toBe(2);
    expect(sent(BOARD)).toBe(1); // the same answer: nothing loaded again

    // The server's pause is over: the next check starts a connect, which then connects.
    server.board = { ...notConnected, state: "connecting" };
    server.status = { ...server.status, state: "connecting" };
    await later(SYNC_RUNNING_CHECK_MS);
    await waitFor(() => expect(result.current.tabs.data?.state).toBe("connecting"));
    server.board = READY;
    server.status = STATUS;
    await later(SYNC_RUNNING_CHECK_MS);

    await waitFor(() => expect(result.current.tab?.key).toBe("Demo Helpdesk"));
  });

  describe("Try again (retry)", () => {
    const NOT_CONNECTED_BOARD: BoardTabs = {
      ...READY,
      state: "not_connected",
      tabs: [],
      combined_levels: [],
    };
    const NOT_CONNECTED: SyncStatus = {
      ...STATUS,
      state: "not_connected",
      last_sync: null,
      last_full_sync: null,
    };

    /** The hook, the trackers' last start not connected. */
    async function renderNotConnected() {
      mockServer({ board: NOT_CONNECTED_BOARD, status: NOT_CONNECTED });
      const rendered = renderBoard();
      await waitFor(() => expect(rendered.result.current.status?.state).toBe("not_connected"));
      await waitFor(() => expect(rendered.result.current.tabs.data?.state).toBe("not_connected"));
      expect([sent(CHECK), sent(BOARD), sent(CONNECT)]).toEqual([1, 1, 0]);
      return rendered;
    }

    it("starts the trackers again at once, then follows them to the board", async () => {
      const { result } = await renderNotConnected();

      act(() => result.current.retry());

      // Its answer is the status: connecting, and the tabs load again.
      await waitFor(() => expect(result.current.status?.state).toBe("connecting"));
      expect(sent(CONNECT)).toBe(1);
      await waitFor(() => expect(result.current.tabs.data?.state).toBe("connecting"));

      // Connected: the next check (5 s while connecting) brings the board.
      server.board = READY;
      server.status = STATUS;
      await later(SYNC_RUNNING_CHECK_MS);
      await waitFor(() => expect(result.current.tab?.key).toBe("Demo Helpdesk"));
      expect(sent(CONNECT)).toBe(1);
      expect(notifications).toEqual([]);
    });

    it("says it could not connect again when the new start did not either", async () => {
      const { result } = await renderNotConnected();

      act(() => result.current.retry());
      await waitFor(() => expect(result.current.tabs.data?.state).toBe("connecting"));

      // The token is still refused: not connected again, Try again again.
      server.board = NOT_CONNECTED_BOARD;
      server.status = NOT_CONNECTED;
      await later(SYNC_RUNNING_CHECK_MS);
      await waitFor(() => expect(result.current.tabs.data?.state).toBe("not_connected"));
      expect(result.current.status?.state).toBe("not_connected");

      act(() => result.current.retry());
      await waitFor(() => expect(result.current.tabs.data?.state).toBe("connecting"));
      expect(sent(CONNECT)).toBe(2);
    });

    it("notifies a failure, and asks for the status and the tabs again", async () => {
      const { result } = await renderNotConnected();
      server.connect = () => json({ detail: "WorkTimer had a problem" }, 500);

      act(() => result.current.retry());

      await waitFor(() =>
        expect(notifications).toEqual([
          { text: "WorkTimer had a problem", intent: "error", sticky: false },
        ]),
      );
      // The tabs only because of the failure: the 5 s checks find no change.
      await waitFor(() => expect(sent(BOARD)).toBe(2));
      expect(sent(CHECK)).toBeGreaterThanOrEqual(2);
      expect(result.current.status?.state).toBe("not_connected");
    });
  });

  it("loads the board again when the last sync changed, in either app", async () => {
    mockServer();
    await renderLoaded();
    expect(sent(BOARD)).toBe(1);

    server.status = { ...STATUS, last_sync: "2026-12-25T15:52:00+01:00" };
    await later(SYNC_CHECK_MS);

    expect(sent(BOARD)).toBe(2);
  });

  it("loads the board again when the last full sync changed", async () => {
    mockServer();
    await renderLoaded();

    server.status = { ...STATUS, last_full_sync: "2026-12-25T15:50:00+01:00" };
    await later(SYNC_CHECK_MS);

    expect(sent(BOARD)).toBe(2);
  });

  it("loads the board again when a sync ended, its times or not", async () => {
    mockServer({ status: { ...STATUS, running: true } });
    await renderLoaded();

    server.status = STATUS; // a sync that did not finish keeps its times
    await later(SYNC_RUNNING_CHECK_MS);

    expect(sent(BOARD)).toBe(2);
  });

  it("loads the board again when the trackers have connected", async () => {
    const connecting = { ...READY, state: "connecting" as const, tabs: [], combined_levels: [] };
    mockServer({
      board: connecting,
      status: { ...STATUS, state: "connecting", last_sync: null, last_full_sync: null },
    });
    const { result } = renderBoard();
    await waitFor(() => expect(result.current.tabs.data?.state).toBe("connecting"));

    server.board = READY;
    server.status = STATUS;
    await later(SYNC_RUNNING_CHECK_MS);

    await waitFor(() => expect(result.current.tab?.key).toBe("Demo Helpdesk"));
  });

  it("asks for the tabs again when they were asked for before the trackers connected", async () => {
    // The tabs answered connecting, the status (a moment later) ready.
    mockServer({ board: { ...READY, state: "connecting", tabs: [], combined_levels: [] } });
    const { result } = renderBoard();
    await waitFor(() => expect(result.current.status).toBeDefined());
    await waitFor(() => expect(sent(BOARD)).toBe(2));

    // Still connecting: asked once, never in a loop.
    await later(1_000);
    expect(sent(BOARD)).toBe(2);
    expect(result.current.tab).toBeNull();
  });

  it("asks nothing while the browser tab is hidden, and both again once it is shown", async () => {
    mockServer();
    await renderLoaded();

    setVisibility("hidden");
    await later(SYNC_CHECK_MS * 3);
    expect(sent(CHECK)).toBe(1);
    expect(sent(BOARD)).toBe(1);

    act(() => setVisibility("visible"));
    await later(0);

    expect(sent(CHECK)).toBe(2);
    expect(sent(BOARD)).toBe(2);
    // And the checks go on.
    await later(SYNC_CHECK_MS);
    expect(sent(CHECK)).toBe(3);
  });

  it("stops checking once signed out", async () => {
    mockServer();
    await renderLoaded();

    markSignedOut();
    await later(SYNC_CHECK_MS * 2);

    expect(sent(CHECK)).toBe(1);
  });
});

describe("Sync now", () => {
  it("is busy until a status says it has ended, then notifies and loads the board", async () => {
    mockServer();
    const { result } = await renderLoaded();
    expect(result.current.sync).toMatchObject({ busy: false, ready: true });

    act(() => result.current.sync.start());

    await waitFor(() => expect(server.requests).toContain("POST /api/tracker/sync"));
    expect(result.current.sync).toMatchObject({ busy: true, ready: false });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(result.current.sync.busy).toBe(true);

    server.status = {
      ...STATUS,
      last_sync: "2026-12-25T15:43:00+01:00",
      last_result: { id: 4, full: false, ok: true, message: "Sync done", finished_at: "x" },
    };
    await later(SYNC_RUNNING_CHECK_MS);

    expect(result.current.sync).toMatchObject({ busy: false, ready: true });
    expect(notifications).toEqual([{ text: "Sync done", intent: "success", sticky: false }]);
    expect(sent(BOARD)).toBe(2);
  });

  it("notifies a sync that did not finish as an error", async () => {
    mockServer();
    const { result } = await renderLoaded();

    act(() => result.current.sync.start());
    await waitFor(() => expect(result.current.sync.busy).toBe(true));
    server.status = {
      ...STATUS,
      last_result: {
        id: 4,
        full: false,
        ok: false,
        message: "The sync did not finish: see the Log",
        finished_at: "x",
      },
    };
    await later(SYNC_RUNNING_CHECK_MS);

    expect(result.current.sync.busy).toBe(false);
    expect(notifications).toEqual([
      { text: "The sync did not finish: see the Log", intent: "error", sticky: false },
    ]);
  });

  it("warns with the refusal's message, and is not busy", async () => {
    mockServer({ start: () => json({ detail: "A sync is already running" }, 409) });
    const { result } = await renderLoaded();

    act(() => result.current.sync.start());

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "A sync is already running", intent: "warning", sticky: false },
      ]),
    );
    expect(result.current.sync.busy).toBe(false);
  });

  it("is busy while any sync runs, and can't start until the trackers are ready", async () => {
    mockServer({ status: { ...STATUS, running: true } });
    const { result } = await renderLoaded();
    expect(result.current.sync).toMatchObject({ busy: true, ready: false });
    expect(notifications).toEqual([]);

    server.status = { ...STATUS, state: "connecting" };
    await later(SYNC_RUNNING_CHECK_MS);
    expect(result.current.sync).toMatchObject({ busy: false, ready: false });
  });
});

describe("the filters", () => {
  it("open on the first tab and its preferred type, not Combined, the working level", async () => {
    mockServer();
    const { result } = await renderLoaded();

    expect(result.current.filters).toEqual({
      tab: "Demo Helpdesk",
      type: "Story",
      combined: false,
      level: "Working items",
      q: "",
      done: false,
    });
  });

  it("are none until the tabs have loaded", () => {
    mockServer();
    const { result } = renderBoard();

    expect(result.current.loading).toBe(true);
    expect(result.current.tab).toBeNull();
    expect(result.current.filters).toMatchObject({ tab: null, type: null, level: null });
  });

  it("keep the type when the new tab has it, else take its preferred type", async () => {
    mockServer();
    const { result } = await renderLoaded();

    act(() => result.current.chooseTab("Demo Webshop · Webshop")); // no Story there
    expect(result.current.filters).toMatchObject({
      tab: "Demo Webshop · Webshop",
      type: "User Story",
    });

    act(() => result.current.chooseType("Task"));
    act(() => result.current.chooseTab("Demo Webshop · Data Platform")); // Task there too
    expect(result.current.filters).toMatchObject({
      tab: "Demo Webshop · Data Platform",
      type: "Task",
    });

    act(() => result.current.chooseTab("Demo Helpdesk"));
    expect(result.current.filters).toMatchObject({ tab: "Demo Helpdesk", type: "Story" });
  });

  it("take the search 250 ms after the last key, trimmed; Incl. done only with one", async () => {
    // Time stands still: only `later` moves it, so how long the test itself
    // takes (a busy runner) never decides what is due. Without waitFor, which
    // needs time to pass, the hook loads as `later(0)` lets the answers in.
    vi.useFakeTimers({ now: NOW, shouldAdvanceTime: false });
    mockServer();
    const { result } = renderBoard();
    const loaded = () => result.current.tab !== null && result.current.status !== undefined;
    for (let tries = 0; tries < 20 && !loaded(); tries++) await later(0);
    expect(result.current.tab?.key).toBe("Demo Helpdesk");
    expect(result.current.status).toEqual(STATUS);
    act(() => result.current.setInclDone(true));
    expect(result.current.filters.done).toBe(false); // no search

    act(() => result.current.setSearch(" #10"));
    await later(100);
    act(() => result.current.setSearch(" #101 "));
    await later(SEARCH_DELAY_MS - 1);
    expect(result.current.search).toBe(" #101 ");
    expect(result.current.filters.q).toBe("");

    await later(1);
    expect(result.current.filters).toMatchObject({ q: "#101", done: true });

    act(() => result.current.setInclDone(false));
    expect(result.current.filters.done).toBe(false);
    act(() => result.current.setInclDone(true));
    act(() => result.current.setSearch("   "));
    await later(SEARCH_DELAY_MS);
    expect(result.current.filters).toMatchObject({ q: "", done: false });
    expect(result.current.inclDone).toBe(true);
  });

  it("apply Combined and its level in the Board view; the Hierarchy keeps a tab", async () => {
    mockServer();
    const { result, rerender } = await renderLoaded();

    act(() => result.current.setCombined(true));
    act(() => result.current.chooseLevel("Epics"));
    expect(result.current.filters).toMatchObject({ combined: true, level: "Epics" });

    rerender({ view: "hierarchy" });
    expect(result.current.combined).toBe(true);
    expect(result.current.filters).toMatchObject({ tab: "Demo Helpdesk", combined: false });

    rerender({ view: "board" });
    expect(result.current.filters.combined).toBe(true);
  });

  it("remember the tab, Combined, the level and Incl. done per user, never the type", async () => {
    mockServer();
    const { result } = await renderLoaded();

    act(() => result.current.chooseTab("Demo Webshop · Webshop"));
    act(() => result.current.chooseType("Feature"));
    act(() => result.current.setCombined(true));
    act(() => result.current.chooseLevel("Tasks"));
    act(() => result.current.setInclDone(true));
    act(() => result.current.setSearch("login"));

    const stored = Object.fromEntries(
      Object.keys(window.localStorage).map((key) => [key, window.localStorage.getItem(key)]),
    );
    expect(stored).toEqual({
      "worktimer.board.tab.3": '"Demo Webshop · Webshop"',
      "worktimer.board.combined.3": "true",
      "worktimer.board.level.3": '"Tasks"',
      "worktimer.board.done.3": "true",
    });
  });

  it("start from what is remembered", async () => {
    window.localStorage.setItem("worktimer.board.tab.3", '"Demo Webshop · Data Platform"');
    window.localStorage.setItem("worktimer.board.combined.3", "true");
    window.localStorage.setItem("worktimer.board.level.3", '"Features"');
    window.localStorage.setItem("worktimer.board.done.3", "true");
    // Another user's choices are theirs.
    window.localStorage.setItem("worktimer.board.level.4", '"Epics"');
    mockServer();
    const { result } = await renderLoaded();

    expect(result.current.tab?.key).toBe("Demo Webshop · Data Platform");
    expect(result.current.inclDone).toBe(true);
    expect(result.current.filters).toEqual({
      tab: "Demo Webshop · Data Platform",
      type: "Issue",
      combined: true,
      level: "Features",
      q: "",
      done: false,
    });
  });

  it("fall back to the first tab when the remembered one is gone", async () => {
    window.localStorage.setItem("worktimer.board.tab.3", '"Acme Analytics"');
    window.localStorage.setItem("worktimer.board.level.3", '"Stories"');
    mockServer();
    const { result } = await renderLoaded();

    expect(result.current.filters).toMatchObject({
      tab: "Demo Helpdesk",
      type: "Story",
      level: "Working items",
    });
  });

  it("fall back to the first tab when the one shown goes away", async () => {
    mockServer();
    const { result, queryClient } = await renderLoaded();
    act(() => result.current.chooseTab("Demo Webshop · Data Platform"));

    server.board = { ...READY, tabs: [HELPDESK, WEBSHOP] };
    await act(() => queryClient.invalidateQueries({ queryKey: ["board"] }));

    await waitFor(() => expect(result.current.filters.tab).toBe("Demo Helpdesk"));
    expect(result.current.filters.type).toBe("Story");
  });
});
