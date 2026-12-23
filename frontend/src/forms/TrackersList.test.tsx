import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { NO_TRACKERS } from "./TrackerFields";
import {
  ADD_TRACKER,
  LIST_INTRO,
  LIST_SUB,
  LIST_TITLE,
  NO_EXPIRY,
  TrackerRows,
  TrackersList,
} from "./TrackersList";

type Tracker = components["schemas"]["Tracker"];

/** The user's zone: 14 hours ahead of UTC, so its today is often not UTC's. */
const ZONE = "Pacific/Kiritimati";

/** Today in the user's zone, YYYY-MM-DD. */
function today(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE }).format(new Date());
}

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026". */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

const NOW = today();

/** A tracker of the list's, its token expiring `days` from today (null: no expiry). */
function tracker(name: string, days: number | null, more: Partial<Tracker> = {}): Tracker {
  return {
    name,
    type: "devops",
    address: "acme-org",
    has_token: true,
    token_expires: days === null ? null : addDays(NOW, days),
    customers: [],
    disabled_customers: [],
    email: null,
    ...more,
  };
}

const TRACKERS: Tracker[] = [
  tracker("Board", 20, { customers: ["Acme", "Globex"] }),
  tracker("Demo tracker", null, {
    type: "demo",
    address: "https://demo.invalid",
    customers: ["Shop"],
  }),
  tracker("Jira", 5, {
    type: "jira",
    address: "acme.atlassian.net",
    customers: ["Acme"],
    email: "you@example.com",
  }),
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The API: the user in ZONE and `trackers`, unless `answers.trackers` answers in their place. */
function mockApi(trackers: Tracker[] = TRACKERS, answers: { trackers?: () => Response } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/me") {
        return json({ is_owner: true, long_timer_hours: 0, timezone: ZONE, user_key: 1 });
      }
      if (path === "/api/trackers") return answers.trackers?.() ?? json({ trackers });
      return json({ detail: "Not found" }, 404);
    }),
  );
}

/** What the tests reach in either place the rows are shown. */
interface Shown {
  /** The drawer, or the element the rows are drawn in. */
  root: HTMLElement;
  onOpen: ReturnType<typeof vi.fn<(tracker: Tracker) => void>>;
  /** A tracker's row, once the list is in. */
  row: (name: string) => Promise<HTMLElement>;
  /** A row's expiry line. */
  expiry: (row: HTMLElement) => HTMLElement;
}

function shown(root: HTMLElement, onOpen: Shown["onOpen"]): Shown {
  const q = within(root);
  return {
    root,
    onOpen,
    row: (name) => q.findByRole("button", { name, hidden: true }),
    expiry: (row) => row.querySelector("[data-level]") as HTMLElement,
  };
}

/** The drawer (Manage trackers): the rows, under its intro, with its footer. */
async function renderList(options: { onBack?: () => void; closeAsks?: boolean } = {}) {
  const onClose = vi.fn();
  const onOpen = vi.fn<(tracker: Tracker) => void>();
  const onAdd = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <TrackersList
          onClose={onClose}
          onBack={options.onBack}
          backLabel="Back to Update customer"
          closeAsks={options.closeAsks}
          onOpen={onOpen}
          onAdd={onAdd}
        />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(LIST_TITLE);
  const q = within(drawer);
  return {
    ...shown(drawer, onOpen),
    drawer,
    onClose,
    onAdd,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
  };
}

/** The rows on their own, as Settings › Trackers shows them in its card. */
async function renderRows(): Promise<Shown> {
  const onOpen = vi.fn<(tracker: Tracker) => void>();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <div data-testid="card">
          <TrackerRows onOpen={onOpen} />
        </div>
      </QueryClientProvider>
    </FluentProvider>,
  );
  return shown(screen.getByTestId("card"), onOpen);
}

/** The rows' tests run in both places: one component draws them. */
const PLACES: [string, () => Promise<Shown>][] = [
  ["in the drawer", () => renderList()],
  ["on their own (Settings › Trackers)", renderRows],
];

describe.each(PLACES)("the Trackers rows %s", (_, place) => {
  it("list each tracker with its type, address and customers", async () => {
    mockApi();
    const list = await place();

    const rows = within(
      await within(list.root).findByRole("list", { name: LIST_TITLE, hidden: true }),
    ).getAllByRole("listitem", { hidden: true });
    expect(rows.map((row) => within(row).getByRole("button", { hidden: true }))).toEqual([
      await list.row("Board"),
      await list.row("Demo tracker"),
      await list.row("Jira"),
    ]);
    expect(await list.row("Board")).toHaveAccessibleDescription(
      expect.stringContaining("Azure DevOps · acme-org · 2 customers"),
    );
    expect(await list.row("Jira")).toHaveAccessibleDescription(
      expect.stringContaining("Jira · acme.atlassian.net · 1 customer"),
    );
    // The Demo tracker: its type "Demo", no address (it reads none).
    expect(await list.row("Demo tracker")).toHaveAccessibleDescription(
      `Demo · 1 customer ${NO_EXPIRY}`,
    );
  });

  it("say when each token expires, amber within 30 days and red within 7", async () => {
    mockApi();
    const list = await place();

    const board = list.expiry(await list.row("Board"));
    await waitFor(() =>
      expect(board).toHaveTextContent(`Token expires in 20 days (${dayText(addDays(NOW, 20))})`),
    );
    expect(board).toHaveAttribute("data-level", "warning");
    expect(board.querySelector('[data-icon="warn"]')).not.toBeNull();
    const jira = list.expiry(await list.row("Jira"));
    expect(jira).toHaveTextContent(`Token expires in 5 days (${dayText(addDays(NOW, 5))})`);
    expect(jira).toHaveAttribute("data-level", "critical");
    const demo = list.expiry(await list.row("Demo tracker"));
    expect(demo).toHaveTextContent(NO_EXPIRY);
    expect(demo).toHaveAttribute("data-level", "none");
    expect(demo.querySelector('[data-icon="warn"]')).toBeNull();
  });

  it.each([
    [-3, "expired", (day: string) => `Token expired ${day}`],
    [0, "critical", (day: string) => `Token expires today (${day})`],
    [1, "critical", (day: string) => `Token expires in 1 day (${day})`],
    [7, "critical", (day: string) => `Token expires in 7 days (${day})`],
    [8, "warning", (day: string) => `Token expires in 8 days (${day})`],
    [30, "warning", (day: string) => `Token expires in 30 days (${day})`],
    [31, "ok", (day: string) => `Token expires ${day}`],
  ])("a token %i days from today is %s, as NiceGUI's levels", async (days, level, text) => {
    mockApi([tracker("Board", days)]);
    const list = await place();

    const line = list.expiry(await list.row("Board"));
    await waitFor(() => expect(line).toHaveAttribute("data-level", level));
    expect(line).toHaveTextContent(text(dayText(addDays(NOW, days))));
  });

  it("open a row's tracker form", async () => {
    const user = userEvent.setup();
    mockApi();
    const list = await place();

    await user.click(await list.row("Jira"));

    expect(list.onOpen).toHaveBeenCalledExactlyOnceWith(TRACKERS[2]);
  });

  it("say so when there are no trackers", async () => {
    mockApi([]);
    const list = await place();

    await waitFor(() => expect(list.root).toHaveTextContent(NO_TRACKERS));
    expect(within(list.root).queryByRole("list", { hidden: true })).toBeNull();
  });

  it("say what went wrong when the trackers could not be loaded", async () => {
    // A refusal: not retried (a 5xx is, twice, before it shows).
    mockApi(TRACKERS, { trackers: () => json({ detail: "Your trackers could not be read" }, 400) });
    const list = await place();

    await waitFor(() => expect(list.root).toHaveTextContent("Your trackers could not be read"));
    expect(within(list.root).queryByRole("list", { hidden: true })).toBeNull();
  });
});

describe("the Trackers drawer", () => {
  it("says what a tracker is, and counts the trackers in its footer", async () => {
    mockApi();
    const list = await renderList();

    expect(list.drawer).toHaveTextContent(LIST_SUB);
    expect(list.drawer).toHaveTextContent(LIST_INTRO);
    await list.row("Board");
    expect(list.drawer).toHaveTextContent("3 trackers");
  });

  it("opens an empty tracker form with Add tracker", async () => {
    const user = userEvent.setup();
    mockApi();
    const list = await renderList();

    await user.click(list.button(ADD_TRACKER));

    expect(list.onAdd).toHaveBeenCalledOnce();
  });

  it("counts no trackers, and Add tracker stays", async () => {
    mockApi([]);
    const list = await renderList();

    await waitFor(() => expect(list.drawer).toHaveTextContent(NO_TRACKERS));
    expect(list.drawer).toHaveTextContent("0 trackers");
    expect(list.button(ADD_TRACKER)).toBeEnabled();
  });

  it("returns with its back arrow", async () => {
    const user = userEvent.setup();
    mockApi();
    const onBack = vi.fn();
    const list = await renderList({ onBack });

    await user.click(list.button("Back to Update customer"));

    expect(onBack).toHaveBeenCalledOnce();
    expect(list.onClose).not.toHaveBeenCalled();
  });

  it("closes at once when nothing behind it is changed", async () => {
    const user = userEvent.setup();
    mockApi();
    const list = await renderList();

    await user.click(list.button("Close"));

    expect(list.onClose).toHaveBeenCalledOnce();
  });

  it("asks before closing while the customer form behind it has unsaved edits", async () => {
    const user = userEvent.setup();
    mockApi();
    const list = await renderList({ onBack: vi.fn(), closeAsks: true });

    await user.click(list.button("Close"));
    const question = within(list.drawer).getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Discard your changes?");
    expect(list.onClose).not.toHaveBeenCalled();
    await user.click(list.button("Keep editing"));
    expect(within(list.drawer).queryByRole("alertdialog", { hidden: true })).toBeNull();

    await user.click(list.button("Close"));
    await user.click(list.button("Discard"));
    expect(list.onClose).toHaveBeenCalledOnce();
  });
});
