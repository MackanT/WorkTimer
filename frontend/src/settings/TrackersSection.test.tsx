import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { FormHost } from "../forms/FormHost";
import { ADD_TITLE, UPDATE_TITLE } from "../forms/TrackerForm";
import { NO_TRACKERS } from "../forms/TrackerFields";
import { ADD_TRACKER, LIST_TITLE } from "../forms/TrackersList";
import { setNotifier, type Notification } from "../shell/notify";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  CONNECTING,
  CONNECTIONS_NOTE,
  CONNECTIONS_TITLE,
  COULD_NOT_CONNECT,
  FULL_SYNC,
  LAST_FULL_SYNC,
  LAST_SYNC,
  NO_TRACKER_CUSTOMERS,
  NONE_SINCE,
  OLD_TRACKER_SETTINGS,
  OPEN_OLD_SETTINGS,
  SYNC_INTRO,
  SYNC_NOW,
  SYNC_POLL_MS,
  SYNC_TITLE,
  SYNCING,
  SYNCING_ALL,
  TrackersSection,
  TRY_AGAIN,
  WORK_ITEMS_TEXT,
  WORK_ITEMS_TITLE,
} from "./TrackersSection";

type Tracker = components["schemas"]["Tracker"];
type SyncStatus = components["schemas"]["SyncStatus"];
type SyncResult = components["schemas"]["SyncResult"];

const RESTARTS = " · your tracker connection restarts";

/** Wednesday 23 December 2026, 15:42 in Stockholm (14:42 UTC), the mockup's. */
const NOW = new Date("2026-12-23T14:42:00Z");
const STOCKHOLM = "Europe/Stockholm";

const BOARD: Tracker = {
  name: "Board",
  type: "devops",
  address: "acme-org",
  has_token: true,
  token_expires: null,
  customers: ["Acme"],
  disabled_customers: [],
  email: null,
};
const DEMO: Tracker = {
  name: "Demo tracker",
  type: "demo",
  address: "https://demo.invalid",
  has_token: true,
  token_expires: null,
  customers: ["Shop"],
  disabled_customers: [],
  email: null,
};

/** Ready, nothing running: the last sync today, the last full one on Monday. */
const READY: SyncStatus = {
  state: "ready",
  running: false,
  last_sync: "2026-12-23T15:40:12+01:00",
  last_full_sync: "2026-12-21T09:12:40+01:00",
  last_result: null,
};

function result(id: number, full: boolean, ok: boolean, message: string, at: string): SyncResult {
  return { id, full, ok, message, finished_at: at };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The made-up server: what it holds now, and what it was asked. */
interface Server {
  zone: string;
  trackers: Tracker[];
  /** What GET /api/tracker/sync answers now. */
  status: SyncStatus;
  /** The id the next sync started gets: by default one above the status's result's. */
  nextId: number;
  /** POST /api/tracker/sync's answer; by default startSync's. */
  start?: () => Response | Promise<Response>;
  /** GET /api/tracker/sync's answer in place of the status. */
  statusAnswer?: () => Response | Promise<Response>;
  /** POST /api/tracker/connect's answer; by default connectAgain's. */
  connect?: () => Response | Promise<Response>;
  asked: { method: string; path: string; body?: unknown }[];
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockServer(changes: Partial<Server> = {}) {
  const status = changes.status ?? READY;
  server = {
    zone: STOCKHOLM,
    trackers: [BOARD, DEMO],
    status,
    nextId: (status.last_result?.id ?? 0) + 1,
    asked: [],
    ...changes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      server.asked.push({ method, path, body });
      if (path === "/api/me") {
        return json({ is_owner: false, long_timer_hours: 9, timezone: server.zone, user_key: 3 });
      }
      if (method === "GET" && path === "/api/trackers") return json({ trackers: server.trackers });
      if (method === "POST" && path === "/api/trackers") {
        const added: Tracker = {
          ...BOARD,
          name: body.name,
          address: body.address,
          customers: [],
          token_expires: body.token_expires ?? null,
        };
        server.trackers = [...server.trackers, added];
        return json(added, 201);
      }
      if (method === "GET" && path === "/api/tracker/sync") {
        return server.statusAnswer?.() ?? json(server.status);
      }
      if (method === "POST" && path === "/api/tracker/sync") {
        return server.start ? server.start() : startSync();
      }
      if (method === "POST" && path === "/api/tracker/connect") {
        return server.connect ? server.connect() : connectAgain();
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

/** The server takes a start: one runs from now on, its result_id the next id; 202. */
function startSync(): Response {
  server.status = { ...server.status, running: true };
  return json({ ...server.status, result_id: server.nextId++ }, 202);
}

/** Try again: within the pause the trackers start again at once (connecting); the status. */
function connectAgain(): Response {
  if (server.status.state === "not_connected") {
    server.status = { ...server.status, state: "connecting" };
  }
  return json(server.status);
}

/** How often Try again was sent so far. */
function connects(): number {
  return server.asked.filter((call) => call.method === "POST" && call.path === "/api/tracker/connect")
    .length;
}

/** A promise that settles only when the test releases it. */
function held(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** How often the sync status was asked for so far. */
function statusAsked(): number {
  return server.asked.filter((call) => call.method === "GET" && call.path === "/api/tracker/sync")
    .length;
}

function starts(): unknown[] {
  return server.asked
    .filter((call) => call.method === "POST" && call.path === "/api/tracker/sync")
    .map((call) => call.body);
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
});

/** Time passing: the polls due in it are asked and answered. */
async function wait(ms: number) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

/** The section in the shell's form host, as Settings shows it. */
function renderSection() {
  const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
  const client = createQueryClient();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>
        <FormHost page="/settings/trackers">
          <TrackersSection />
        </FormHost>
      </QueryClientProvider>
    </FluentProvider>,
  );
  const card = (name: string) => screen.getByRole("region", { name });
  const sync = () => card(SYNC_TITLE);
  return {
    user,
    /** The section's queries and mutations. */
    client,
    card,
    connections: () => card(CONNECTIONS_TITLE),
    sync,
    syncNow: () => within(sync()).getByRole("button", { name: /^Sync now$|^Syncing…$/ }),
    fullSync: () =>
      within(sync()).getByRole("button", { name: /^Full sync$|^Syncing everything…$/ }),
    /** The Sync card's times: each term with its value. */
    times: () =>
      within(sync())
        .queryAllByRole("term")
        .map((term) => [term.textContent, term.nextElementSibling?.textContent]),
  };
}

describe("Tracker connections", () => {
  it("lists the user's trackers in its card, the rows Manage trackers shows", async () => {
    mockServer();
    const section = renderSection();

    const card = section.connections();
    expect(within(card).getByRole("heading", { level: 3 })).toHaveTextContent(CONNECTIONS_TITLE);
    const list = await within(card).findByRole("list", { name: LIST_TITLE });
    expect(within(list).getAllByRole("button")).toHaveLength(2);
    expect(within(card).getByRole("button", { name: "Board" })).toHaveAccessibleDescription(
      "Azure DevOps · acme-org · 1 customer No expiry date",
    );
    expect(
      within(card).getByRole("button", { name: "Demo tracker" }),
    ).toHaveAccessibleDescription("Demo · 1 customer No expiry date");
    expect(card).toHaveTextContent(CONNECTIONS_NOTE);
  });

  it("opens a row's tracker drawer with no back arrow; Cancel returns to the section", async () => {
    mockServer();
    const section = renderSection();

    const row = await within(section.connections()).findByRole("button", { name: "Board" });
    await section.user.click(row);

    const drawer = await findOverlay(UPDATE_TITLE);
    const q = within(drawer);
    expect(q.getByRole("textbox", { name: "Name", hidden: true })).toHaveValue("Board");
    expect(q.queryByRole("button", { name: /^Back/, hidden: true })).toBeNull();
    await section.user.click(q.getByRole("button", { name: "Cancel", hidden: true }));
    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(section.connections()).toBeInTheDocument();
  });

  it("opens an empty tracker drawer with Add tracker; the one added shows in the list", async () => {
    mockServer();
    const section = renderSection();
    await within(section.connections()).findByRole("button", { name: "Board" });
    const asked = statusAsked();

    await section.user.click(
      within(section.connections()).getByRole("button", { name: ADD_TRACKER }),
    );

    const drawer = await findOverlay(ADD_TITLE);
    const q = within(drawer);
    const name = q.getByRole("textbox", { name: "Name", hidden: true });
    expect(name).toHaveValue("");
    expect(q.queryByRole("button", { name: /^Back/, hidden: true })).toBeNull();
    await section.user.type(name, "Kestrel DevOps");
    await section.user.type(q.getByLabelText("Organisation"), "kestrel");
    await section.user.type(q.getByLabelText("Personal access token"), "made-up-token");
    await section.user.click(q.getByRole("button", { name: "Add", hidden: true }));

    // Saved: the drawer closes, back on the section, which lists it.
    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(
      await within(section.connections()).findByRole("button", { name: "Kestrel DevOps" }),
    ).toHaveAccessibleDescription("Azure DevOps · kestrel · no customers No expiry date");
    expect(notifications).toContainEqual({
      text: `Kestrel DevOps added${RESTARTS}`,
      intent: "success",
      sticky: false,
    });
    // The write restarts the connection: the sync's status is asked for again.
    await waitFor(() => expect(statusAsked()).toBeGreaterThan(asked));
  });

  it("says so without trackers", async () => {
    mockServer({ trackers: [], status: { ...READY, state: "none" } });
    const section = renderSection();

    await waitFor(() => expect(section.connections()).toHaveTextContent(NO_TRACKERS));
    expect(within(section.connections()).queryByRole("list")).toBeNull();
    const add = within(section.connections()).getByRole("button", { name: ADD_TRACKER });
    expect(add).toBeEnabled();
  });
});

describe("Sync", () => {
  it("shows the last sync and the last full sync in the user's zone", async () => {
    mockServer();
    const section = renderSection();

    expect(section.sync()).toHaveTextContent(SYNC_INTRO);
    await waitFor(() =>
      expect(section.times()).toEqual([
        [LAST_SYNC, "Today, 15:40"],
        [LAST_FULL_SYNC, "Monday 21 December, 09:12"],
      ]),
    );
    const times = section.sync().querySelectorAll("time");
    expect([...times].map((time) => time.getAttribute("datetime"))).toEqual([
      READY.last_sync,
      READY.last_full_sync,
    ]);
    expect(section.syncNow()).toBeEnabled();
    expect(section.fullSync()).toBeEnabled();
  });

  it("counts Today on the user's calendar, not this browser's, with the year of another", async () => {
    // 14:42 UTC is 04:42 on Thursday 24 December there.
    mockServer({
      zone: "Pacific/Kiritimati",
      status: {
        ...READY,
        last_sync: "2026-12-24T04:40:00+14:00",
        last_full_sync: "2025-12-30T08:05:00+14:00",
      },
    });
    const section = renderSection();

    await waitFor(() =>
      expect(section.times()).toEqual([
        [LAST_SYNC, "Today, 04:40"],
        [LAST_FULL_SYNC, "Tuesday 30 December 2025, 08:05"],
      ]),
    );
  });

  it("says when a kind of sync has not ended since the trackers connected", async () => {
    mockServer({ status: { ...READY, last_full_sync: null } });
    const section = renderSection();

    await waitFor(() =>
      expect(section.times()).toEqual([
        [LAST_SYNC, "Today, 15:40"],
        [LAST_FULL_SYNC, NONE_SINCE],
      ]),
    );
  });

  it("Sync now reads Syncing… until a status says it ended, asked every 2 s, then notifies", async () => {
    mockServer();
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());

    await section.user.click(section.syncNow());

    expect(starts()).toEqual([{ full: false }]);
    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNCING));
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toHaveTextContent(FULL_SYNC);
    expect(section.fullSync()).toBeDisabled();

    // Still running at the next status.
    const asked = statusAsked();
    await wait(SYNC_POLL_MS);
    expect(statusAsked()).toBeGreaterThan(asked);
    expect(section.syncNow()).toHaveTextContent(SYNCING);
    expect(notifications).toEqual([]);

    server.status = {
      ...READY,
      last_sync: "2026-12-23T15:42:31+01:00",
      last_result: result(1, false, true, "Sync done", "2026-12-23T15:42:31+01:00"),
    };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNC_NOW));
    expect(section.syncNow()).toBeEnabled();
    expect(section.fullSync()).toBeEnabled();
    expect(section.times()).toEqual([
      [LAST_SYNC, "Today, 15:42"],
      [LAST_FULL_SYNC, "Monday 21 December, 09:12"],
    ]);
    expect(notifications).toEqual([{ text: "Sync done", intent: "success", sticky: false }]);

    // Nothing runs: no more asking.
    const after = statusAsked();
    await wait(5 * SYNC_POLL_MS);
    expect(statusAsked()).toBe(after);
    expect(notifications).toHaveLength(1);
  });

  it("Full sync reads Syncing everything…, and its outcome is notified", async () => {
    mockServer({
      status: {
        ...READY,
        last_result: result(1, false, true, "Sync done", "2026-12-23T15:40:12+01:00"),
      },
    });
    const section = renderSection();
    await waitFor(() => expect(section.fullSync()).toBeEnabled());

    await section.user.click(section.fullSync());

    expect(starts()).toEqual([{ full: true }]);
    await waitFor(() => expect(section.fullSync()).toHaveTextContent(SYNCING_ALL));
    expect(section.fullSync()).toBeDisabled();
    expect(section.syncNow()).toHaveTextContent(SYNC_NOW);
    expect(section.syncNow()).toBeDisabled();

    server.status = {
      ...READY,
      last_full_sync: "2026-12-23T15:43:05+01:00",
      last_result: result(2, true, true, "Full sync done", "2026-12-23T15:43:05+01:00"),
    };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.fullSync()).toHaveTextContent(FULL_SYNC));
    expect(section.fullSync()).toBeEnabled();
    expect(section.times()).toEqual([
      [LAST_SYNC, "Today, 15:40"],
      [LAST_FULL_SYNC, "Today, 15:43"],
    ]);
    // Only its own outcome, not the one before it.
    expect(notifications).toEqual([{ text: "Full sync done", intent: "success", sticky: false }]);
  });

  it("notifies a sync that did not finish as an error", async () => {
    mockServer();
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());

    await section.user.click(section.syncNow());
    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNCING));
    const message = "The sync did not finish: see the Log";
    server.status = {
      ...READY,
      last_result: result(1, false, false, message, "2026-12-23T15:42:31+01:00"),
    };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNC_NOW));
    expect(notifications).toEqual([{ text: message, intent: "error", sticky: false }]);
  });

  it("notifies at once a sync that ended before its start was answered", async () => {
    // The start's answer says nothing runs, with its result.
    const done = {
      ...READY,
      last_result: result(1, false, true, "Sync done", "2026-12-23T15:42:01+01:00"),
      result_id: 1,
    };
    mockServer({ start: () => json(done, 202) });
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());

    await section.user.click(section.syncNow());

    await waitFor(() =>
      expect(notifications).toEqual([{ text: "Sync done", intent: "success", sticky: false }]),
    );
    expect(section.syncNow()).toHaveTextContent(SYNC_NOW);
    expect(section.syncNow()).toBeEnabled();
  });

  it("notifies each of two syncs whose results end in the same second, told apart by id", async () => {
    // Full sync clicked within the second Sync now's result ended in (ticket 17).
    const second = "2026-12-23T15:42:31+01:00";
    mockServer();
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());

    await section.user.click(section.syncNow());
    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNCING));
    server.status = {
      ...READY,
      last_sync: second,
      last_result: result(1, false, true, "Sync done", second),
    };
    await wait(SYNC_POLL_MS);
    await waitFor(() => expect(section.fullSync()).toBeEnabled());
    expect(notifications).toEqual([{ text: "Sync done", intent: "success", sticky: false }]);

    await section.user.click(section.fullSync());
    await waitFor(() => expect(section.fullSync()).toHaveTextContent(SYNCING_ALL));
    server.status = {
      ...READY,
      last_sync: second,
      last_full_sync: second,
      last_result: result(2, true, true, "Full sync done", second),
    };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.fullSync()).toHaveTextContent(FULL_SYNC));
    expect(starts()).toEqual([{ full: false }, { full: true }]);
    expect(notifications).toEqual([
      { text: "Sync done", intent: "success", sticky: false },
      { text: "Full sync done", intent: "success", sticky: false },
    ]);
  });

  it("keeps following its sync past a status the server gave before the start, landing after it", async () => {
    // Ticket 18: a focus refetch started once the start's cancel was done, which
    // the server answered before it took the start, its answer landing last.
    mockServer();
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());
    const taken = held();
    server.start = () => taken.promise.then(startSync);

    await section.user.click(section.syncNow());
    await waitFor(() => expect(starts()).toEqual([{ full: false }]));

    // The tab gets the focus back while the start is on its way: nothing runs yet.
    const landed = held();
    let stale: Response | undefined;
    server.statusAnswer = () => {
      server.statusAnswer = undefined;
      const answer = json(server.status);
      stale = answer;
      return landed.promise.then(() => answer);
    };
    expect(server.status.running).toBe(false);
    const asked = statusAsked();
    fireEvent(window, new Event("visibilitychange"));
    await waitFor(() => expect(statusAsked()).toBe(asked + 1));

    // The server takes the start, and its answer is handled; then the stale status lands.
    await act(async () => taken.release());
    await waitFor(() => expect(section.client.isMutating()).toBe(0));
    await act(async () => landed.release());
    await waitFor(() => expect(stale?.bodyUsed).toBe(true));
    await wait(100);

    expect(section.syncNow()).toHaveTextContent(SYNCING);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();

    // Still followed: asked for every 2 s while it runs, the buttons off.
    const polled = statusAsked();
    await wait(SYNC_POLL_MS);
    expect(statusAsked()).toBeGreaterThan(polled);
    expect(section.syncNow()).toHaveTextContent(SYNCING);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();
    expect(notifications).toEqual([]);

    server.status = {
      ...READY,
      last_sync: "2026-12-23T15:42:31+01:00",
      last_result: result(1, false, true, "Sync done", "2026-12-23T15:42:31+01:00"),
    };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNC_NOW));
    expect(section.syncNow()).toBeEnabled();
    expect(section.fullSync()).toBeEnabled();
    expect(section.times()[0]).toEqual([LAST_SYNC, "Today, 15:42"]);
    expect(notifications).toEqual([{ text: "Sync done", intent: "success", sticky: false }]);

    // Once: nothing more is asked or said.
    const after = statusAsked();
    await wait(5 * SYNC_POLL_MS);
    expect(statusAsked()).toBe(after);
    expect(notifications).toHaveLength(1);
  });

  it.each([
    ["none (the server restarted)", null],
    ["the one before it", result(1, false, true, "Sync done", "2026-12-23T15:40:12+01:00")],
    // Its own (2) replaced already: another tab's, started once it ended.
    ["a later one's", result(3, true, true, "Full sync done", "2026-12-23T15:42:40+01:00")],
  ])("ends quietly when the outcome a status holds is %s", async (_, kept) => {
    const before = result(1, false, true, "Sync done", "2026-12-23T15:40:12+01:00");
    mockServer({ status: { ...READY, last_result: before } });
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());

    await section.user.click(section.syncNow());
    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNCING));
    server.status = { ...READY, last_result: kept };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toHaveTextContent(SYNC_NOW));
    expect(section.syncNow()).toBeEnabled();
    expect(notifications).toEqual([]);
  });

  it("disables both while a sync started elsewhere runs, asked every 2 s, and says nothing after", async () => {
    mockServer({ status: { ...READY, running: true } });
    const section = renderSection();

    await waitFor(() => expect(section.times()).toHaveLength(2));
    expect(section.syncNow()).toHaveTextContent(SYNC_NOW);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toHaveTextContent(FULL_SYNC);
    expect(section.fullSync()).toBeDisabled();

    const asked = statusAsked();
    await wait(SYNC_POLL_MS);
    expect(statusAsked()).toBeGreaterThan(asked);
    server.status = { ...READY, last_sync: "2026-12-23T15:43:00+01:00" };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toBeEnabled());
    expect(section.fullSync()).toBeEnabled();
    expect(section.times()[0]).toEqual([LAST_SYNC, "Today, 15:43"]);
    expect(notifications).toEqual([]);
  });

  it("says when the trackers are connecting, buttons disabled, and moves on once they are ready", async () => {
    mockServer({
      status: { ...READY, state: "connecting", last_sync: null, last_full_sync: null },
    });
    const section = renderSection();

    await waitFor(() => expect(section.sync()).toHaveTextContent(CONNECTING));
    expect(section.times()).toEqual([]);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();

    server.status = READY;
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.syncNow()).toBeEnabled());
    expect(section.sync()).not.toHaveTextContent(CONNECTING);
    expect(section.times()).toEqual([
      [LAST_SYNC, "Today, 15:40"],
      [LAST_FULL_SYNC, "Monday 21 December, 09:12"],
    ]);
  });

  it("says when the trackers could not connect, buttons disabled, and asks every 2 s until they connect", async () => {
    const notConnected = {
      ...READY,
      state: "not_connected" as const,
      last_sync: null,
      last_full_sync: null,
    };
    mockServer({ status: notConnected });
    const section = renderSection();

    await waitFor(() => expect(section.sync()).toHaveTextContent(COULD_NOT_CONNECT));
    expect(COULD_NOT_CONNECT).toBe(
      "Could not connect to your trackers. Check their tokens under Settings › Trackers.",
    );
    expect(section.sync()).not.toHaveTextContent(CONNECTING);
    expect(section.times()).toEqual([]);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();

    // Asked for as while they connect: the server's pause ends, and the next ask connects them.
    const asked = statusAsked();
    await wait(SYNC_POLL_MS);
    expect(statusAsked()).toBeGreaterThan(asked);
    server.status = { ...notConnected, state: "connecting" };
    await wait(SYNC_POLL_MS);

    await waitFor(() => expect(section.sync()).toHaveTextContent(CONNECTING));
    expect(section.sync()).not.toHaveTextContent(COULD_NOT_CONNECT);
    expect(within(section.sync()).queryByRole("button", { name: TRY_AGAIN })).toBeNull();

    server.status = READY;
    await wait(SYNC_POLL_MS);
    await waitFor(() => expect(section.syncNow()).toBeEnabled());
  });

  describe("Try again", () => {
    const NOT_CONNECTED: SyncStatus = {
      ...READY,
      state: "not_connected",
      last_sync: null,
      last_full_sync: null,
    };

    it("starts the trackers again at once, its answer the status, then follows them", async () => {
      mockServer({ status: NOT_CONNECTED });
      const section = renderSection();
      const again = await within(section.sync()).findByRole("button", { name: TRY_AGAIN });
      expect(connects()).toBe(0);
      // No poll answers from here: Connecting… can only be Try again's answer.
      const polls = held();
      server.statusAnswer = async () => {
        await polls.promise;
        return json(server.status);
      };

      await section.user.click(again);

      await waitFor(() => expect(section.sync()).toHaveTextContent(CONNECTING));
      expect(connects()).toBe(1);
      expect(section.sync()).not.toHaveTextContent(COULD_NOT_CONNECT);
      expect(within(section.sync()).queryByRole("button", { name: TRY_AGAIN })).toBeNull();

      // Connected: the next poll brings the times and Sync now.
      server.statusAnswer = undefined;
      polls.release();
      server.status = READY;
      await wait(SYNC_POLL_MS);
      await waitFor(() => expect(section.syncNow()).toBeEnabled());
      expect(section.times()).toEqual([
        [LAST_SYNC, "Today, 15:40"],
        [LAST_FULL_SYNC, "Monday 21 December, 09:12"],
      ]);
      expect(connects()).toBe(1);
      expect(notifications).toEqual([]);
    });

    it("says it could not connect again when the new start did not either", async () => {
      mockServer({ status: NOT_CONNECTED });
      const section = renderSection();
      await section.user.click(
        await within(section.sync()).findByRole("button", { name: TRY_AGAIN }),
      );
      await waitFor(() => expect(section.sync()).toHaveTextContent(CONNECTING));

      // The token is still refused: the message again, with Try again.
      server.status = NOT_CONNECTED;
      await wait(SYNC_POLL_MS);
      const again = await within(section.sync()).findByRole("button", { name: TRY_AGAIN });
      expect(section.sync()).toHaveTextContent(COULD_NOT_CONNECT);
      expect(section.sync()).not.toHaveTextContent(CONNECTING);

      await section.user.click(again);
      await waitFor(() => expect(section.sync()).toHaveTextContent(CONNECTING));
      expect(connects()).toBe(2);
    });

    it("notifies a failure, and asks for the status again", async () => {
      mockServer({
        status: NOT_CONNECTED,
        connect: () => json({ detail: "WorkTimer had a problem" }, 500),
      });
      const section = renderSection();
      const again = await within(section.sync()).findByRole("button", { name: TRY_AGAIN });
      const asked = statusAsked();

      await section.user.click(again);

      await waitFor(() =>
        expect(notifications).toEqual([
          { text: "WorkTimer had a problem", intent: "error", sticky: false },
        ]),
      );
      await waitFor(() => expect(statusAsked()).toBeGreaterThan(asked));
      expect(section.sync()).toHaveTextContent(COULD_NOT_CONNECT);
    });
  });

  it("says when no customer uses a tracker, buttons disabled, and asks no more", async () => {
    mockServer({ status: { ...READY, state: "none", last_sync: null, last_full_sync: null } });
    const section = renderSection();

    await waitFor(() => expect(section.sync()).toHaveTextContent(NO_TRACKER_CUSTOMERS));
    expect(section.times()).toEqual([]);
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();

    const asked = statusAsked();
    await wait(5 * SYNC_POLL_MS);
    expect(statusAsked()).toBe(asked);
  });

  it.each([
    ["A sync is already running", { ...READY, running: true }],
    [
      "Your trackers are still connecting",
      { ...READY, state: "connecting" as const, last_sync: null, last_full_sync: null },
    ],
  ])("shows the refusal %j, and asks for the status again", async (message, now) => {
    mockServer({
      start: () => {
        server.status = now;
        return json({ detail: message }, 409);
      },
    });
    const section = renderSection();
    await waitFor(() => expect(section.syncNow()).toBeEnabled());
    const asked = statusAsked();

    await section.user.click(section.syncNow());

    await waitFor(() =>
      expect(notifications).toEqual([{ text: message, intent: "warning", sticky: false }]),
    );
    await waitFor(() => expect(statusAsked()).toBeGreaterThan(asked));
    await waitFor(() => expect(section.syncNow()).toBeDisabled());
    expect(section.syncNow()).toHaveTextContent(SYNC_NOW);
  });

  it("says what went wrong when the status cannot be loaded, buttons disabled", async () => {
    // A refusal: not retried (a 5xx is, twice, before it shows).
    mockServer({ statusAnswer: () => json({ detail: "The sync could not be read" }, 400) });
    const section = renderSection();

    await waitFor(() => expect(section.sync()).toHaveTextContent("The sync could not be read"));
    expect(section.syncNow()).toBeDisabled();
    expect(section.fullSync()).toBeDisabled();
  });
});

describe("Work item settings", () => {
  it("says they stay in the old Settings until the Board moves", () => {
    mockServer();
    const section = renderSection();

    const card = section.card(WORK_ITEMS_TITLE);
    expect(within(card).getByRole("heading", { level: 3 })).toHaveTextContent(WORK_ITEMS_TITLE);
    expect(card).toHaveTextContent(WORK_ITEMS_TEXT);
    expect(WORK_ITEMS_TEXT).toBe(
      "Form defaults, description templates, contacts, assignees and tags move here with " +
        "the Board. Until then they're in the old Settings.",
    );
  });

  it("loads the old Settings on its Trackers tab, in this tab", () => {
    mockServer();
    const section = renderSection();

    const link = within(section.card(WORK_ITEMS_TITLE)).getByRole("link", {
      name: OPEN_OLD_SETTINGS,
    });
    expect(OLD_TRACKER_SETTINGS).toBe("/settings?tab=devops");
    expect(link).toHaveAttribute("href", "/settings?tab=devops");
    expect(link).not.toHaveAttribute("target");
    // The mockup's arrow out of a box, after its text.
    const icon = link.querySelector("[data-icon='external']");
    expect(icon).not.toBeNull();
    expect(link.lastChild?.contains(icon)).toBe(true);
    expect(link).toHaveTextContent(/^Open the old Settings$/);

    // A plain link: nothing stops the browser's page load.
    let loads = false;
    const listener = (event: MouseEvent) => {
      loads = !event.defaultPrevented;
      event.preventDefault(); // jsdom has no page load
    };
    window.addEventListener("click", listener);
    try {
      fireEvent.click(link);
    } finally {
      window.removeEventListener("click", listener);
    }
    expect(loads).toBe(true);
  });
});
