/**
 * Moving a card (spec next-ui-build-7 D11; decision 56's Q7 a, Q9, Q17): POST
 * /api/work-items/{customer_id}/{item_id}/move, which reaches the tracker
 * first and writes WorkTimer's copy only once it accepted (spec D5). A drag
 * and drop, a long-press, the keyboard and the ⋮ menu's Move to… all move
 * through useMove (Columns.tsx).
 *
 * - **What is sent:** on a tab, the column ({column}: its board column, or its
 *   state on the task level; a drop on the Done zone, the board's Done
 *   column); on the combined board, the column's category ({category}): To do
 *   Proposed, In progress InProgress, and the Done zone or its column
 *   Completed.
 * - **At once:** the card moves in the board's cache (boardKeys' itemsKey of
 *   the board it was moved on) before the answer comes: out of its column, out
 *   of a split column's Done half, to the end of the column it goes to when the
 *   board shows it. To the Done column, the Done zone counts it and lists it
 *   first among the recently completed.
 * - **Accepted:** it stays, as the answer has it now, with a toast "#<id>:
 *   <from> → <to>". When the tracker moved it but WorkTimer's copy did not
 *   take the whole move (not written, or the state without its board column),
 *   the answer, the copy's card, still shows some of where it was, and its
 *   `note`, the move's message ("#<id>: <from> → <to> (… follows at the next
 *   sync)"), is an orange toast in place of that one.
 * - **Refused** (409): it goes back where it was, with an orange toast
 *   "Couldn’t move #<id>. <the tracker's message> It stays in <column>.", or
 *   without a connection ("Not connected to <tracker>") "Not connected to
 *   <tracker>: #<id> was not moved.". Any other failure goes back too, its
 *   toast an error; a signed-out tab's banner says so instead.
 * - **Afterwards,** accepted or not, the board's data loads again
 *   (invalidateBoard) once the last move on its way has its answer, so an
 *   answer loaded meanwhile never takes back a later move shown at once.
 *
 * A move to the card's own column sends nothing, and nothing moves to the
 * Unassigned column (UNASSIGNED_COLUMN), the board's column of the cards that
 * sit in none: it is no column of the tracker's, so Move to… never offers it,
 * it takes no drop (Columns.tsx) and a move there is never sent (the server
 * refuses one too, work_items.move). Its cards still move out of it.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import { invalidateBoard, itemsKey } from "./boardKeys";
import type { BoardFilters } from "./types";

type BoardCard = components["schemas"]["BoardCard"];
type MovedCard = components["schemas"]["MovedCard"];
type BoardItems = components["schemas"]["BoardItems"];
export type MoveBody = components["schemas"]["MoveWorkItem"];
export type Category = NonNullable<MoveBody["category"]>;

/** Where a card can go: one of the board's columns, or its Done column. */
export interface MoveTarget {
  /** The column's name as the board shows it; for the Done zone, the board's Done column ("Closed"). */
  column: string;
  /** The board's Done column: the Done zone, or its column (Incl. done with a search). */
  done: boolean;
}

/**
 * The column of the cards that sit in no column: board_data.UNASSIGNED_COLUMN
 * (src/board_data.py), which this copy matches (useMove.test.ts compares
 * them). GET /api/board/items names it as a column, with nothing else to tell
 * it from the others.
 */
export const UNASSIGNED_COLUMN = "— Unassigned —";

/** Whether a card can be moved to the column `name`: any but the Unassigned column. */
export function takesCards(name: string): boolean {
  return name !== UNASSIGNED_COLUMN;
}

/** The moves' mutation key: the board loads again once none is on its way. */
export const MOVE_KEY = ["board-move"] as const;

/** The combined board's columns, by their state category (process.py's COMBINED_COLUMNS). */
export const COMBINED_CATEGORIES: Readonly<Record<string, Category>> = {
  "To do": "Proposed",
  "In progress": "InProgress",
};

/** The combined board's Done column (the zone's, and its column with Incl. done). */
export const DONE_CATEGORY: Category = "Completed";

/** How many the Done zone lists as recently completed (board_data's DONE_COLUMN_LIMIT). */
const RECENT_LIMIT = 10;

/** How the move's 409 starts when the customer's tracker is not connected. */
const NOT_CONNECTED = "Not connected to ";

/** The toast after an accepted move: "#106: New → Active". */
export function movedText(id: number, from: string, to: string): string {
  return `#${id}: ${from} → ${to}`;
}

/** The toast after a refusal: "Couldn’t move #107. <the message> It stays in Resolved." */
export function refusedText(id: number, message: string, from: string): string {
  return `Couldn’t move #${id}. ${sentence(message)} It stays in ${from}.`;
}

/** The toast without a connection: "Not connected to Demo tracker: #106 was not moved." */
export function notConnectedText(id: number, message: string): string {
  return `${message.trim().replace(/[.\s]+$/, "")}: #${id} was not moved.`;
}

/** `text` ending as a sentence does (a full stop added unless it has one, or a closing quote). */
function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…”"')]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * The ⋮ menu's Move to… for a card in the column `from`: the board's other
 * columns, in order, then its Done column when the board has one and does not
 * show it as a column already. Never the Unassigned column.
 */
export function moveTargets(items: BoardItems, from: string): MoveTarget[] {
  const doneColumn = items.done.column;
  const targets = items.columns
    .filter((column) => column.name !== from && takesCards(column.name))
    .map((column) => ({ column: column.name, done: column.name === doneColumn }));
  const shown = items.columns.some((column) => column.name === doneColumn);
  if (doneColumn !== null && doneColumn !== from && !shown) {
    targets.push({ column: doneColumn, done: true });
  }
  return targets;
}

/** What POST …/move takes for `to`: its column, or on the combined board its category. */
export function moveBody(to: MoveTarget, combined: boolean): MoveBody | null {
  if (!combined) return { column: to.column };
  const category = to.done ? DONE_CATEGORY : COMBINED_CATEGORIES[to.column];
  return category === undefined ? null : { category };
}

/** The same work item: its customer's and its id (ids repeat across customers). */
function sameItem(a: BoardCard, b: BoardCard): boolean {
  return a.customer_id === b.customer_id && a.id === b.id;
}

/** Where a card sits on a board: its column, and whether that is the Done column. */
export interface Place {
  column: string;
  done: boolean;
}

/**
 * `items` with `card` taken from `from` to `to`: out of every column and into
 * `to`'s, at `index` (else last), when the board shows that column; and into
 * the Done zone's count and recently completed (first) when it becomes done,
 * or out of them when it no longer is.
 */
export function withCardAt(
  items: BoardItems,
  card: BoardCard,
  from: Place,
  to: Place,
  index?: number,
): BoardItems {
  const columns = items.columns.map((column) => {
    const cards = column.cards.filter((each) => !sameItem(each, card));
    if (column.name !== to.column) {
      return cards.length === column.cards.length ? column : { ...column, cards };
    }
    const at = index === undefined || index < 0 ? cards.length : Math.min(index, cards.length);
    return { ...column, cards: [...cards.slice(0, at), card, ...cards.slice(at)] };
  });
  let done = items.done;
  const others = done.recent.filter((each) => !sameItem(each, card));
  if (to.done && !from.done) {
    done = { ...done, count: done.count + 1, recent: [card, ...others].slice(0, RECENT_LIMIT) };
  } else if (from.done && !to.done) {
    done = { ...done, count: Math.max(0, done.count - 1), recent: others };
  }
  return { ...items, columns, done };
}

/** `items` with `card` as the move's answer has it now, wherever the board shows it. */
function withCardAnswered(items: BoardItems, card: BoardCard): BoardItems {
  const swap = (cards: BoardCard[]) => cards.map((each) => (sameItem(each, card) ? card : each));
  return {
    ...items,
    columns: items.columns.map((column) => ({ ...column, cards: swap(column.cards) })),
    done: { ...items.done, recent: swap(items.done.recent) },
  };
}

/** One move: the card, the column it sits in, where it goes, and on which board. */
interface Move {
  card: BoardCard;
  from: string;
  to: MoveTarget;
  body: MoveBody;
  key: ReturnType<typeof itemsKey>;
}

/** Where the card sat before it was moved at once, to put it back. */
interface Before {
  from: Place;
  index: number;
}

/** Moves `card` from its column `from` to `to`. */
export type MoveCard = (card: BoardCard, from: string, to: MoveTarget) => void;

/** Moving the cards of the board `filters` names. */
export function useMove(filters: BoardFilters): MoveCard {
  const queryClient = useQueryClient();
  const { mutate } = useMutation({
    mutationKey: MOVE_KEY,
    mutationFn: ({ card, body }: Move) =>
      api.post("/api/work-items/{customer_id}/{item_id}/move", {
        path: { customer_id: card.customer_id, item_id: card.id },
        body,
      }),
    onMutate: async ({ card, from, to, key }): Promise<Before> => {
      // A load on its way would land after this and take the move back.
      await queryClient.cancelQueries({ queryKey: key });
      const items = queryClient.getQueryData<BoardItems>(key);
      const before = { column: from, done: items !== undefined && from === items.done.column };
      const column = items?.columns.find((each) => each.name === from);
      const index = column?.cards.findIndex((each) => sameItem(each, card)) ?? -1;
      if (items !== undefined) {
        const moved = { ...card, done_half: false };
        queryClient.setQueryData<BoardItems>(key, withCardAt(items, moved, before, to));
      }
      return { from: before, index };
    },
    onSuccess: ({ note, ...answer }: MovedCard, { card, from, to, key }) => {
      queryClient.setQueryData<BoardItems>(
        key,
        (items) => items && withCardAnswered(items, answer),
      );
      // Moved, but the copy follows at the next sync: the note says so.
      if (note) notify(note, "warning");
      else notify(movedText(card.id, from, to.column), "success");
    },
    onError: (error, { card, from, to, key }, before) => {
      if (before !== undefined) {
        queryClient.setQueryData<BoardItems>(
          key,
          (items) => items && withCardAt(items, card, to, before.from, before.index),
        );
      }
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      const message = errorMessage(error);
      if (!(error instanceof ApiError) || error.status !== 409) {
        notify(refusedText(card.id, message, from), "error");
      } else if (message.startsWith(NOT_CONNECTED)) {
        notify(notConnectedText(card.id, message), "warning");
      } else {
        notify(refusedText(card.id, message, from), "warning");
      }
    },
    onSettled: () => {
      // This move is still counted: the board loads again after the last one.
      if (queryClient.isMutating({ mutationKey: MOVE_KEY }) === 1)
        void invalidateBoard(queryClient);
    },
  });

  return (card, from, to) => {
    if (to.column === from || !takesCards(to.column)) return;
    const body = moveBody(to, filters.combined);
    if (body === null) return;
    mutate({ card, from, to, body, key: itemsKey(filters) });
  };
}
