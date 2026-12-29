import { QueryClientProvider, useQuery, type QueryClient } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import boardData from "../../../src/board_data.py?raw";
import { createQueryClient } from "../api/client";
import { setNotifier, type Notification } from "../shell/notify";
import { itemsKey } from "./boardKeys";
import type { BoardCard } from "./Card";
import type { BoardItems } from "./Columns";
import { START_FILTERS, type BoardFilters } from "./types";
import {
  moveBody,
  moveTargets,
  movedText,
  notConnectedText,
  refusedText,
  takesCards,
  UNASSIGNED_COLUMN,
  useMove,
  type MoveTarget,
} from "./useMove";

const SHOP = 6;
const HELP = 7;
const WEBSHOP = "Demo Webshop · Webshop";
const TRACKER = "Demo board";
const REFUSAL = `${TRACKER} says “The field Acceptance Criteria must have a value.”`;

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

const NEW_106 = card(106, "Save the delivery address", { state: "New", column: "New" });
const DONE_HALF_109 = card(109, "Pay by invoice", { done_half: true });

/** Webshop's stories, as the seed's Demo gives them (tests/test_api_board.py). */
const STORIES: BoardItems = {
  state: "ready",
  columns: [
    { name: "New", split: false, cards: [NEW_106] },
    {
      name: "Active",
      split: true,
      cards: [
        card(103, "Show the order summary beside the payment form"),
        DONE_HALF_109,
        card(113, "Suggest products while typing", { done_half: true }),
      ],
    },
    {
      name: "Resolved",
      split: false,
      cards: [card(107, "Check postal codes while typing", { state: "Resolved" })],
    },
  ],
  done: {
    column: "Closed",
    count: 2,
    recent: [card(110, "Remember the last payment method"), card(117, "Load product images")],
  },
};

/** A story in no board column: on the board, in the Unassigned column, after the others. */
const UNASSIGNED_120 = card(120, "Write the returns policy", { state: "New", column: null });
const WITH_UNASSIGNED: BoardItems = {
  ...STORIES,
  columns: [
    ...STORIES.columns,
    { name: UNASSIGNED_COLUMN, split: false, cards: [UNASSIGNED_120] },
  ],
};

const EPIC = { type: "Epic", child_level: { name: "Features", type: "Feature" } };
const HELP_101 = card(101, "HELP-118 Customer portal", {
  ...EPIC,
  customer_id: HELP,
  customer: "Demo Helpdesk",
  project: null,
  board: "Demo Helpdesk",
  state: "In Progress",
  column: "In Progress",
});

/** The combined board's Epics. */
const EPICS: BoardItems = {
  state: "ready",
  columns: [
    { name: "To do", split: false, cards: [] },
    { name: "In progress", split: false, cards: [card(101, "Checkout redesign", EPIC), HELP_101] },
  ],
  done: { column: "Done", count: 0, recent: [] },
};

const WEBSHOP_STORIES: BoardFilters = { ...START_FILTERS, tab: WEBSHOP, type: "User Story" };
const COMBINED_EPICS: BoardFilters = {
  ...START_FILTERS,
  tab: WEBSHOP,
  type: "User Story",
  combined: true,
  level: "Epics",
};

const ACTIVE: MoveTarget = { column: "Active", done: false };
const RESOLVED: MoveTarget = { column: "Resolved", done: false };
const CLOSED: MoveTarget = { column: "Closed", done: true };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A move's POST: its path and body. */
interface Posted {
  path: string;
  body: unknown;
}

let posted: Posted[] = [];
/** How many times the board's items were asked for again after a move. */
let reloads = 0;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** The move's answers, in order: each a response, or one that waits. */
function mockServer(...answers: (() => Response | Promise<Response>)[]) {
  posted = [];
  reloads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      // Loading the board again is counted, and never answered: the cache
      // keeps what the move made of it.
      if (url.pathname === "/api/board/items") {
        reloads += 1;
        return new Promise<Response>(() => {});
      }
      if (url.pathname.endsWith("/move") && init?.method === "POST") {
        posted.push({ path: url.pathname, body: JSON.parse(String(init.body)) });
        const answer = answers.shift();
        return answer ? answer() : json({ detail: "No answer" }, 500);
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

/**
 * useMove on the board `filters` names, shown (an observer of its items, as
 * Columns.tsx's, so loading it again asks the server) with `items`.
 */
function renderMove(filters: BoardFilters, items: BoardItems) {
  const client: QueryClient = createQueryClient();
  client.setQueryData(itemsKey(filters), items);
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  const { result } = renderHook(
    () => {
      useQuery({
        queryKey: itemsKey(filters),
        queryFn: async () => (await fetch("/api/board/items")).json() as Promise<BoardItems>,
        staleTime: Infinity,
      });
      return useMove(filters);
    },
    { wrapper },
  );
  const shown = () => client.getQueryData<BoardItems>(itemsKey(filters))!;
  return { move: result.current, shown, client };
}

/** Each column's cards' ids, by column. */
function ids(items: BoardItems): Record<string, number[]> {
  return Object.fromEntries(
    items.columns.map((column) => [column.name, column.cards.map((each) => each.id)]),
  );
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
});

describe("Move to…'s targets", () => {
  it("are the board's other columns, in order, then its Done column", () => {
    expect(moveTargets(STORIES, "Active")).toEqual([
      { column: "New", done: false },
      { column: "Resolved", done: false },
      CLOSED,
    ]);
    expect(moveTargets(STORIES, "New").map((to) => to.column)).toEqual([
      "Active",
      "Resolved",
      "Closed",
    ]);
  });

  it("list the Done column once when Incl. done shows it, and never for a card in it", () => {
    const withClosed: BoardItems = {
      ...STORIES,
      columns: [...STORIES.columns, { name: "Closed", split: false, cards: STORIES.done.recent }],
    };

    expect(moveTargets(withClosed, "New")).toEqual([ACTIVE, RESOLVED, CLOSED]);
    expect(moveTargets(withClosed, "Closed").map((to) => to.column)).toEqual([
      "New",
      "Active",
      "Resolved",
    ]);
  });

  it("have no Done column on a board without one", () => {
    const none = { ...STORIES, done: { column: null, count: 0, recent: [] } };

    expect(moveTargets(none, "New").map((to) => to.column)).toEqual(["Active", "Resolved"]);
  });

  it("never offer the Unassigned column, whose cards they take out of it", () => {
    expect(moveTargets(WITH_UNASSIGNED, "Active")).toEqual([
      { column: "New", done: false },
      RESOLVED,
      CLOSED,
    ]);
    expect(moveTargets(WITH_UNASSIGNED, UNASSIGNED_COLUMN)).toEqual([
      { column: "New", done: false },
      ACTIVE,
      RESOLVED,
      CLOSED,
    ]);
    expect(takesCards(UNASSIGNED_COLUMN)).toBe(false);
    expect(takesCards("New")).toBe(true);
  });

  it("know the Unassigned column by board_data's name for it", () => {
    expect(UNASSIGNED_COLUMN).toBe("— Unassigned —");
    expect(boardData).toContain(`\nUNASSIGNED_COLUMN = "${UNASSIGNED_COLUMN}"\n`);
  });

  it("on the combined board: its other column and Done", () => {
    expect(moveTargets(EPICS, "In progress")).toEqual([
      { column: "To do", done: false },
      { column: "Done", done: true },
    ]);
  });
});

describe("what a move sends", () => {
  it("is the column on a tab, the Done zone's its Done column", () => {
    expect(moveBody(RESOLVED, false)).toEqual({ column: "Resolved" });
    expect(moveBody(CLOSED, false)).toEqual({ column: "Closed" });
  });

  it("is the column's category on the combined board", () => {
    expect(moveBody({ column: "To do", done: false }, true)).toEqual({ category: "Proposed" });
    expect(moveBody({ column: "In progress", done: false }, true)).toEqual({
      category: "InProgress",
    });
    expect(moveBody({ column: "Done", done: true }, true)).toEqual({ category: "Completed" });
    expect(moveBody({ column: "Elsewhere", done: false }, true)).toBeNull();
  });

  it("says what happened in the toasts' words", () => {
    expect(movedText(106, "New", "Active")).toBe("#106: New → Active");
    expect(refusedText(107, REFUSAL, "Resolved")).toBe(
      `Couldn’t move #107. ${REFUSAL} It stays in Resolved.`,
    );
    expect(refusedText(107, "The tracker refused the move", "Resolved")).toBe(
      "Couldn’t move #107. The tracker refused the move. It stays in Resolved.",
    );
    expect(notConnectedText(106, "Not connected to Demo board")).toBe(
      "Not connected to Demo board: #106 was not moved.",
    );
  });
});

describe("a move", () => {
  it("shows at once, and stays as the answer has it, with a toast", async () => {
    const later = waiting();
    mockServer(later.response);
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));

    await waitFor(() =>
      expect(ids(shown())).toEqual({ New: [], Active: [103, 109, 113, 106], Resolved: [107] }),
    );
    expect(posted).toEqual([{ path: "/api/work-items/6/106/move", body: { column: "Active" } }]);
    expect(notifications).toEqual([]);

    const answer = { ...NEW_106, state: "Active", column: "Active" };
    later.answer(json(answer));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "#106: New → Active", intent: "success", sticky: false },
      ]),
    );
    expect(shown().columns[1].cards[3]).toEqual(answer);
    // Afterwards the board loads again.
    await waitFor(() => expect(reloads).toBe(1));
  });

  it("whose copy did not take it whole: the note in an orange toast, not the moved one", async () => {
    const note = "#106: New → Active (WorkTimer's copy follows at the next sync)";
    // The copy's card: still in New, as the tracker moved it but the copy was not written.
    mockServer(() => json({ ...NEW_106, note }));
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));

    await waitFor(() =>
      expect(notifications).toEqual([{ text: note, intent: "warning", sticky: false }]),
    );
    // The card as the answer has it, without the note; the board then loads again.
    expect(shown().columns[1].cards[3]).toEqual(NEW_106);
    expect(shown().columns[1].cards[3]).not.toHaveProperty("note");
    await waitFor(() => expect(reloads).toBe(1));
  });

  it("whose answer's note is null: the moved toast", async () => {
    mockServer(() => json({ ...NEW_106, state: "Active", column: "Active", note: null }));
    const { move } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "#106: New → Active", intent: "success", sticky: false },
      ]),
    );
  });

  it("takes a card out of its Done half at once", async () => {
    mockServer(() => json({ ...DONE_HALF_109, done_half: false, column: "Resolved" }));
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(DONE_HALF_109, "Active", RESOLVED));

    await waitFor(() => expect(ids(shown()).Resolved).toEqual([107, 109]));
    expect(shown().columns[2].cards[1].done_half).toBe(false);
  });

  it("refused: goes back where it was, with the tracker's message in an orange toast", async () => {
    const later = waiting();
    mockServer(later.response);
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(DONE_HALF_109, "Active", RESOLVED));
    await waitFor(() => expect(ids(shown()).Resolved).toEqual([107, 109]));

    later.answer(json({ detail: REFUSAL }, 409));

    await waitFor(() =>
      expect(notifications).toEqual([
        {
          text: `Couldn’t move #109. ${REFUSAL} It stays in Active.`,
          intent: "warning",
          sticky: false,
        },
      ]),
    );
    // Back in its place, still in the Done half.
    expect(ids(shown())).toEqual({ New: [106], Active: [103, 109, 113], Resolved: [107] });
    expect(shown().columns[1].cards[1]).toEqual(DONE_HALF_109);
    await waitFor(() => expect(reloads).toBe(1));
  });

  it("without a connection: goes back, saying the tracker is not connected", async () => {
    mockServer(() => json({ detail: `Not connected to ${TRACKER}` }, 409));
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));

    await waitFor(() =>
      expect(notifications).toEqual([
        {
          text: "Not connected to Demo board: #106 was not moved.",
          intent: "warning",
          sticky: false,
        },
      ]),
    );
    expect(ids(shown())).toEqual(ids(STORIES));
    await waitFor(() => expect(reloads).toBe(1));
  });

  it("that fails otherwise goes back too, its toast an error", async () => {
    mockServer(() => json({ detail: "boom" }, 500));
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "Couldn’t move #106. boom. It stays in New.", intent: "error", sticky: false },
      ]),
    );
    expect(ids(shown())).toEqual(ids(STORIES));
  });

  it("to the Done zone: out of the columns, counted and first among the recent ones", async () => {
    const later = waiting();
    mockServer(later.response);
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", CLOSED));

    await waitFor(() => expect(shown().done.count).toBe(3));
    expect(ids(shown())).toEqual({ New: [], Active: [103, 109, 113], Resolved: [107] });
    expect(shown().done.recent.map((each) => each.id)).toEqual([106, 110, 117]);
    expect(posted[0].body).toEqual({ column: "Closed" });

    // Refused, it leaves the Done zone again.
    later.answer(json({ detail: REFUSAL }, 409));
    await waitFor(() => expect(shown().done.count).toBe(2));
    expect(shown().done.recent.map((each) => each.id)).toEqual([110, 117]);
    expect(ids(shown()).New).toEqual([106]);
  });

  it("on the combined board sends the category of the column it goes to", async () => {
    mockServer(
      () => json({ ...HELP_101, state: "Done" }),
      () => json({ ...HELP_101, state: "To Do" }),
    );
    const { move, shown } = renderMove(COMBINED_EPICS, EPICS);

    act(() => move(HELP_101, "In progress", { column: "Done", done: true }));
    await waitFor(() => expect(shown().done.count).toBe(1));
    act(() => move(HELP_101, "In progress", { column: "To do", done: false }));

    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted).toEqual([
      { path: "/api/work-items/7/101/move", body: { category: "Completed" } },
      { path: "/api/work-items/7/101/move", body: { category: "Proposed" } },
    ]);
  });

  it("to its own column sends nothing", async () => {
    mockServer();
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", { column: "New", done: false }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(posted).toEqual([]);
    expect(shown()).toBe(STORIES);
  });

  it("to the Unassigned column sends nothing", async () => {
    mockServer();
    const { move, shown } = renderMove(WEBSHOP_STORIES, WITH_UNASSIGNED);

    act(() => move(NEW_106, "New", { column: UNASSIGNED_COLUMN, done: false }));

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(posted).toEqual([]);
    expect(notifications).toEqual([]);
    expect(shown()).toBe(WITH_UNASSIGNED);
  });

  it("out of the Unassigned column is sent, and shows at once", async () => {
    mockServer(() => json({ ...UNASSIGNED_120, column: "Active" }));
    const { move, shown } = renderMove(WEBSHOP_STORIES, WITH_UNASSIGNED);

    act(() => move(UNASSIGNED_120, UNASSIGNED_COLUMN, ACTIVE));

    await waitFor(() => expect(ids(shown()).Active).toEqual([103, 109, 113, 120]));
    expect(ids(shown())[UNASSIGNED_COLUMN]).toEqual([]);
    expect(posted).toEqual([{ path: "/api/work-items/6/120/move", body: { column: "Active" } }]);
    await waitFor(() =>
      expect(notifications).toEqual([
        { text: `#120: ${UNASSIGNED_COLUMN} → Active`, intent: "success", sticky: false },
      ]),
    );
  });

  it("loads the board again only once the last move on its way has its answer", async () => {
    const [first, second] = [waiting(), waiting()];
    mockServer(first.response, second.response);
    const { move, shown } = renderMove(WEBSHOP_STORIES, STORIES);

    act(() => move(NEW_106, "New", ACTIVE));
    await waitFor(() => expect(posted).toHaveLength(1));
    act(() => move(card(107, "Check postal codes while typing"), "Resolved", ACTIVE));
    await waitFor(() => expect(posted).toHaveLength(2));

    first.answer(json({ ...NEW_106, column: "Active" }));
    await waitFor(() => expect(notifications).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reloads).toBe(0);
    // Both still shown where they went.
    expect(ids(shown()).Active).toEqual([103, 109, 113, 106, 107]);

    second.answer(json({ detail: REFUSAL }, 409));
    await waitFor(() => expect(reloads).toBe(1));
  });
});
