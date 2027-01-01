import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { theme } from "../theme";
import { TABS_KEY } from "./boardKeys";
import type { BoardCard, NewItem } from "./Card";
import {
  CLOSED_HINT,
  DONE_LEGEND,
  HierarchyView,
  NO_COLUMN_LEGEND,
  TREE_GROUND,
} from "./HierarchyView";
import { START_FILTERS, type BoardFilters, type WorkItemRef } from "./types";
import type { BoardTab, BoardTabs } from "./useBoard";

type BoardTree = components["schemas"]["BoardTree"];
type TreeRow = components["schemas"]["BoardTreeRow"];
type BoardItems = components["schemas"]["BoardItems"];

// ── The seed's Demo trackers, as GET /api/board and /api/board/tree give them ──

function tab(
  key: string,
  customerId: number,
  types: string[],
  preferred: string,
  movesState: string[] = [],
): BoardTab {
  const [customer, project = null] = key.split(" · ");
  return {
    key,
    label: key,
    customer_id: customerId,
    customer,
    project,
    color: "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types,
    preferred_type: preferred,
    moves_state: movesState,
  };
}

const WEBSHOP = "Demo Webshop · Webshop";
const HELPDESK = "Demo Helpdesk";
const EMPTY_TAB = "Demo Webshop · Data Platform";

const TABS: BoardTabs = {
  state: "ready",
  syncing: false,
  tabs: [
    tab(HELPDESK, 7, ["Sub-task", "Story", "Epic"], "Story"),
    tab(WEBSHOP, 6, ["Task", "User Story", "Feature", "Epic"], "User Story", ["Task"]),
    tab(EMPTY_TAB, 6, ["Task", "Issue", "Epic"], "Issue", ["Task"]),
  ],
  combined_levels: ["Epics", "Features", "Working items", "Tasks"],
};

function row(id: number, type: string, title: string, depth: number, more: Partial<TreeRow> = {}) {
  return {
    id,
    type,
    title,
    depth,
    parent_id: null,
    column: "Active",
    done: false,
    done_half: false,
    assignee: "Alex Demo",
    progress: null,
    tasks: null,
    ...more,
  } satisfies TreeRow;
}

function progress(done: number, total: number) {
  return { done, total };
}

function tasks(rows: TreeRow[]) {
  return { count: rows.length, rows };
}

/** Webshop's tree with Closed: every item, the done and removed ones too. */
const WEBSHOP_CLOSED: TreeRow[] = [
  row(101, "Epic", "Checkout redesign", 0, { progress: progress(1, 5) }),
  row(102, "Feature", "One-page checkout", 1, { parent_id: 101, progress: progress(0, 3) }),
  row(103, "User Story", "Show the order summary beside the payment form", 2, {
    parent_id: 102,
    tasks: tasks([
      row(104, "Task", "Build the summary component", 3, { parent_id: 103, column: null }),
      row(105, "Task", "Write tests for the summary", 3, {
        parent_id: 103,
        column: null,
        assignee: null,
      }),
    ]),
  }),
  row(106, "User Story", "Save the delivery address for next time", 2, {
    parent_id: 102,
    column: "New",
    assignee: null,
    tasks: tasks([]),
  }),
  row(107, "User Story", "Check postal codes while typing", 2, {
    parent_id: 102,
    column: "Resolved",
    assignee: "Robin Demo",
    tasks: tasks([]),
  }),
  row(108, "Feature", "Payment options", 1, {
    parent_id: 101,
    column: "New",
    assignee: null,
    progress: progress(1, 2),
  }),
  row(109, "User Story", "Pay by invoice", 2, {
    parent_id: 108,
    done_half: true,
    assignee: null,
    tasks: tasks([]),
  }),
  row(110, "User Story", "Remember the last payment method", 2, {
    parent_id: 108,
    column: "Closed",
    done: true,
    assignee: "Robin Demo",
    tasks: tasks([]),
  }),
  row(111, "Epic", "Product search", 0, {
    column: "New",
    assignee: null,
    progress: progress(0, 1),
  }),
  row(112, "Feature", "Search suggestions", 1, {
    parent_id: 111,
    column: "New",
    assignee: null,
    progress: progress(0, 1),
  }),
  row(113, "User Story", "Suggest products while typing", 2, {
    parent_id: 112,
    done_half: true,
    assignee: "Sam Demo",
    tasks: tasks([]),
  }),
  row(114, "User Story", "Highlight the matched words", 2, {
    parent_id: 112,
    column: null,
    assignee: null,
    tasks: tasks([]),
  }),
  row(115, "Epic", "Faster product pages", 0, {
    column: "Closed",
    done: true,
    assignee: "Sam Demo",
    progress: progress(1, 1),
  }),
  row(116, "Feature", "Load images on demand", 1, {
    parent_id: 115,
    column: "Closed",
    done: true,
    assignee: "Sam Demo",
    progress: progress(1, 1),
  }),
  row(117, "User Story", "Load product images on scroll", 2, {
    parent_id: 116,
    column: "Closed",
    done: true,
    assignee: "Sam Demo",
    tasks: tasks([
      row(118, "Task", "Measure the page load before and after", 3, {
        parent_id: 117,
        column: null,
        done: true,
        assignee: "Sam Demo",
      }),
    ]),
  }),
];

/** What Closed adds: the done items and the removed one (114). */
const CLOSED_ONLY = new Set([110, 114, 115, 116, 117]);

/** Webshop's tree without Closed. */
const WEBSHOP_OPEN = WEBSHOP_CLOSED.filter((each) => !CLOSED_ONLY.has(each.id));

/** Helpdesk's tree (Jira-like: no task level, its Sub-tasks are rows). */
const HELPDESK_OPEN: TreeRow[] = [
  row(101, "Epic", "HELP-118 Customer portal", 0, {
    column: "In Progress",
    progress: progress(0, 3),
  }),
  row(102, "Story", "HELP-119 Reset a password without calling support", 1, {
    parent_id: 101,
    column: "In Review",
    assignee: "Robin Demo",
  }),
  row(104, "Sub-task", "HELP-121 Expire the link after an hour", 2, {
    parent_id: 102,
    column: "In Progress",
    assignee: "Robin Demo",
  }),
  row(105, "Story", "HELP-122 Show open tickets on the start page", 1, {
    parent_id: 101,
    column: "To Do",
    assignee: null,
  }),
  row(108, "Epic", "HELP-125 Faster first answers", 0, {
    column: "To Do",
    assignee: null,
    progress: progress(1, 2),
  }),
];

/** A row with its depth (and its tasks') less `base`. */
function rebase(each: TreeRow, base: number): TreeRow {
  return {
    ...each,
    depth: each.depth - base,
    tasks: each.tasks && { ...each.tasks, rows: each.tasks.rows.map((t) => rebase(t, base)) },
  };
}

/** The subtree of `id` in `rows`, as the API focuses it; null when it is not there. */
function subtree(rows: TreeRow[], id: number): TreeRow[] | null {
  const start = rows.findIndex((each) => each.id === id);
  if (start < 0) return null;
  const base = rows[start].depth;
  const found = [rebase(rows[start], base)];
  for (let i = start + 1; i < rows.length && rows[i].depth > base; i++) {
    found.push(rebase(rows[i], base));
  }
  return found;
}

/** The columns of the rows and their tasks that are not done, sorted. */
function columnsOf(rows: TreeRow[]): string[] {
  const seen = new Set<string>();
  const add = (list: TreeRow[]) =>
    list.forEach((each) => {
      if (each.column && !each.done) seen.add(each.column);
      add(each.tasks?.rows ?? []);
    });
  add(rows);
  return [...seen].sort();
}

/** The Focus options: the items above the working level, root level first, then by id. */
function optionsOf(rows: TreeRow[]) {
  const upper = rows.filter((each) => each.progress !== null);
  const level = (each: TreeRow) => (each.type === "Epic" ? 0 : 1);
  return upper
    .sort((a, b) => level(a) - level(b) || a.id - b.id)
    .map((each) => ({ id: each.id, label: `${each.type} #${each.id}: ${each.title}` }));
}

/** A tree as the API answers it: the whole tree, or `focus`'s subtree. */
function treeOf(all: TreeRow[], focus: number, defaultFocus: number | null = null) {
  const rows = focus === 0 ? all : subtree(all, focus);
  if (rows === null) return null;
  return {
    state: "ready",
    rows,
    focus_options: optionsOf(all),
    default_focus: defaultFocus,
    columns: columnsOf(rows),
  } satisfies BoardTree;
}

// ── The server ──────────────────────────────────────────────────────────────

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const NO_FOCUS = { detail: "No such item to focus on in this tab" };

interface Server {
  /** Each GET /api/board/tree's query. */
  trees: URLSearchParams[];
  /** The tree for a request; the seed's trees by default. */
  answer: (tab: string, focus: number | null, closed: boolean) => Response;
  /** Each GET /api/board/items' query (the level below a focused item). */
  items: URLSearchParams[];
}

let server: Server;

/** The seed's trees: Webshop's, Helpdesk's, and an empty one; a focus not shown is a 404. */
function seedAnswer(tabKey: string, focus: number | null, closed: boolean): Response {
  if (tabKey === EMPTY_TAB) return json(treeOf([], 0));
  if (tabKey !== HELPDESK && tabKey !== WEBSHOP) return json({ detail: "No such tab" }, 404);
  const webshop = closed ? WEBSHOP_CLOSED : WEBSHOP_OPEN;
  const all = tabKey === HELPDESK ? HELPDESK_OPEN : webshop;
  const tree = treeOf(all, focus ?? 0);
  return tree === null ? json(NO_FOCUS, 404) : json(tree);
}

/**
 * A type's board as GET /api/board/items gives it: one card of the type's,
 * whose child_level is the seed's level below it.
 */
function itemsAnswer(query: URLSearchParams): Response {
  const below: Record<string, BoardCard["child_level"]> = {
    Epic: { name: "Features", type: "Feature" },
    Feature: { name: "Stories", type: "User Story" },
    "User Story": { name: "Tasks", type: "Task" },
  };
  const type = query.get("type") ?? "";
  const card: BoardCard = {
    customer_id: 6,
    customer: "Demo Webshop",
    project: "Webshop",
    board: WEBSHOP,
    id: 999,
    type,
    title: "Another of the type",
    state: "New",
    column: "New",
    done_half: false,
    priority: 2,
    assignee: null,
    parent: null,
    children: [],
    child_level: below[type] ?? null,
  };
  const items: BoardItems = {
    state: "ready",
    columns: [{ name: "New", split: false, cards: [card] }],
    done: { column: "Closed", count: 0, recent: [] },
  };
  return json(items);
}

function mockServer(answer: Server["answer"] = seedAnswer): Server {
  server = { trees: [], answer, items: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname === "/api/board") return json(TABS);
      if (url.pathname === "/api/board/items") {
        server.items.push(url.searchParams);
        return itemsAnswer(url.searchParams);
      }
      if (url.pathname !== "/api/board/tree") return json({ detail: "Not found" }, 404);
      server.trees.push(url.searchParams);
      const focus = url.searchParams.get("focus");
      return server.answer(
        url.searchParams.get("tab") ?? "",
        focus === null ? null : Number(focus),
        url.searchParams.get("closed") === "true",
      );
    }),
  );
  return server;
}

/** The last tree asked for: its tab, focus (null: left out) and closed. */
function lastTree() {
  const query = server.trees[server.trees.length - 1];
  return { tab: query.get("tab"), focus: query.get("focus"), closed: query.get("closed") };
}

const FILTERS: BoardFilters = { ...START_FILTERS, tab: WEBSHOP, type: "User Story" };

/**
 * The view on `tab`'s filters, the page's tabs (`tabs`) already loaded; with
 * `adds`, the page's add and its add-under listener (onAdd, onAddUnder) too.
 */
function renderView(tabKey: string | null = WEBSHOP, { adds = false, tabs = TABS } = {}) {
  const queryClient = createQueryClient();
  queryClient.setQueryData(TABS_KEY, tabs);
  const onOpen = vi.fn<(item: WorkItemRef) => void>();
  const onAdd = vi.fn<(item: NewItem) => void>();
  const onAddUnder = vi.fn<(item: NewItem | null) => void>();
  const view = (key: string | null) => (
    <FluentProvider theme={theme}>
      <QueryClientProvider client={queryClient}>
        <HierarchyView
          filters={{ ...FILTERS, tab: key }}
          onOpen={onOpen}
          onAdd={adds ? onAdd : undefined}
          onAddUnder={adds ? onAddUnder : undefined}
        />
      </QueryClientProvider>
    </FluentProvider>
  );
  const result = render(view(tabKey));
  return {
    ...result,
    onOpen,
    onAdd,
    onAddUnder,
    showTab: (key: string | null) => result.rerender(view(key)),
  };
}

/** The tabs with `key`'s tracker not connected. */
function down(key: string): BoardTabs {
  return {
    ...TABS,
    tabs: TABS.tabs.map((each) => (each.key === key ? { ...each, connected: false } : each)),
  };
}

function findTree() {
  return screen.findByRole("list", { name: "Work items" });
}

/** An item's row. */
function rowOf(id: number): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-item="${id}"]`);
  if (!found) throw new Error(`No row for #${id}`);
  return found;
}

function queryRow(id: number): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-item="${id}"]`);
}

/** The ids of the rows shown, in order. */
function shownIds(): number[] {
  return [...document.querySelectorAll<HTMLElement>("[data-item]")].map((each) =>
    Number(each.dataset.item),
  );
}

function chipOf(id: number): HTMLElement {
  return rowOf(id).querySelector<HTMLElement>("[data-chip]")!;
}

function squareOf(id: number): HTMLElement {
  return rowOf(id).querySelector<HTMLElement>("[data-colour]")!;
}

function focusSelect() {
  return screen.getByRole("combobox", { name: "Focus" });
}

function closedBox() {
  return screen.getByRole("checkbox", { name: "Closed" });
}

function legend(): string[] {
  const list = screen.getByRole("list", { name: "Board column" });
  return within(list)
    .getAllByRole("listitem")
    .map((item) => item.textContent ?? "");
}

/** The legend's colour of `name`. */
function legendColour(name: string): string {
  const list = screen.getByRole("list", { name: "Board column" });
  const item = within(list)
    .getAllByRole("listitem")
    .find((each) => each.textContent === name);
  return item!.querySelector<HTMLElement>("[data-colour]")!.style.backgroundColor;
}

// ── Colours ─────────────────────────────────────────────────────────────────

/** #rrggbb or rgb(r, g, b) as its three channels. */
function channels(colour: string): number[] {
  const hex = /^#([0-9a-f]{6})$/i.exec(colour);
  if (hex) return [0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16));
  const rgb = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(colour);
  if (!rgb) throw new Error(`Not a colour: ${colour}`);
  return rgb.slice(1).map(Number);
}

/** WCAG 2's contrast ratio of two colours, 1 to 21. */
function contrast(a: string, b: string): number {
  const luminance = (colour: string) => {
    const [r, g, bl] = channels(colour).map((channel) => {
      const value = channel / 255;
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/** The same colour, whichever way it is written. */
function same(colour: string): string {
  return `rgb(${channels(colour).join(", ")})`;
}

/** The palette's first three: Webshop's Active, New and Resolved (its columns sorted). */
const [FIRST, SECOND, THIRD] = ["#60a5fa", "#22d3ee", "#fbbf24"].map(same);
const DONE_GREY = same("#a3a3a3");
const SLATE = same("#cbd5e1");

// ── The tests ───────────────────────────────────────────────────────────────

describe("the tree", () => {
  it("asks for the tab's tree and shows its rows as a list, indented by depth", async () => {
    mockServer();
    renderView();

    await findTree();

    expect(lastTree()).toEqual({ tab: WEBSHOP, focus: null, closed: "false" });
    expect(shownIds()).toEqual([101, 102, 103, 106, 107, 108, 109, 111, 112, 113]);
    expect(rowOf(101).style.paddingLeft).toBe("12px");
    expect(rowOf(102).style.paddingLeft).toBe("38px");
    expect(rowOf(103).style.paddingLeft).toBe("64px");
    expect(rowOf(111).style.paddingLeft).toBe("12px");
    // Nested: each row's item is inside its parent's.
    expect(rowOf(101).closest("li")!.contains(rowOf(103))).toBe(true);
    expect(rowOf(108).closest("li")!.contains(rowOf(103))).toBe(false);
  });

  it("shows a row's type, id, title, board column and assignee, or Unassigned", async () => {
    mockServer();
    renderView();
    await findTree();

    const epic = rowOf(101);
    expect(within(epic).getByText("Epic")).toBeInTheDocument();
    expect(within(epic).getByText("#101")).toBeInTheDocument();
    expect(within(epic).getByRole("button", { name: "Checkout redesign" })).toBeInTheDocument();
    expect(chipOf(101)).toHaveTextContent(/^Active$/);
    expect(within(epic).getByText("Alex Demo")).toBeInTheDocument();
    expect(within(rowOf(106)).getByText("Unassigned")).toBeInTheDocument();
    expect(chipOf(106)).toHaveTextContent(/^New$/);
  });

  it("reads <column> · done on an item in a split column's Done half", async () => {
    mockServer();
    renderView();
    await findTree();

    expect(chipOf(109)).toHaveTextContent(/^Active · done$/);
    expect(chipOf(103)).toHaveTextContent(/^Active$/);
  });

  it("closes and opens what is under a row; one with nothing under it has no toggle", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();
    const asked = server.trees.length;

    const toggle = within(rowOf(101)).getByRole("button", { name: "Close #101" });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAccessibleName("Open #101");
    expect(shownIds()).toEqual([101, 111, 112, 113]);
    expect(screen.queryByRole("button", { name: "One-page checkout" })).not.toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(shownIds()).toEqual([101, 102, 103, 106, 107, 108, 109, 111, 112, 113]);
    // A story with nothing under it but tasks, and one with none at all.
    expect(within(rowOf(103)).queryByRole("button", { name: /^(Open|Close) / })).toBeNull();
    expect(within(rowOf(106)).queryByRole("button", { name: /^(Open|Close) / })).toBeNull();
    // Opening and closing ask for nothing.
    expect(server.trees.length).toBe(asked);
  });

  it("shows N of M done with its bar on the upper levels only", async () => {
    mockServer();
    renderView();
    await findTree();

    const epic = within(rowOf(101)).getByRole("progressbar", { name: "Progress of #101" });
    expect(epic).toHaveTextContent("1 of 5 done");
    expect(epic).toHaveAttribute("aria-valuetext", "1 of 5 done");
    expect(epic).toHaveAttribute("aria-valuenow", "1");
    expect(epic).toHaveAttribute("aria-valuemax", "5");
    expect(epic.querySelector<HTMLElement>("[style]")!.style.width).toBe("20%");
    expect(within(rowOf(102)).getByRole("progressbar")).toHaveTextContent("0 of 3 done");
    expect(within(rowOf(108)).getByRole("progressbar")).toHaveTextContent("1 of 2 done");
    expect(within(rowOf(103)).queryByRole("progressbar")).toBeNull();
    // Upper levels' titles are bold, the working items' not.
    const upper = getComputedStyle(within(rowOf(101)).getByRole("button", { name: /^Checkout/ }));
    const working = getComputedStyle(within(rowOf(103)).getByRole("button", { name: /^Show/ }));
    expect(upper.fontWeight).not.toBe(working.fontWeight);
  });

  it("opens an item from its title, with the tab's customer", async () => {
    mockServer();
    const user = userEvent.setup();
    const { onOpen } = renderView();
    await findTree();

    await user.click(screen.getByRole("button", { name: "Payment options" }));

    expect(onOpen).toHaveBeenCalledWith({ customerId: 6, id: 108 });
  });
});

describe("the task folds", () => {
  it("folds a working item's tasks under it as N tasks, and unfolds them", async () => {
    mockServer();
    const user = userEvent.setup();
    const { onOpen } = renderView();
    await findTree();

    const fold = screen.getByRole("button", { name: "2 tasks under #103" });
    expect(fold).toHaveTextContent(/^2 tasks$/);
    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(queryRow(104)).toBeNull();
    // Under its item, a level deeper.
    expect(rowOf(103).closest("li")!.contains(fold)).toBe(true);
    expect(fold.closest("div")!.style.paddingLeft).toBe("90px");

    await user.click(fold);

    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(shownIds().slice(2, 5)).toEqual([103, 104, 105]);
    expect(rowOf(104).style.paddingLeft).toBe("116px");
    expect(chipOf(104)).toHaveTextContent(/^No column$/);
    expect(within(rowOf(105)).getByText("Unassigned")).toBeInTheDocument();
    await user.click(within(rowOf(104)).getByRole("button", { name: /^Build the summary/ }));
    expect(onOpen).toHaveBeenCalledWith({ customerId: 6, id: 104 });

    await user.click(fold);

    expect(fold).toHaveAttribute("aria-expanded", "false");
    expect(queryRow(104)).toBeNull();
  });

  it("folds nothing where a working item has no tasks, and reads 1 task for one", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();

    expect(screen.getAllByRole("button", { name: /tasks? under/ })).toHaveLength(1);

    await user.click(closedBox());

    expect(await screen.findByRole("button", { name: "1 task under #117" })).toHaveTextContent(
      /^1 task$/,
    );
  });

  it("folds nothing on a Jira-like tree: its Sub-tasks are rows", async () => {
    mockServer();
    renderView(HELPDESK);
    await findTree();

    expect(screen.queryByRole("button", { name: /tasks? under/ })).not.toBeInTheDocument();
    expect(shownIds()).toEqual([101, 102, 104, 105, 108]);
    expect(within(rowOf(104)).getByText("Sub-task")).toBeInTheDocument();
    expect(rowOf(104).style.paddingLeft).toBe("64px");
    expect(within(rowOf(102)).getByRole("button", { name: "Close #102" })).toBeInTheDocument();
  });
});

describe("the colours and the legend", () => {
  it("gives each column in view its colour, done items grey and tasks slate", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();

    expect(chipOf(101).style.color).toBe(FIRST);
    expect(squareOf(101).style.backgroundColor).toBe(FIRST);
    expect(chipOf(109).style.color).toBe(FIRST);
    expect(chipOf(106).style.color).toBe(SECOND);
    expect(chipOf(107).style.color).toBe(THIRD);
    expect(squareOf(107).style.backgroundColor).toBe(THIRD);
    expect(legend()).toEqual(["Active", "New", "Resolved", NO_COLUMN_LEGEND]);
    expect(legendColour("Active")).toBe(FIRST);
    expect(legendColour(NO_COLUMN_LEGEND)).toBe(SLATE);

    await user.click(screen.getByRole("button", { name: "2 tasks under #103" }));
    expect(chipOf(104).style.color).toBe(SLATE);
    expect(squareOf(104).style.backgroundColor).toBe(SLATE);

    await user.click(closedBox());

    await screen.findByRole("button", { name: "Remember the last payment method" });
    expect(chipOf(110)).toHaveTextContent(/^Closed$/);
    expect(chipOf(110).style.color).toBe(DONE_GREY);
    expect(squareOf(115).style.backgroundColor).toBe(DONE_GREY);
    // The removed story has no column: slate, as a task.
    expect(chipOf(114).style.color).toBe(SLATE);
    expect(legend()).toEqual(["Active", "New", "Resolved", NO_COLUMN_LEGEND, DONE_LEGEND]);
    expect(legendColour(DONE_LEGEND)).toBe(DONE_GREY);
    // A done title reads grey too.
    const done = getComputedStyle(within(rowOf(110)).getByRole("button", { name: /^Remember/ }));
    const open = getComputedStyle(within(rowOf(109)).getByRole("button", { name: /^Pay/ }));
    expect(done.color).not.toBe(open.color);
  });

  it("lists only the columns of a tree without tasks or done items", async () => {
    mockServer();
    renderView(HELPDESK);
    await findTree();

    expect(legend()).toEqual(["In Progress", "In Review", "To Do"]);
    expect(chipOf(101).style.color).toBe(FIRST);
    expect(chipOf(102).style.color).toBe(SECOND);
    expect(chipOf(105).style.color).toBe(THIRD);
  });

  it("takes eight colours at 4.5:1 for the chip's text, a ninth column the first", async () => {
    const names = ["A", "B", "C", "D", "E", "F", "G", "H", "I"];
    const rows = names.map((name, index) =>
      row(301 + index, "Epic", `Item ${name}`, 0, { column: name }),
    );
    mockServer(() => json(treeOf(rows, 0)));
    renderView();
    await findTree();

    const colours = rows.map((each) => chipOf(each.id).style.color);
    expect(new Set(colours.slice(0, 8)).size).toBe(8);
    expect(colours[8]).toBe(colours[0]);
    for (const colour of [...colours, DONE_GREY, SLATE]) {
      expect(contrast(colour, TREE_GROUND)).toBeGreaterThanOrEqual(4.5);
    }
    expect(legend()).toEqual(names);
  });
});

describe("Focus and Closed", () => {
  it("lists Whole tree, then the options, starting on the whole tree", async () => {
    mockServer();
    renderView();
    await findTree();

    expect(focusSelect()).toHaveValue("0");
    expect(within(focusSelect()).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Whole tree",
      "Epic #101: Checkout redesign",
      "Epic #111: Product search",
      "Feature #102: One-page checkout",
      "Feature #108: Payment options",
      "Feature #112: Search suggestions",
    ]);
  });

  it("asks for a Feature's subtree when chosen, and the whole tree with Whole tree", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();

    await user.selectOptions(focusSelect(), "Feature #102: One-page checkout");

    await waitFor(() => expect(shownIds()).toEqual([102, 103, 106, 107]));
    expect(lastTree()).toEqual({ tab: WEBSHOP, focus: "102", closed: "false" });
    expect(focusSelect()).toHaveValue("102");
    expect(rowOf(102).style.paddingLeft).toBe("12px");

    await user.selectOptions(focusSelect(), "Whole tree");

    await waitFor(() => expect(shownIds()).toHaveLength(10));
    expect(lastTree()).toEqual({ tab: WEBSHOP, focus: "0", closed: "false" });
    expect(focusSelect()).toHaveValue("0");
  });

  it("starts on the tree's default focus when it has one", async () => {
    mockServer((_tab, focus) => json(treeOf(WEBSHOP_OPEN, focus ?? 101, 101)));
    renderView();
    await findTree();

    expect(lastTree().focus).toBeNull();
    expect(focusSelect()).toHaveValue("101");
    expect(shownIds()[0]).toBe(101);
    expect(queryRow(111)).toBeNull();
  });

  it("adds the closed and removed items with Closed, and takes them away again", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();
    expect(closedBox()).not.toBeChecked();
    expect(closedBox()).toHaveAttribute("title", CLOSED_HINT);

    await user.click(closedBox());

    await screen.findByRole("button", { name: "Faster product pages" });
    expect(lastTree()).toEqual({ tab: WEBSHOP, focus: null, closed: "true" });
    expect(shownIds()).toEqual(WEBSHOP_CLOSED.map((each) => each.id));

    await user.click(closedBox());

    await waitFor(() => expect(queryRow(115)).toBeNull());
    expect(lastTree().closed).toBe("false");
    expect(queryRow(110)).toBeNull();
  });

  it("goes back to the default focus when Closed is unticked on a done focus", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();
    await user.click(closedBox());
    await screen.findByRole("option", { name: "Epic #115: Faster product pages" });
    await user.selectOptions(focusSelect(), "Epic #115: Faster product pages");
    await waitFor(() => expect(shownIds()).toEqual([115, 116, 117]));

    await user.click(closedBox());

    await waitFor(() => expect(shownIds()).toHaveLength(10));
    await waitFor(() => expect(lastTree()).toEqual({ tab: WEBSHOP, focus: null, closed: "false" }));
    expect(focusSelect()).toHaveValue("0");
    // The done focus was never asked for without Closed.
    const lost = server.trees.filter(
      (query) => query.get("focus") === "115" && query.get("closed") === "false",
    );
    expect(lost).toHaveLength(0);
    expect(screen.queryByText(NO_FOCUS.detail)).not.toBeInTheDocument();
  });

  it("goes back to the default focus when the one chosen is gone", async () => {
    let gone = false;
    mockServer((tabKey, focus, closed) =>
      gone && focus === 102 ? json(NO_FOCUS, 404) : seedAnswer(tabKey, focus, closed),
    );
    const user = userEvent.setup();
    renderView();
    await findTree();
    gone = true;

    await user.selectOptions(focusSelect(), "Feature #102: One-page checkout");

    await waitFor(() => expect(lastTree().focus).toBeNull());
    expect(focusSelect()).toHaveValue("0");
    expect(shownIds()).toHaveLength(10);
    expect(screen.queryByText(NO_FOCUS.detail)).not.toBeInTheDocument();
  });

  it("starts Focus anew on another tab, and keeps Closed", async () => {
    mockServer();
    const user = userEvent.setup();
    const { showTab } = renderView();
    await findTree();
    await user.selectOptions(focusSelect(), "Feature #108: Payment options");
    await waitFor(() => expect(shownIds()[0]).toBe(108));
    await user.click(closedBox());
    await waitFor(() =>
      expect(lastTree()).toEqual({ tab: WEBSHOP, focus: "108", closed: "true" }),
    );

    showTab(HELPDESK);

    await waitFor(() =>
      expect(lastTree()).toEqual({ tab: HELPDESK, focus: null, closed: "true" }),
    );
    await waitFor(() => expect(shownIds()).toEqual([101, 102, 104, 105, 108]));
    expect(focusSelect()).toHaveValue("0");
    expect(closedBox()).toBeChecked();

    showTab(WEBSHOP);

    await waitFor(() =>
      expect(lastTree()).toEqual({ tab: WEBSHOP, focus: null, closed: "true" }),
    );
    await waitFor(() => expect(shownIds()).toEqual(WEBSHOP_CLOSED.map((each) => each.id)));
    expect(focusSelect()).toHaveValue("0");
  });
});

describe("＋ Task", () => {
  it("adds a row under each working item that takes tasks, one level deeper", async () => {
    mockServer();
    const user = userEvent.setup();
    const { onAdd, onOpen } = renderView(WEBSHOP, { adds: true });
    await findTree();

    // The stories without tasks to fold: where their fold would be.
    const adds = screen.getAllByRole("button", { name: /^Add Task under #/ });
    expect(adds.map((each) => each.getAttribute("aria-label"))).toEqual([
      "Add Task under #106",
      "Add Task under #107",
      "Add Task under #109",
      "Add Task under #113",
    ]);
    const add = screen.getByRole("button", { name: "Add Task under #106" });
    expect(add).toHaveTextContent(/^Task$/);
    expect(add.closest("div")!.style.paddingLeft).toBe("90px");
    expect(rowOf(106).closest("li")!.contains(add)).toBe(true);
    // None on the upper levels; none among the rows (it is no item).
    expect(shownIds()).toHaveLength(10);

    await user.click(add);

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "Task",
      parent: 106,
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("sits after the unfolded tasks of an item that has some", async () => {
    mockServer();
    const user = userEvent.setup();
    const { onAdd } = renderView(WEBSHOP, { adds: true });
    await findTree();
    expect(screen.queryByRole("button", { name: "Add Task under #103" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "2 tasks under #103" }));

    const add = screen.getByRole("button", { name: "Add Task under #103" });
    expect(add.closest("div")!.style.paddingLeft).toBe("116px");
    // After its last task, before the next story.
    const order = rowOf(105).compareDocumentPosition(add);
    expect(order & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(add.compareDocumentPosition(rowOf(106)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(add);

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "Task",
      parent: 103,
    });
  });

  it("is not on a Jira-like tree, without the page's add, or while the tracker is down", async () => {
    mockServer();
    const first = renderView(HELPDESK, { adds: true });
    await findTree();
    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
    first.unmount();

    const second = renderView(WEBSHOP);
    await findTree();
    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
    second.unmount();

    renderView(WEBSHOP, { adds: true, tabs: down(WEBSHOP) });
    await findTree();
    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
  });
});

describe("Add under #<id>", () => {
  it("tells the page the add under the focused item: its level below, it the parent", async () => {
    mockServer();
    const user = userEvent.setup();
    const { onAddUnder } = renderView(WEBSHOP, { adds: true });
    await findTree();
    expect(onAddUnder).toHaveBeenLastCalledWith(null);
    expect(server.items).toHaveLength(0);

    await user.selectOptions(focusSelect(), "Feature #102: One-page checkout");

    await waitFor(() =>
      expect(onAddUnder).toHaveBeenLastCalledWith({
        customerId: 6,
        project: "Webshop",
        type: "User Story",
        parent: 102,
      }),
    );
    // The level below, from the Feature board's cards.
    expect([...server.items[0].entries()]).toEqual([
      ["tab", WEBSHOP],
      ["type", "Feature"],
    ]);

    await user.selectOptions(focusSelect(), "Epic #101: Checkout redesign");
    await waitFor(() =>
      expect(onAddUnder).toHaveBeenLastCalledWith({
        customerId: 6,
        project: "Webshop",
        type: "Feature",
        parent: 101,
      }),
    );

    await user.selectOptions(focusSelect(), "Whole tree");
    await waitFor(() => expect(onAddUnder).toHaveBeenLastCalledWith(null));
  });

  it("tells it for the tree's default focus too, and none once the view is gone", async () => {
    mockServer((_tab, focus) => json(treeOf(WEBSHOP_OPEN, focus ?? 101, 101)));
    const { onAddUnder, unmount } = renderView(WEBSHOP, { adds: true });
    await findTree();

    await waitFor(() =>
      expect(onAddUnder).toHaveBeenLastCalledWith({
        customerId: 6,
        project: "Webshop",
        type: "Feature",
        parent: 101,
      }),
    );

    unmount();

    expect(onAddUnder).toHaveBeenLastCalledWith(null);
  });

  it("tells none while the tracker is down, and asks for nothing", async () => {
    mockServer((_tab, focus) => json(treeOf(WEBSHOP_OPEN, focus ?? 101, 101)));
    const { onAddUnder } = renderView(WEBSHOP, { adds: true, tabs: down(WEBSHOP) });
    await findTree();
    await waitFor(() => expect(focusSelect()).toHaveValue("101"));

    expect(onAddUnder).not.toHaveBeenCalledWith(expect.objectContaining({ parent: 101 }));
    expect(server.items).toHaveLength(0);
  });
});

describe("the states", () => {
  it("says there is nothing to show for a tab without work items", async () => {
    mockServer();
    renderView(EMPTY_TAB);

    expect(
      await screen.findByText("No work items to show for Demo Webshop · Data Platform."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Work items" })).not.toBeInTheDocument();
    expect(screen.queryByRole("list", { name: "Board column" })).not.toBeInTheDocument();
    expect(focusSelect()).toHaveValue("0");
  });

  it("shows nothing and asks for nothing while there is no tab", () => {
    mockServer();
    renderView(null);

    const region = screen.getByRole("region", { name: "Hierarchy" });
    expect(region).toBeEmptyDOMElement();
    expect(server.trees).toHaveLength(0);
  });

  it("shows nothing while the trackers are not ready (the toolbar says why)", async () => {
    mockServer(() =>
      json({ state: "connecting", rows: [], focus_options: [], default_focus: null, columns: [] }),
    );
    renderView();

    await waitFor(() => expect(server.trees).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    expect(screen.getByRole("region", { name: "Hierarchy" })).toBeEmptyDOMElement();
  });

  it("shows a load's error", async () => {
    mockServer(() => json({ detail: "No such tab" }, 404));
    renderView();

    expect(await screen.findByText("No such tab")).toBeInTheDocument();
  });
});

describe("the keyboard", () => {
  it("reaches each toggle and fold, named, with Tab; Enter and Space work them", async () => {
    mockServer();
    const user = userEvent.setup();
    renderView();
    await findTree();
    const fold = screen.getByRole("button", { name: "2 tasks under #103" });
    const order = [
      focusSelect(),
      closedBox(),
      screen.getByRole("button", { name: "Close #101" }),
      screen.getByRole("button", { name: "Checkout redesign" }),
      screen.getByRole("button", { name: "Close #102" }),
      screen.getByRole("button", { name: "One-page checkout" }),
      screen.getByRole("button", { name: "Show the order summary beside the payment form" }),
      fold,
    ];

    for (const next of order) {
      await user.tab();
      expect(next).toHaveFocus();
    }

    await user.keyboard("{Enter}");
    expect(fold).toHaveAttribute("aria-expanded", "true");
    expect(queryRow(104)).not.toBeNull();

    const toggle = screen.getByRole("button", { name: "Close #101" });
    toggle.focus();
    await user.keyboard(" ");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).toHaveAccessibleName("Open #101");
    expect(toggle).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
  });
});

describe("at a phone's width", () => {
  it("indents less and leaves out the type and the assignee", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    mockServer();
    renderView();
    await findTree();

    expect(rowOf(101).style.paddingLeft).toBe("8px");
    expect(rowOf(103).style.paddingLeft).toBe("36px");
    expect(within(rowOf(101)).queryByText("Epic")).toBeNull();
    expect(within(rowOf(101)).queryByText("Alex Demo")).toBeNull();
    expect(within(rowOf(101)).getByRole("button", { name: "Checkout redesign" })).toBeVisible();
    expect(chipOf(101)).toHaveTextContent("Active");
  });
});
