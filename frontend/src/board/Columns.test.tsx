import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import type { BoardCard } from "./Card";
import { Columns, type BoardItems } from "./Columns";
import { START_FILTERS, type BoardFilters, type WorkItemRef } from "./types";
import type { BoardTab, BoardTabs } from "./useBoard";

const SHOP = 6;
const HELP = 7;
const WEBSHOP = "Demo Webshop · Webshop";
const HELPDESK = "Demo Helpdesk";

function tab(key: string, more: Partial<BoardTab> = {}): BoardTab {
  const [customer, project = null] = key.split(" · ");
  const help = customer === HELPDESK;
  return {
    key,
    label: key,
    customer_id: help ? HELP : SHOP,
    customer,
    project,
    color: help ? "#a78bfa" : "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types: help ? ["Sub-task", "Story", "Epic"] : ["Task", "User Story", "Feature", "Epic"],
    preferred_type: help ? "Story" : "User Story",
    moves_state: help ? [] : ["Task"],
    ...more,
  };
}

const TABS: BoardTabs = {
  state: "ready",
  syncing: false,
  tabs: [tab(HELPDESK), tab(WEBSHOP)],
  combined_levels: ["Epics", "Features", "Working items", "Tasks"],
};

function card(id: number, title: string, more: Partial<BoardCard> = {}): BoardCard {
  return {
    customer_id: SHOP,
    customer: "Demo Webshop",
    project: "Webshop",
    board: WEBSHOP,
    id,
    type: "User Story",
    title,
    state: "Active",
    column: "Active",
    done_half: false,
    priority: 2,
    assignee: "Alex Demo",
    parent: null,
    children: [],
    child_level: { name: "Tasks", type: "Task" },
    ...more,
  };
}

/** Webshop's stories, as the seed's Demo gives them (tests/test_api_board.py). */
const STORIES: BoardItems = {
  state: "ready",
  columns: [
    {
      name: "New",
      split: false,
      cards: [card(106, "Save the delivery address", { state: "New" })],
    },
    {
      name: "Active",
      split: true,
      cards: [
        card(103, "Show the order summary beside the payment form"),
        card(109, "Pay by invoice", { done_half: true }),
        card(113, "Suggest products while typing", { done_half: true }),
      ],
    },
    { name: "Resolved", split: false, cards: [card(107, "Check postal codes while typing")] },
  ],
  done: {
    column: "Closed",
    count: 2,
    recent: [card(110, "Remember the last payment method"), card(117, "Load product images")],
  },
};

const EPIC = { type: "Epic", child_level: { name: "Features", type: "Feature" } };

/** The combined board's Epics, searched for #101: one per customer. */
const EPICS_101: BoardItems = {
  state: "ready",
  columns: [
    { name: "To do", split: false, cards: [] },
    {
      name: "In progress",
      split: false,
      cards: [
        card(101, "Checkout redesign", EPIC),
        card(101, "HELP-118 Customer portal", {
          ...EPIC,
          customer_id: HELP,
          customer: HELPDESK,
          project: null,
          board: HELPDESK,
          child_level: { name: "Stories", type: "Story" },
        }),
      ],
    },
  ],
  done: { column: "Done", count: 0, recent: [] },
};

const WEBSHOP_STORIES: BoardFilters = { ...START_FILTERS, tab: WEBSHOP, type: "User Story" };
const COMBINED_EPICS: BoardFilters = {
  ...START_FILTERS,
  tab: HELPDESK,
  type: "Story",
  combined: true,
  level: "Epics",
  q: "#101",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** GET /api/board/items' queries, in the order asked. */
let asked: URLSearchParams[] = [];

/** The items' answer for a query: a response, or one that waits. */
type Answer = (query: URLSearchParams) => Response | Promise<Response>;

function mockServer(answer: Answer) {
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/board") return json(TABS);
      if (url.pathname === "/api/board/items") {
        asked.push(url.searchParams);
        return answer(url.searchParams);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function phoneWidth(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function renderColumns(filters: BoardFilters) {
  const onOpen = vi.fn<(item: WorkItemRef) => void>();
  const client = createQueryClient();
  const wrap = (shown: BoardFilters): ReactNode => (
    <QueryClientProvider client={client}>
      <FluentProvider theme={theme}>
        <Columns filters={shown} onOpen={onOpen} />
      </FluentProvider>
    </QueryClientProvider>
  );
  const view = render(wrap(filters));
  return { onOpen, rerender: (next: BoardFilters) => view.rerender(wrap(next)) };
}

function board() {
  return screen.getByRole("region", { name: "Board" });
}

/** The columns' names (their headings) and the Done zone's, in order. */
function sections(): string[] {
  return within(board())
    .getAllByRole("region")
    .map((section) => section.querySelector("h2")?.textContent ?? section.ariaLabel ?? "");
}

function column(name: string) {
  return within(board()).getByRole("region", { name });
}

function cardNames(section: HTMLElement): string[] {
  return within(section)
    .queryAllByRole("article")
    .map((each) => {
      const ids = (each.getAttribute("aria-labelledby") ?? "").split(" ");
      return ids.map((id) => document.getElementById(id)?.textContent).join(" ");
    });
}

beforeEach(() => phoneWidth(false));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a tab's columns", () => {
  it("asks for the tab's type and shows its columns in order, the Done zone last", async () => {
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);

    expect(await within(board()).findByRole("region", { name: "Active" })).toBeInTheDocument();
    expect(sections()).toEqual(["New", "Active", "Resolved", "Done"]);
    const [query] = asked;
    expect([...query.entries()]).toEqual([
      ["tab", WEBSHOP],
      ["type", "User Story"],
    ]);

    // Each column: its name, its count and its cards; "Doing · Done" on the split one.
    const active = column("Active");
    expect(within(active).getByRole("heading", { level: 2, name: "Active" })).toBeInTheDocument();
    expect(within(active).getByText("3")).toBeInTheDocument();
    expect(within(active).getByText("Doing · Done")).toBeInTheDocument();
    expect(within(column("New")).queryByText("Doing · Done")).not.toBeInTheDocument();
    expect(cardNames(active)).toEqual([
      "#103 Show the order summary beside the payment form",
      "#109 Pay by invoice",
      "#113 Suggest products while typing",
    ]);
    expect(within(column("Resolved")).getByText("1")).toBeInTheDocument();

    // The Done zone: its count.
    expect(within(column("Done")).getByRole("button", { name: "Done 2" })).toBeInTheDocument();
  });

  it("marks the cards in the split column's Done half", async () => {
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);

    const active = await within(board()).findByRole("region", { name: "Active" });
    const done = within(active)
      .getAllByRole("article")
      .filter((each) => within(each).queryByText("✓ Done") !== null)
      .map((each) => within(each).getByText(/^#\d+$/).textContent);
    expect(done).toEqual(["#109", "#113"]);
  });

  it("gives each card its customer's colour and tracker, and opens it with its customer", async () => {
    const user = userEvent.setup();
    mockServer(() => json(STORIES));
    const { onOpen } = renderColumns(WEBSHOP_STORIES);

    const story = await within(board()).findByRole("article", { name: /^#103 / });
    await vi.waitFor(() => expect(story).toHaveStyle({ borderLeft: "3px solid #a3e635" }));
    await user.click(within(story).getByRole("button", { name: /^Show the order summary/ }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: SHOP, id: 103 });

    await user.click(within(story).getByRole("button", { name: "More for #103" }));
    expect(await screen.findByRole("menuitem", { name: "Open in Demo" })).toHaveAttribute(
      "href",
      "/api/work-items/6/103/open",
    );
  });

  it("says No items in an empty column, and that nothing matches with a search", async () => {
    const empty = (q: string | null): BoardItems => ({
      ...STORIES,
      columns: STORIES.columns.map((each) =>
        each.name === "Resolved" || q !== null ? { ...each, cards: [] } : each,
      ),
    });
    mockServer((query) => json(empty(query.get("q"))));
    const { rerender } = renderColumns(WEBSHOP_STORIES);

    const resolved = await within(board()).findByRole("region", { name: "Resolved" });
    expect(within(resolved).getByText("No items")).toBeInTheDocument();
    expect(within(resolved).getByText("0")).toBeInTheDocument();
    expect(within(column("Active")).queryByText("No items")).not.toBeInTheDocument();

    rerender({ ...WEBSHOP_STORIES, q: "nothing like it", done: true });

    expect(
      await within(column("Active")).findByText("Nothing here matches the search"),
    ).toBeInTheDocument();
    expect([...asked[1].entries()]).toEqual([
      ["tab", WEBSHOP],
      ["type", "User Story"],
      ["q", "nothing like it"],
      ["done", "true"],
    ]);
  });

  it("shows skeleton cards while it loads", async () => {
    let answer: (response: Response) => void = () => {};
    mockServer(() => new Promise<Response>((resolve) => (answer = resolve)));
    renderColumns(WEBSHOP_STORIES);

    expect(
      await within(board()).findByRole("progressbar", { name: "Loading the board" }),
    ).toBeInTheDocument();
    expect(within(board()).queryByRole("region")).not.toBeInTheDocument();

    answer(json(STORIES));

    expect(await within(board()).findByRole("region", { name: "Active" })).toBeInTheDocument();
    expect(within(board()).queryByRole("progressbar")).not.toBeInTheDocument();
  });

  it("keeps the board shown while a new search is on its way", async () => {
    let answer: (response: Response) => void = () => {};
    mockServer((query) =>
      query.get("q") === null
        ? json(STORIES)
        : new Promise<Response>((resolve) => (answer = resolve)),
    );
    const { rerender } = renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "Active" });

    rerender({ ...WEBSHOP_STORIES, q: "pay" });

    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(column("Active")).toBeInTheDocument();
    expect(within(board()).queryByRole("progressbar")).not.toBeInTheDocument();
    answer(json({ ...STORIES, columns: [STORIES.columns[1]] }));
    await vi.waitFor(() => expect(sections()).toEqual(["Active", "Done"]));
  });

  it("shows nothing while there is no tab, and asks for nothing", async () => {
    mockServer(() => json(STORIES));
    renderColumns(START_FILTERS);

    // The tabs load (for the colours); the items are never asked for.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked).toHaveLength(0);
    expect(board()).toBeEmptyDOMElement();
  });

  it("shows nothing while the trackers are not ready, and says why a board failed", async () => {
    mockServer(() =>
      json({ state: "connecting", columns: [], done: { column: null, count: 0, recent: [] } }),
    );
    const { rerender } = renderColumns(WEBSHOP_STORIES);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(board()).toBeEmptyDOMElement();

    mockServer(() => json({ detail: "No such tab" }, 404));
    rerender({ ...WEBSHOP_STORIES, type: "Feature" });

    expect(await within(board()).findByText("No such tab")).toBeInTheDocument();
  });

  it("names the board under Recently completed", async () => {
    const user = userEvent.setup();
    mockServer(() => json(STORIES));
    const { onOpen } = renderColumns(WEBSHOP_STORIES);

    await user.click(await within(board()).findByRole("button", { name: "Done 2" }));

    const popup = await findOverlay("Recently completed");
    expect(within(popup).getByText("Demo Webshop · Webshop · User Story")).toBeInTheDocument();
    await user.click(within(popup).getByRole("button", { hidden: true, name: /^#117/ }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: SHOP, id: 117 });
  });

  it("greys the Done zone of a board without a Done column", async () => {
    mockServer(() => json({ ...STORIES, done: { column: null, count: 0, recent: [] } }));
    renderColumns(WEBSHOP_STORIES);

    const done = await within(board()).findByRole("region", { name: "Done" });
    expect(within(done).getByText("No Done column found for this board")).toBeInTheDocument();
    expect(within(done).queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("the combined board", () => {
  it("asks for the level and shows each card's customer, board and type", async () => {
    const user = userEvent.setup();
    mockServer(() => json(EPICS_101));
    const { onOpen } = renderColumns(COMBINED_EPICS);

    const doing = await within(board()).findByRole("region", { name: "In progress" });
    expect([...asked[0].entries()]).toEqual([
      ["combined", "true"],
      ["level", "Epics"],
      ["q", "#101"],
    ]);
    expect(sections()).toEqual(["To do", "In progress", "Done"]);
    const [shop, help] = within(doing).getAllByRole("article");
    expect(cardNames(doing)).toEqual(["#101 Checkout redesign", "#101 HELP-118 Customer portal"]);

    // The colours are the tabs' (GET /api/board).
    const shopLine = within(shop).getByText("Demo Webshop · Webshop · Epic");
    await vi.waitFor(() =>
      expect(shopLine.parentElement!.querySelector("[data-dot]")).toHaveStyle({
        backgroundColor: "#a3e635",
      }),
    );
    const helpLine = within(help).getByText("Demo Helpdesk · Epic");
    expect(helpLine.parentElement!.querySelector("[data-dot]")).toHaveStyle({
      backgroundColor: "#a78bfa",
    });
    expect(help).toHaveStyle({ borderLeft: "3px solid #a78bfa" });

    // The same id, each opening its own customer's item.
    await user.click(within(help).getByRole("button", { name: "HELP-118 Customer portal" }));
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: HELP, id: 101 });
  });
});

describe("at a phone's width", () => {
  beforeEach(() => phoneWidth(true));

  function chips(): [string, string | null][] {
    return within(screen.getByRole("group", { name: "Columns" }))
      .getAllByRole("button")
      .map((chip) => [chip.textContent ?? "", chip.getAttribute("aria-pressed")]);
  }

  function chip(name: string) {
    return within(screen.getByRole("group", { name: "Columns" })).getByRole("button", {
      name: new RegExp(`^${name} \\d+$`),
    });
  }

  it("shows one column at a time, chosen by its chip, the Done zone the last", async () => {
    const user = userEvent.setup();
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);

    await within(board()).findByRole("group", { name: "Columns" });
    expect(chips()).toEqual([
      ["New 1", "true"],
      ["Active 3", "false"],
      ["Resolved 1", "false"],
      ["Done 2", "false"],
    ]);
    expect(sections()).toEqual(["New"]);

    await user.click(chip("Active"));

    expect(chip("Active")).toHaveAttribute("aria-pressed", "true");
    expect(sections()).toEqual(["Active"]);
    expect(cardNames(column("Active"))).toHaveLength(3);

    await user.click(chip("Done"));

    expect(sections()).toEqual(["Done"]);
    expect(within(column("Done")).getByRole("button", { name: "Done 2" })).toBeInTheDocument();
  });

  it("has no Done zone chip when Incl. done shows the Done column", async () => {
    mockServer(() =>
      json({
        ...STORIES,
        columns: [...STORIES.columns, { name: "Closed", split: false, cards: STORIES.done.recent }],
      }),
    );
    renderColumns({ ...WEBSHOP_STORIES, q: "pay", done: true });

    await within(board()).findByRole("group", { name: "Columns" });
    expect(chips().map(([name]) => name)).toEqual(["New 1", "Active 3", "Resolved 1", "Closed 2"]);
  });

  it("falls back to the first column when the chosen one is gone", async () => {
    const user = userEvent.setup();
    mockServer((query) =>
      json(
        query.get("q") === null ? STORIES : { ...STORIES, columns: STORIES.columns.slice(0, 2) },
      ),
    );
    const { rerender } = renderColumns(WEBSHOP_STORIES);
    await user.click(await within(board()).findByRole("button", { name: /^Resolved \d+$/ }));
    expect(sections()).toEqual(["Resolved"]);

    rerender({ ...WEBSHOP_STORIES, q: "x" });

    await vi.waitFor(() => expect(sections()).toEqual(["New"]));
    expect(chip("New")).toHaveAttribute("aria-pressed", "true");
  });
});
