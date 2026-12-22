import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { theme } from "../theme";
import { DISMISS, TokenWarning, TRACKERS_WARNED_KEY, UPDATE_TRACKER } from "./TokenWarning";

type Tracker = components["schemas"]["Tracker"];

/** The user's zone: 14 hours ahead of UTC. */
const ZONE = "Pacific/Kiritimati";

/** Noon on 1 March 2026 in UTC: already 2 March in the user's zone. */
const NOW = new Date("2026-03-01T12:00:00Z");
const TODAY = "2026-03-02";

/** The user (/api/me's user_key). */
const USER = 3;
const KEY = `${TRACKERS_WARNED_KEY}.${USER}`;

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** A tracker, its token expiring `days` after the user's today (null: no expiry). */
function tracker(name: string, days: number | null, more: Partial<Tracker> = {}): Tracker {
  return {
    name,
    type: "devops",
    address: "acme-org",
    has_token: true,
    token_expires: days === null ? null : addDays(TODAY, days),
    customers: [],
    disabled_customers: [],
    email: null,
    ...more,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The API: /api/me (`user`) and the trackers given; counts the requests for the trackers. */
function mockApi(trackers: Tracker[], user = USER) {
  const requests = { trackers: 0 };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/me") {
        return json({
          user_key: user,
          is_owner: false,
          timezone: ZONE,
          long_timer_hours: 0,
          version: "6.7.0",
        });
      }
      if (path === "/api/trackers") {
        requests.trackers += 1;
        return json({ trackers });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
  return requests;
}

/** A load of the page: a new query client, so everything is asked for again. */
function renderWarning() {
  const onUpdate = vi.fn<(tracker: Tracker) => void>();
  const client = createQueryClient();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>
        <TokenWarning onUpdate={onUpdate} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  return { onUpdate, client };
}

/** The card, by its first line. */
function findWarning(title: string) {
  return screen.findByRole("alert", { name: title });
}

/** Waits until the query has an answer and the page has drawn it. */
async function settled(client: QueryClient, key: string) {
  await waitFor(() => expect(client.getQueryData([key])).toBeDefined());
  // TanStack Query tells the page on a timeout of 0: drawn by the time this one runs.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the token warning", () => {
  it("names the tracker whose token expires soonest within 30 days, and what to do", async () => {
    mockApi([
      tracker("Later", 40),
      tracker("Board", 20),
      tracker("Soonest", 12),
      tracker("Demo tracker", null, { type: "demo" }),
    ]);
    renderWarning();

    const card = await findWarning("Soonest: the token expires in 12 days");
    expect(card).toHaveAccessibleDescription(
      "It expires on 14 Mar 2026. Renew it in Azure DevOps, then paste the new token into the tracker.",
    );
    expect(card).toHaveAttribute("data-level", "warning");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("button", { name: DISMISS })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: UPDATE_TRACKER })).toBeInTheDocument();
  });

  it.each([
    [30, "the token expires in 30 days", "It expires on 1 Apr 2026.", "warning"],
    [8, "the token expires in 8 days", "It expires on 10 Mar 2026.", "warning"],
    [7, "the token expires in 7 days", "It expires on 9 Mar 2026.", "critical"],
    [1, "the token expires in 1 day", "It expires on 3 Mar 2026.", "critical"],
    [0, "the token expires today", "It expires on 2 Mar 2026.", "critical"],
    [-1, "the token has expired", "It expired on 1 Mar 2026.", "expired"],
  ])("%i days ahead: “%s”, %s, level %s", async (days, when, date, level) => {
    mockApi([tracker("Board", days)]);
    renderWarning();

    const card = await findWarning(`Board: ${when}`);
    expect(card).toHaveAccessibleDescription(expect.stringMatching(new RegExp(`^${date}`)));
    // Amber within 30 days; red within 7 or once expired, as token_expiry_level.
    expect(card).toHaveAttribute("data-level", level);
  });

  it("says nothing about a token 31 days or more away, or without an expiry date", async () => {
    const requests = mockApi([tracker("Board", 31), tracker("Demo tracker", null)]);
    const { client } = renderWarning();

    await settled(client, "trackers");
    expect(requests.trackers).toBe(1);
    expect(screen.queryByRole("alert")).toBeNull();
    // Nothing shown, nothing remembered: an expiry set later today still warns.
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("names the one expired longest first, before one that expires soon", async () => {
    mockApi([
      tracker("Soon", 3),
      tracker("Kestrel Jira", -2, { type: "jira", address: "kestrel.atlassian.net" }),
      tracker("Expired", -1),
    ]);
    renderWarning();

    const card = await findWarning("Kestrel Jira: the token has expired");
    expect(card).toHaveAccessibleDescription(
      "It expired on 28 Feb 2026. Renew it in Jira, then paste the new token into the tracker.",
    );
  });

  it("counts the days on the user's calendar, not UTC's", async () => {
    // 1 March in UTC, 2 March for the user: a token expiring on 2 March expires today.
    mockApi([{ ...tracker("Board", null), token_expires: "2026-03-02" }]);
    renderWarning();

    expect(await findWarning("Board: the token expires today")).toBeInTheDocument();
  });

  it("is gone once the tab is signed out, and remembers nothing", async () => {
    mockApi([tracker("Board", 5)]);
    renderWarning();
    const card = await findWarning("Board: the token expires in 5 days");

    act(() => markSignedOut());

    expect(card).not.toBeInTheDocument();
    // Not hidden for the day: the next load, signed in again, warns.
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });
});

describe("once a day", () => {
  it("is gone after Dismiss, and a later load that day shows nothing", async () => {
    const requests = mockApi([tracker("Board", 5)]);
    const user = userEvent.setup();
    renderWarning();
    const card = await findWarning("Board: the token expires in 5 days");

    await user.click(screen.getByRole("button", { name: DISMISS }));

    expect(card).not.toBeInTheDocument();
    expect(window.localStorage.getItem(KEY)).toBe(TODAY);
    expect(requests.trackers).toBe(1);

    cleanup();
    const { client } = renderWarning();
    await settled(client, "me");
    expect(screen.queryByRole("alert")).toBeNull();
    // Hidden today already: the trackers are not even asked for.
    expect(requests.trackers).toBe(1);
  });

  it("opens the tracker's form with Update tracker, and is gone for the day too", async () => {
    const board = tracker("Board", 5);
    mockApi([board]);
    const user = userEvent.setup();
    const { onUpdate } = renderWarning();
    const card = await findWarning("Board: the token expires in 5 days");

    await user.click(screen.getByRole("button", { name: UPDATE_TRACKER }));

    expect(onUpdate).toHaveBeenCalledExactlyOnceWith(board);
    expect(card).not.toBeInTheDocument();
    expect(window.localStorage.getItem(KEY)).toBe(TODAY);
  });

  it("shows again on a load before it was dismissed", async () => {
    mockApi([tracker("Board", 5)]);
    renderWarning();
    await findWarning("Board: the token expires in 5 days");

    cleanup();
    renderWarning();
    expect(await findWarning("Board: the token expires in 5 days")).toBeInTheDocument();
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("warns again the next day", async () => {
    window.localStorage.setItem(KEY, addDays(TODAY, -1));
    mockApi([tracker("Board", 5)]);
    renderWarning();

    expect(await findWarning("Board: the token expires in 5 days")).toBeInTheDocument();
  });

  it("keeps the day per user: another user's on this browser hides nothing", async () => {
    window.localStorage.setItem(`${TRACKERS_WARNED_KEY}.${USER + 1}`, TODAY);
    mockApi([tracker("Board", 5)]);
    renderWarning();

    expect(await findWarning("Board: the token expires in 5 days")).toBeInTheDocument();
  });

  it("is gone after Dismiss when the storage is blocked, for as long as the page is open", async () => {
    // A user of its own: the page's memory of this file's other tests is not theirs.
    mockApi([tracker("Board", 5)], USER + 2);
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const user = userEvent.setup();
    renderWarning();
    const card = await findWarning("Board: the token expires in 5 days");

    await user.click(screen.getByRole("button", { name: DISMISS }));

    expect(card).not.toBeInTheDocument();
    // Drawn again on the same page (the Time Tracker left and opened again): still gone.
    cleanup();
    const { client } = renderWarning();
    await settled(client, "me");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
