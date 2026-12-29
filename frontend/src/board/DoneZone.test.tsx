import { FluentProvider, Toaster } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import type { BoardCard } from "./Card";
import {
  DoneZone,
  NO_COMPLETED,
  NO_DONE_COLUMN,
  RECENTLY_COMPLETED,
  SHOWING_RECENT,
  type BoardDoneZone,
  type DoneZoneProps,
} from "./DoneZone";

function done(id: number, title: string, more: Partial<BoardCard> = {}): BoardCard {
  return {
    customer_id: 6,
    customer: "Demo Webshop",
    project: "Webshop",
    board: "Demo Webshop · Webshop",
    id,
    type: "User Story",
    title,
    state: "Closed",
    column: "Closed",
    done_half: false,
    priority: 3,
    assignee: "Robin Demo",
    parent: null,
    children: [],
    child_level: { name: "Tasks", type: "Task" },
    ...more,
  };
}

/** Webshop's stories' Done zone (tests/test_api_board.py): Closed, 110 and 117. */
const CLOSED: BoardDoneZone = {
  column: "Closed",
  count: 2,
  recent: [
    done(110, "Remember the last payment method"),
    done(117, "Load product images on scroll"),
  ],
};

const COLORS: Record<number, string> = { 6: "#a3e635", 7: "#a78bfa" };

type Me = components["schemas"]["Me"];

/** Christmas Day 2026, 00:30 in Stockholm: still the 24th in UTC and in New York. */
const NOW = new Date("2026-12-24T23:30:00Z");

const ME: Me = {
  user_key: 3,
  is_owner: false,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.11.0",
  accent: "amber",
};

beforeEach(() => {
  // Only Date: today is the 25th on the user's clock, whatever the machine's.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderZone(more: Partial<DoneZoneProps> = {}, me: Me = ME) {
  const props: DoneZoneProps = {
    zone: CLOSED,
    board: "Demo Webshop · Webshop · User Story",
    combined: false,
    colorOf: (id) => COLORS[id] ?? null,
    onOpen: vi.fn(),
    ...more,
  };
  // The page has asked /api/me already (useBoard).
  const client = createQueryClient();
  client.setQueryData(["me"], me);
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify(me), { headers: { "content-type": "application/json" } }),
    ),
  );
  // The shell's Toaster, as on every page of the app. Fluent's focus manager
  // (Tabster) lives while one of its users is on the page, and the Toaster is
  // one. Without it the popup's dialog was its only user: closing the dialog
  // disposed it, and the aria-hidden it had put on the rest of the page (once
  // the dialog had been open for 250 ms, as on a busy test worker) stayed.
  render(
    <QueryClientProvider client={client}>
      <FluentProvider theme={theme}>
        <DoneZone {...props} />
        <Toaster />
      </FluentProvider>
    </QueryClientProvider>,
  );
  return props;
}

function zone() {
  return screen.getByRole("region", { name: "Done" });
}

/**
 * The Done zone once the page is back for a screen reader after the popup
 * closed. Why it waits: while a Fluent dialog is open, Tabster marks the rest
 * of the page aria-hidden, and gives it back only after the dialog has gone
 * (its next update, up to 250 ms later). A role query at once found no zone.
 */
function zoneAgain() {
  return screen.findByRole("region", { name: "Done" });
}

describe("the Done zone", () => {
  it("with its column: Done and the count, a button opening the recently completed", async () => {
    const user = userEvent.setup();
    renderZone();

    const open = within(zone()).getByRole("button", { name: "Done 2" });
    expect(open).toHaveAccessibleDescription("Click to see the recent ones");
    expect(within(zone()).queryByText(NO_DONE_COLUMN)).not.toBeInTheDocument();

    await user.click(open);

    const popup = await findOverlay(RECENTLY_COMPLETED);
    expect(within(popup).getByText("Demo Webshop · Webshop · User Story")).toBeInTheDocument();
    const rows = within(popup).getAllByRole("button", { hidden: true, name: /^#/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      "#110Remember the last payment method",
      "#117Load product images on scroll",
    ]);
    expect(rows[0].querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#a3e635" });
  });

  it("without a Done column: greyed, saying so, with nothing to open", () => {
    renderZone({ zone: { column: null, count: 0, recent: [] } });

    expect(within(zone()).getByText(NO_DONE_COLUMN)).toBeInTheDocument();
    expect(within(zone()).queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("Recently completed", () => {
  it("opens an item and closes", async () => {
    const user = userEvent.setup();
    const { onOpen } = renderZone();
    await user.click(within(zone()).getByRole("button"));
    const popup = await findOverlay(RECENTLY_COMPLETED);

    await user.click(within(popup).getByRole("button", { hidden: true, name: /^#117/ }));

    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: 6, id: 117 });
    await waitFor(() => expect(anyOverlay()).toBeNull());
  });

  it("closes with Close and with Escape", async () => {
    const user = userEvent.setup();
    const { onOpen } = renderZone();
    await user.click(within(zone()).getByRole("button"));

    await user.click(
      within(await findOverlay(RECENTLY_COMPLETED)).getByRole("button", {
        hidden: true,
        name: "Close",
      }),
    );
    await waitFor(() => expect(anyOverlay()).toBeNull());

    await user.click(within(await zoneAgain()).getByRole("button"));
    await findOverlay(RECENTLY_COMPLETED);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("says when it shows only the 10 most recently changed", async () => {
    const user = userEvent.setup();
    const recent = Array.from({ length: 10 }, (_, at) => done(120 + at, `Story ${at + 1}`));
    renderZone({ zone: { column: "Closed", count: 14, recent } });

    await user.click(within(zone()).getByRole("button", { name: "Done 14" }));

    const popup = await findOverlay(RECENTLY_COMPLETED);
    expect(within(popup).getByText(SHOWING_RECENT)).toBeInTheDocument();
    expect(within(popup).getAllByRole("button", { hidden: true, name: /^#/ })).toHaveLength(10);
  });

  it("says when there is nothing completed yet", async () => {
    const user = userEvent.setup();
    renderZone({ zone: { column: "Closed", count: 0, recent: [] } });

    await user.click(within(zone()).getByRole("button", { name: "Done 0" }));

    const popup = await findOverlay(RECENTLY_COMPLETED);
    expect(within(popup).getByText(NO_COMPLETED)).toBeInTheDocument();
    expect(within(popup).queryAllByRole("button", { hidden: true, name: /^#/ })).toHaveLength(0);
  });

  it("ends each row with when it changed: today, yesterday, else the day", async () => {
    const user = userEvent.setup();
    renderZone({
      zone: {
        column: "Closed",
        count: 4,
        recent: [
          done(121, "Today's", { changed: "2026-12-25T00:10:00+01:00" }),
          done(122, "Yesterday's", { changed: "2026-12-24T16:20:00+01:00" }),
          done(123, "Older", { changed: "2026-12-21T09:05:00+01:00" }),
          done(124, "Without one", { changed: null }),
        ],
      },
    });

    await user.click(within(zone()).getByRole("button", { name: "Done 4" }));

    const popup = await findOverlay(RECENTLY_COMPLETED);
    const rows = within(popup).getAllByRole("button", { hidden: true, name: /^#/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      "#121Today'sToday, 00:10",
      "#122Yesterday'sYesterday, 16:20",
      "#123Older21 Dec 2026",
      "#124Without one",
    ]);
    // A time element, muted as the board's name: its moment as the API gave it.
    const when = rows[1].querySelector("time");
    expect(when).toHaveAttribute("dateTime", "2026-12-24T16:20:00+01:00");
    expect(rows[3].querySelector("time")).toBeNull();
  });

  it("reads the day and time as the user's zone has them, never this browser's", async () => {
    const user = userEvent.setup();
    // New York: still the 24th there, so the 24th is today and the 23rd yesterday.
    renderZone(
      {
        zone: {
          column: "Closed",
          count: 2,
          recent: [
            done(110, "Remember the last payment method", {
              changed: "2026-12-24T10:20:00-05:00",
            }),
            done(117, "Load product images on scroll", { changed: "2026-12-23T18:00:00-05:00" }),
          ],
        },
      },
      { ...ME, timezone: "America/New_York" },
    );

    await user.click(within(zone()).getByRole("button", { name: "Done 2" }));

    const popup = await findOverlay(RECENTLY_COMPLETED);
    expect(
      within(popup)
        .getAllByRole("button", { hidden: true, name: /^#/ })
        .map((row) => row.querySelector("time")?.textContent),
    ).toEqual(["Today, 10:20", "Yesterday, 18:00"]);
  });

  it("names each row's board on the combined board", async () => {
    const user = userEvent.setup();
    renderZone({
      combined: true,
      board: "Every board · Working items",
      zone: {
        column: "Done",
        count: 2,
        recent: [
          done(110, "Remember the last payment method", { changed: "2026-12-21T09:05:00+01:00" }),
          done(110, "HELP-127 Reply automatically outside office hours", {
            customer_id: 7,
            customer: "Demo Helpdesk",
            project: null,
            board: "Demo Helpdesk",
          }),
        ],
      },
    });

    await user.click(within(zone()).getByRole("button"));

    const popup = await findOverlay(RECENTLY_COMPLETED);
    expect(within(popup).getByText("Every board · Working items")).toBeInTheDocument();
    const rows = within(popup).getAllByRole("button", { hidden: true, name: /^#110/ });
    expect(rows.map((row) => row.textContent)).toEqual([
      "#110Remember the last payment methodDemo Webshop · Webshop21 Dec 2026", // the time last
      "#110HELP-127 Reply automatically outside office hoursDemo Helpdesk",
    ]);
    expect(rows[1].querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#a78bfa" });
  });
});
