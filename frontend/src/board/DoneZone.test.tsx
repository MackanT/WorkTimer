import { FluentProvider } from "@fluentui/react-components";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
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

function renderZone(more: Partial<DoneZoneProps> = {}) {
  const props: DoneZoneProps = {
    zone: CLOSED,
    board: "Demo Webshop · Webshop · User Story",
    combined: false,
    colorOf: (id) => COLORS[id] ?? null,
    onOpen: vi.fn(),
    ...more,
  };
  render(
    <FluentProvider theme={theme}>
      <DoneZone {...props} />
    </FluentProvider>,
  );
  return props;
}

function zone() {
  return screen.getByRole("region", { name: "Done" });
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

    await user.click(within(zone()).getByRole("button"));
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

  it("names each row's board on the combined board", async () => {
    const user = userEvent.setup();
    renderZone({
      combined: true,
      board: "Every board · Working items",
      zone: {
        column: "Done",
        count: 2,
        recent: [
          done(110, "Remember the last payment method"),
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
      "#110Remember the last payment methodDemo Webshop · Webshop",
      "#110HELP-127 Reply automatically outside office hoursDemo Helpdesk",
    ]);
    expect(rows[1].querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#a78bfa" });
  });
});
