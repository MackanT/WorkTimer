import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import type { BoardCard, NewItem } from "./Card";
import { Columns, DRAG_HINT, type BoardItems } from "./Columns";
import { START_FILTERS, type BoardFilters, type WorkItemRef } from "./types";
import type { BoardTab, BoardTabs } from "./useBoard";
import { UNASSIGNED_COLUMN } from "./useMove";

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

/** Webshop's stories with one in no board column: in the Unassigned column, after the others. */
const WITH_UNASSIGNED: BoardItems = {
  ...STORIES,
  columns: [
    ...STORIES.columns,
    {
      name: UNASSIGNED_COLUMN,
      split: false,
      cards: [card(120, "Write the returns policy", { state: "New", column: null })],
    },
  ],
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

/** A move's POST (…/move): its path and body. */
interface Moved {
  path: string;
  body: unknown;
}

let moved: Moved[] = [];

/** The move's answer: a response, or one that waits. */
type MoveAnswer = (move: Moved) => Response | Promise<Response>;

function mockServer(answer: Answer, move?: MoveAnswer, tabs: BoardTabs = TABS) {
  asked = [];
  moved = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/board") return json(tabs);
      if (url.pathname === "/api/board/items") {
        asked.push(url.searchParams);
        return answer(url.searchParams);
      }
      if (move && init?.method === "POST" && url.pathname.endsWith("/move")) {
        const each = { path: url.pathname, body: JSON.parse(String(init.body)) };
        moved.push(each);
        return move(each);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

/** A response that waits until `answer` is called. */
function waiting() {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => (answer = resolve));
  return { response: () => response, answer: (r: Response) => answer(r) };
}

let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function phoneWidth(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** The view on `filters`; with `adds`, the page's add (onAdd) too. */
function renderColumns(filters: BoardFilters, { adds = false } = {}) {
  const onOpen = vi.fn<(item: WorkItemRef) => void>();
  const onAdd = vi.fn<(item: NewItem) => void>();
  const client = createQueryClient();
  const wrap = (shown: BoardFilters): ReactNode => (
    <QueryClientProvider client={client}>
      <FluentProvider theme={theme}>
        <Columns filters={shown} onOpen={onOpen} onAdd={adds ? onAdd : undefined} />
      </FluentProvider>
    </QueryClientProvider>
  );
  const view = render(wrap(filters));
  return { onOpen, onAdd, rerender: (next: BoardFilters) => view.rerender(wrap(next)) };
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

/** A card's ⋮ menu, opened: its Move to… targets' names. */
async function moveTo(user: ReturnType<typeof userEvent.setup>, id: number) {
  await user.click(within(board()).getByRole("button", { name: `More for #${id}` }));
  const group = await screen.findByRole("group", { name: "Move to" });
  return {
    names: within(group)
      .getAllByRole("menuitem")
      .map((item) => item.textContent),
    choose: (name: string) => user.click(within(group).getByRole("menuitem", { name })),
  };
}

/**
 * The places a card can be dragged to, as laid out: the phone's column chips,
 * then the board's sections (its columns and the Done zone), left to right.
 */
function slots(): Element[] {
  const view = document.querySelector('section[aria-label="Board"]');
  if (view === null) return [];
  const chips = view.querySelector('[role="group"][aria-label="Columns"]');
  return [...(chips?.querySelectorAll("button") ?? []), ...view.querySelectorAll("section")];
}

const SLOT_WIDTH = 300;
const SLOT_HEIGHT = 600;

/** The card a drag picked up: the copy that follows it (DragOverlay's) starts where it is. */
let lifted: Element | null = null;

/**
 * Lays the board out as a browser would, for @dnd-kit to find what a card is
 * over (jsdom lays nothing out): each slot side by side, SLOT_WIDTH apart,
 * what is inside one (a card) on it, and the dragged copy on the card lifted.
 */
function layOut() {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
    this: Element,
  ) {
    const copy = this.closest("[inert]") !== null || this.querySelector(":scope > [inert]");
    const element = copy && lifted !== null ? lifted : this;
    const at = slots().findIndex((slot) => slot === element || slot.contains(element));
    const [left, width, height] = at < 0 ? [0, 0, 0] : [at * SLOT_WIDTH, 280, SLOT_HEIGHT];
    const rect = { x: left, y: 0, left, top: 0, width, height, right: left + width };
    return { ...rect, bottom: height, toJSON: () => rect } as DOMRect;
  });
}

function middle(element: Element) {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { clientX: left + width / 2, clientY: top + height / 2 };
}

const MOUSE = { isPrimary: true, button: 0, pointerType: "mouse", pointerId: 1 };

/** Picks `item` up with the mouse: `over` then moves it onto a target's middle, `drop` lets go. */
function pickUp(item: HTMLElement) {
  lifted = item;
  let at = middle(item);
  fireEvent.pointerDown(item, { ...MOUSE, ...at });
  fireEvent.pointerMove(document, { ...MOUSE, clientX: at.clientX + 20, clientY: at.clientY });
  return {
    over: (target: Element) => {
      at = middle(target);
      fireEvent.pointerMove(document, { ...MOUSE, ...at });
    },
    drop: () => fireEvent.pointerUp(document, { ...MOUSE, ...at }),
  };
}

/** Drags `item` with the mouse and drops it on `target`'s middle. */
function dragOnto(item: HTMLElement, target: Element) {
  const drag = pickUp(item);
  drag.over(target);
  drag.drop();
}

/** What @dnd-kit last told a screen reader about the drag. */
function announced(): string {
  return document.querySelector('[id^="DndLiveRegion"]')?.textContent ?? "";
}

beforeEach(() => {
  phoneWidth(false);
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  lifted = null;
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

describe("moving a card", () => {
  const REFUSAL = "Demo board says “The field Acceptance Criteria must have a value.”";

  it("Move to… lists the board's other columns, then its Done column", async () => {
    const user = userEvent.setup();
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "Active" });

    expect((await moveTo(user, 103)).names).toEqual(["New", "Resolved", "Closed"]);
    await user.keyboard("{Escape}");
    expect((await moveTo(user, 107)).names).toEqual(["New", "Active", "Closed"]);
  });

  it("Move to… lists the Done column once when Incl. done shows it", async () => {
    const user = userEvent.setup();
    const closed = { name: "Closed", split: false, cards: STORIES.done.recent };
    mockServer(() => json({ ...STORIES, columns: [...STORIES.columns, closed] }));
    renderColumns({ ...WEBSHOP_STORIES, q: "o", done: true });
    await within(board()).findByRole("region", { name: "Closed" });

    expect((await moveTo(user, 106)).names).toEqual(["Active", "Resolved", "Closed"]);
    await user.keyboard("{Escape}");
    expect((await moveTo(user, 110)).names).toEqual(["New", "Active", "Resolved"]);
  });

  it("shows the move at once, and keeps it once accepted, with a toast", async () => {
    const user = userEvent.setup();
    const later = waiting();
    mockServer(() => json(STORIES), later.response);
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "New" });

    await (await moveTo(user, 106)).choose("Resolved");

    // At once, before the answer.
    await vi.waitFor(() =>
      expect(cardNames(column("Resolved"))).toEqual([
        "#107 Check postal codes while typing",
        "#106 Save the delivery address",
      ]),
    );
    expect(cardNames(column("New"))).toEqual([]);
    expect(moved).toEqual([{ path: "/api/work-items/6/106/move", body: { column: "Resolved" } }]);

    later.answer(json({ ...STORIES.columns[0].cards[0], state: "Resolved", column: "Resolved" }));

    await vi.waitFor(() =>
      expect(notifications).toEqual([
        { text: "#106: New → Resolved", intent: "success", sticky: false },
      ]),
    );
    // Then the board loads again.
    await vi.waitFor(() => expect(asked).toHaveLength(2));
  });

  it("puts a refused card back where it was, with the tracker's message", async () => {
    const user = userEvent.setup();
    const later = waiting();
    mockServer(() => json(STORIES), later.response);
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "Active" });

    await (await moveTo(user, 109)).choose("Resolved");
    await vi.waitFor(() => expect(cardNames(column("Resolved"))).toHaveLength(2));

    later.answer(json({ detail: REFUSAL }, 409));

    await vi.waitFor(() =>
      expect(notifications).toEqual([
        {
          text: `Couldn’t move #109. ${REFUSAL} It stays in Active.`,
          intent: "warning",
          sticky: false,
        },
      ]),
    );
    expect(cardNames(column("Active"))).toEqual([
      "#103 Show the order summary beside the payment form",
      "#109 Pay by invoice",
      "#113 Suggest products while typing",
    ]);
    const back = within(column("Active")).getByRole("article", { name: "#109 Pay by invoice" });
    expect(within(back).getByText("✓ Done")).toBeInTheDocument();
    expect(cardNames(column("Resolved"))).toEqual(["#107 Check postal codes while typing"]);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
  });

  it("without a connection: back, saying the tracker is not connected", async () => {
    const user = userEvent.setup();
    mockServer(
      () => json(STORIES),
      () => json({ detail: "Not connected to Demo board" }, 409),
    );
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "New" });

    await (await moveTo(user, 106)).choose("Active");

    await vi.waitFor(() =>
      expect(notifications).toEqual([
        {
          text: "Not connected to Demo board: #106 was not moved.",
          intent: "warning",
          sticky: false,
        },
      ]),
    );
    expect(cardNames(column("New"))).toEqual(["#106 Save the delivery address"]);
    expect(cardNames(column("Active"))).toHaveLength(3);
    // The focus is back on the card's ⋮ button, in its column.
    await vi.waitFor(() =>
      expect(within(column("New")).getByRole("button", { name: "More for #106" })).toHaveFocus(),
    );
  });

  it("to the Done zone: the card leaves the columns, and the zone counts it", async () => {
    const user = userEvent.setup();
    const later = waiting();
    mockServer(() => json(STORIES), later.response);
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", { name: "New" });

    await (await moveTo(user, 106)).choose("Closed");

    expect(await within(board()).findByRole("button", { name: "Done 3" })).toBeInTheDocument();
    expect(cardNames(column("New"))).toEqual([]);
    expect(moved[0].body).toEqual({ column: "Closed" });
    later.answer(json({ ...STORIES.columns[0].cards[0], state: "Closed", column: "Closed" }));
    await vi.waitFor(() => expect(notifications[0]?.text).toBe("#106: New → Closed"));
  });

  it("drags where the tracker is connected: the cards take the focus, the zone a drop", async () => {
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);

    const story = await within(board()).findByRole("article", { name: /^#103 / });
    expect(story).toHaveAttribute("tabindex", "0");
    expect(story).toHaveAccessibleDescription(/press Space or Enter/);
    expect(
      within(column("Done")).getByRole("button", { name: "Done 2" }),
    ).toHaveAccessibleDescription("Drop a card here, or click to see the recent ones");
  });

  it("a tab whose tracker is not connected: its cards do not drag, Move to… stays", async () => {
    const user = userEvent.setup();
    const offline = { ...TABS, tabs: [tab(HELPDESK), tab(WEBSHOP, { connected: false })] };
    mockServer(
      () => json(STORIES),
      () => json({ detail: "Not connected to Demo board" }, 409),
      offline,
    );
    renderColumns(WEBSHOP_STORIES);

    const story = await within(board()).findByRole("article", { name: /^#103 / });
    await vi.waitFor(() => expect(story).not.toHaveAttribute("tabindex"));
    expect(
      within(column("Done")).getByRole("button", { name: "Done 2" }),
    ).toHaveAccessibleDescription("Click to see the recent ones");

    await (await moveTo(user, 103)).choose("New");

    await vi.waitFor(() =>
      expect(notifications[0]?.text).toBe("Not connected to Demo board: #103 was not moved."),
    );
    expect(cardNames(column("Active"))).toHaveLength(3);
  });
});

describe("adding under a card", () => {
  it("hands each card the page's add: its ＋ and its ⋮ menu's Add <type>", async () => {
    const user = userEvent.setup();
    mockServer(() => json(STORIES));
    const { onAdd, onOpen } = renderColumns(WEBSHOP_STORIES, { adds: true });

    const story = await within(board()).findByRole("article", { name: /^#103 / });
    await user.click(within(story).getByRole("button", { name: "Add Task under #103" }));
    expect(onAdd).toHaveBeenLastCalledWith({
      customerId: SHOP,
      project: "Webshop",
      type: "Task",
      parent: 103,
    });

    await user.click(within(board()).getByRole("button", { name: "More for #107" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add Task" }));
    expect(onAdd).toHaveBeenLastCalledWith({
      customerId: SHOP,
      project: "Webshop",
      type: "Task",
      parent: 107,
    });
    expect(onAdd).toHaveBeenCalledTimes(2);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("gives no card an add without the page's", async () => {
    mockServer(() => json(STORIES));
    renderColumns(WEBSHOP_STORIES);

    await within(board()).findByRole("article", { name: /^#103 / });
    expect(within(board()).queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
  });

  it("gives none to the cards of a tracker not connected", async () => {
    const user = userEvent.setup();
    const offline = { ...TABS, tabs: [tab(HELPDESK), tab(WEBSHOP, { connected: false })] };
    mockServer(() => json(STORIES), undefined, offline);
    renderColumns(WEBSHOP_STORIES, { adds: true });

    const story = await within(board()).findByRole("article", { name: /^#103 / });
    await vi.waitFor(() =>
      expect(within(story).queryByRole("button", { name: /^Add / })).not.toBeInTheDocument(),
    );
    await user.click(within(story).getByRole("button", { name: "More for #103" }));
    expect(await screen.findByRole("menuitem", { name: "Open in Demo" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Add / })).not.toBeInTheDocument();
  });

  it("on the combined board, gives it to each card whose own tracker is connected", async () => {
    const user = userEvent.setup();
    const helpdeskDown = { ...TABS, tabs: [tab(HELPDESK, { connected: false }), tab(WEBSHOP)] };
    mockServer(() => json(EPICS_101), undefined, helpdeskDown);
    const { onAdd } = renderColumns(COMBINED_EPICS, { adds: true });

    const doing = await within(board()).findByRole("region", { name: "In progress" });
    const [shop, help] = within(doing).getAllByRole("article");
    await vi.waitFor(() =>
      expect(within(help).queryByRole("button", { name: /^Add / })).not.toBeInTheDocument(),
    );
    await user.click(within(shop).getByRole("button", { name: "Add Feature under #101" }));

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: SHOP,
      project: "Webshop",
      type: "Feature",
      parent: 101,
    });
  });
});

describe("the Unassigned column", () => {
  const UNASSIGNED = { name: UNASSIGNED_COLUMN };

  it("shows its cards, and Move to… never offers it, but takes its cards out", async () => {
    const user = userEvent.setup();
    const later = waiting();
    mockServer(() => json(WITH_UNASSIGNED), later.response);
    renderColumns(WEBSHOP_STORIES);

    const unassigned = await within(board()).findByRole("region", UNASSIGNED);
    expect(sections()).toEqual(["New", "Active", "Resolved", UNASSIGNED_COLUMN, "Done"]);
    expect(cardNames(unassigned)).toEqual(["#120 Write the returns policy"]);

    expect((await moveTo(user, 103)).names).toEqual(["New", "Resolved", "Closed"]);
    await user.keyboard("{Escape}");
    const from = await moveTo(user, 120);
    expect(from.names).toEqual(["New", "Active", "Resolved", "Closed"]);
    await from.choose("Active");

    await vi.waitFor(() => expect(cardNames(column("Active"))).toHaveLength(4));
    expect(within(column(UNASSIGNED_COLUMN)).getByText("No items")).toBeInTheDocument();
    expect(moved).toEqual([{ path: "/api/work-items/6/120/move", body: { column: "Active" } }]);
    later.answer(json({ ...WITH_UNASSIGNED.columns[3].cards[0], column: "Active" }));
    await vi.waitFor(() => expect(notifications[0]?.text).toBe(`#120: ${UNASSIGNED_COLUMN} → Active`));
  });

  it("takes no drop, where another column does", async () => {
    mockServer(
      () => json(WITH_UNASSIGNED),
      () => json({ ...STORIES.columns[0].cards[0], column: "Resolved" }),
    );
    renderColumns(WEBSHOP_STORIES);
    const story = await within(board()).findByRole("article", { name: /^#106 / });
    layOut();

    const drag = pickUp(story);
    drag.over(column(UNASSIGNED_COLUMN));
    expect(announced()).toBe("#106 is over no column.");
    drag.drop();

    expect(announced()).toBe("#106 was put back.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(moved).toEqual([]);
    expect(cardNames(column("New"))).toEqual(["#106 Save the delivery address"]);
    expect(cardNames(column(UNASSIGNED_COLUMN))).toEqual(["#120 Write the returns policy"]);

    // The same drag onto Resolved moves it.
    dragOnto(within(column("New")).getByRole("article"), column("Resolved"));

    expect(announced()).toBe("#106 was dropped on the Resolved column.");
    await vi.waitFor(() =>
      expect(moved).toEqual([{ path: "/api/work-items/6/106/move", body: { column: "Resolved" } }]),
    );
  });

  it("lets its cards be dragged out of it, onto a column or the Done zone", async () => {
    mockServer(
      () => json(WITH_UNASSIGNED),
      () => json({ ...WITH_UNASSIGNED.columns[3].cards[0], state: "Closed", column: "Closed" }),
    );
    renderColumns(WEBSHOP_STORIES);
    const story = await within(board()).findByRole("article", { name: /^#120 / });
    layOut();

    dragOnto(story, column("Done"));

    expect(announced()).toBe("#120 was dropped on the Done zone.");
    await vi.waitFor(() =>
      expect(moved).toEqual([{ path: "/api/work-items/6/120/move", body: { column: "Closed" } }]),
    );
  });

  it("is passed over by the keyboard, which takes its cards to the targets beside it", async () => {
    const user = userEvent.setup();
    mockServer(
      () => json(WITH_UNASSIGNED),
      (move) => json({ ...WITH_UNASSIGNED.columns[3].cards[0], id: Number(move.path.split("/")[4]) }),
    );
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("region", UNASSIGNED);
    layOut();
    /** Picks the card `id` up with the keyboard and takes it one step with `key`: what is heard. */
    const step = async (id: number, key: string) => {
      const item = within(board()).getByRole("article", { name: new RegExp(`^#${id} `) });
      lifted = item;
      item.focus();
      await user.keyboard("[Space]");
      await user.keyboard(`[${key}]`);
      return announced();
    };

    // From Resolved, → passes it by for the Done zone; ← from the Done zone too.
    expect(await step(107, "ArrowRight")).toBe("#107 is over the Done zone.");
    await user.keyboard("[ArrowLeft]");
    expect(announced()).toBe("#107 is over the Resolved column.");
    await user.keyboard("[Escape]");
    // From it: ← to Resolved, → to the Done zone.
    expect(await step(120, "ArrowLeft")).toBe("#120 is over the Resolved column.");
    await user.keyboard("[Escape]");
    expect(await step(120, "ArrowRight")).toBe("#120 is over the Done zone.");
    await user.keyboard("[Space]");

    await vi.waitFor(() =>
      expect(moved).toEqual([{ path: "/api/work-items/6/120/move", body: { column: "Closed" } }]),
    );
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

  it("moves a card by the category of the column it goes to", async () => {
    const user = userEvent.setup();
    const helpdesk = EPICS_101.columns[1].cards[1];
    const later = waiting();
    mockServer(() => json(EPICS_101), later.response);
    renderColumns(COMBINED_EPICS);
    await within(board()).findByRole("region", { name: "In progress" });

    // The Helpdesk's #101, by its customer: the other column, then Done.
    const help = within(column("In progress")).getByRole("article", {
      name: "#101 HELP-118 Customer portal",
    });
    await user.click(within(help).getByRole("button", { name: "More for #101" }));
    const group = await screen.findByRole("group", { name: "Move to" });
    expect(
      within(group)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["To do", "Done"]);
    await user.click(within(group).getByRole("menuitem", { name: "Done" }));

    await vi.waitFor(() =>
      expect(moved).toEqual([
        { path: "/api/work-items/7/101/move", body: { category: "Completed" } },
      ]),
    );
    // At once: the zone counts it.
    expect(await within(board()).findByRole("button", { name: "Done 1" })).toBeInTheDocument();
    later.answer(json({ ...helpdesk, state: "Done", column: "Done" }));
    await vi.waitFor(() => expect(notifications[0]?.text).toBe("#101: In progress → Done"));
  });

  it("sends To do's category, Proposed", async () => {
    const user = userEvent.setup();
    mockServer(
      () => json(EPICS_101),
      () => json(EPICS_101.columns[1].cards[0]),
    );
    renderColumns(COMBINED_EPICS);
    await within(board()).findByRole("region", { name: "In progress" });

    const shop = within(column("In progress")).getByRole("article", {
      name: "#101 Checkout redesign",
    });
    await user.click(within(shop).getByRole("button", { name: "More for #101" }));
    await user.click(await screen.findByRole("menuitem", { name: "To do" }));

    await vi.waitFor(() =>
      expect(moved).toEqual([
        { path: "/api/work-items/6/101/move", body: { category: "Proposed" } },
      ]),
    );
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

  it("moves with Move to… there too, the hint under the chips saying how", async () => {
    const user = userEvent.setup();
    const later = waiting();
    mockServer(() => json(STORIES), later.response);
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("group", { name: "Columns" });
    expect(within(board()).getByText(DRAG_HINT)).toBeInTheDocument();

    await (await moveTo(user, 106)).choose("Active");

    // At once: New is empty and Active counts it.
    await vi.waitFor(() => expect(chips().map(([name]) => name)).toContain("Active 4"));
    expect(chip("New")).toHaveTextContent("New 0");
    later.answer(json({ ...STORIES.columns[0].cards[0], column: "Active" }));
    await vi.waitFor(() => expect(notifications[0]?.text).toBe("#106: New → Active"));
  });

  it("has no hint on a tab whose tracker is not connected", async () => {
    const offline = { ...TABS, tabs: [tab(HELPDESK), tab(WEBSHOP, { connected: false })] };
    mockServer(() => json(STORIES), undefined, offline);
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("group", { name: "Columns" });

    await vi.waitFor(() => expect(within(board()).queryByText(DRAG_HINT)).not.toBeInTheDocument());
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

  it("shows the Unassigned column's chip, which takes no drop", async () => {
    const user = userEvent.setup();
    mockServer(
      () => json(WITH_UNASSIGNED),
      () => json({ ...STORIES.columns[0].cards[0], column: "Resolved" }),
    );
    renderColumns(WEBSHOP_STORIES);
    await within(board()).findByRole("group", { name: "Columns" });
    expect(chips().map(([name]) => name)).toEqual([
      "New 1",
      "Active 3",
      "Resolved 1",
      `${UNASSIGNED_COLUMN} 1`,
      "Done 2",
    ]);
    layOut();

    dragOnto(within(column("New")).getByRole("article"), chip(UNASSIGNED_COLUMN));

    expect(announced()).toBe("#106 was put back.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(moved).toEqual([]);
    expect(chip("New")).toHaveTextContent("New 1");

    dragOnto(within(column("New")).getByRole("article"), chip("Resolved"));
    await vi.waitFor(() =>
      expect(moved).toEqual([{ path: "/api/work-items/6/106/move", body: { column: "Resolved" } }]),
    );

    // Its chip shows its cards.
    await user.click(chip(UNASSIGNED_COLUMN));
    expect(sections()).toEqual([UNASSIGNED_COLUMN]);
    expect(cardNames(column(UNASSIGNED_COLUMN))).toEqual(["#120 Write the returns policy"]);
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
