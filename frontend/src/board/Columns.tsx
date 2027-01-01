/**
 * The Board view (spec next-ui-build-7 D10; decision 56's Q17; the mockup,
 * Main.dc.html 154–228): the columns and their cards, the Done zone, and at a
 * phone's width one column at a time. Its region keeps its name, "Board".
 *
 * - **What it shows:** GET /api/board/items for the filters (a tab's type, or
 *   the combined board's level; the search and Incl. done, which the server
 *   runs), under boardKeys' itemsKey, so a sync, a move or an Update loads it
 *   again (invalidateBoard). Nothing while there is no tab to show
 *   (filters.tab null) or the trackers are not ready: BoardToolbar's
 *   BoardNotice says why. While it loads, skeleton cards; a changed search
 *   keeps the board shown until its answer comes.
 * - **A column** is a section named by its column: its name, the count,
 *   "Doing · Done" on a split column, its cards (Card.tsx), and "No items"
 *   when it has none ("Nothing here matches the search" with one). Columns
 *   are 272–420 px wide, and scroll sideways when they don't fit.
 * - **The Done zone** (DoneZone.tsx) stands at their right, outside the
 *   scroll.
 * - **At a phone's width** (usePhoneLayout): one column at a time, chosen by
 *   the column chips above it (a group named "Columns", each chip with its
 *   count), the Done zone the last chip (left out when Incl. done shows its
 *   column already). The first column is shown at first; the chip chosen is
 *   not remembered, and one that is gone falls back to the first.
 *
 * Each card's customer colour and tracker ("Open in …") come from GET
 * /api/board's tabs, which the page has loaded already.
 *
 * **Adding under a card** (spec next-ui-build-8 D12, ticket 13): the page's
 * `onAdd` goes to each card whose customer's tracker is connected (its ＋ and
 * its ⋮ menu's Add <type>, Card.tsx); a card of a tracker not connected has
 * neither, as the Done zone's rows and the dragged copy never do.
 *
 * **Moving a card** (spec D11; decision 56's Q7 a, Q9, Q17), through useMove,
 * which shows the move at once and sends it (useMove.ts says what follows):
 * - **Drag and drop** (@dnd-kit, as Edit order's rows, time/EditOrder.tsx): a
 *   card drags to another column or to the Done zone, with a mouse or a pen
 *   once it moved 5 px, on touch after a long-press (250 ms, held within 5
 *   px, so a swipe still scrolls), and with the keyboard: Space or Enter on
 *   the card picks it up, ← / → take it from column to column (the Done zone
 *   last) and Space or Enter drops it, Escape puts it back. A copy of the card
 *   follows the pointer, the card itself faded where it sits. The column, the
 *   Done zone or the phone's chip it is over gets the dashed outline (the
 *   accent; the Done zone's green). A drop on its own column, or beside every
 *   column, does nothing.
 * - **At a phone's width** the column chips are the drop targets (the Done
 *   zone's chip too), with "Hold a card to drag it onto another column, or use
 *   its ⋮ menu: Move to…" under them.
 * - **Move to…**, each card's ⋮ menu, on every width: the board's other
 *   columns and its Done column (useMove's moveTargets).
 * - **A tracker not connected:** its cards do not drag (Move to… stays, and
 *   its move is refused), and the Done zone takes no drop.
 * - **The Unassigned column** (useMove's UNASSIGNED_COLUMN), where the cards
 *   that sit in no column show: it takes no drop (nor does its chip at a
 *   phone's width) and Move to… never offers it, as it is no column of the
 *   tracker's. Its cards drag, and move with Move to…, out of it; the
 *   keyboard takes one from there to the drop target beside the column.
 * - A screen reader hears how to drag a card, and where it is: the columns by
 *   their names, the zone as "the Done zone", apart from a Done column that
 *   Incl. done shows beside it. After a keyboard move or Move to… the focus
 *   goes back to the card in its new column (Card.tsx's `refocus`).
 */
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  pointerWithin,
  TouchSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type Active,
  type Announcements,
  type CollisionDetection,
  type KeyboardCoordinateGetter,
  type Over,
  type PointerSensorOptions,
} from "@dnd-kit/core";
import {
  createFocusOutlineStyle,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Skeleton,
  SkeletonItem,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import {
  useCallback,
  useId,
  useMemo,
  useState,
  type FunctionComponent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { usePhoneLayout } from "../shell/nav";
import { slate } from "../theme";
import { itemsKey } from "./boardKeys";
import { Card, type BoardCard, type NewItem, type TrackerKind } from "./Card";
import { DONE_NAME, DoneZone, type DoneZoneProps } from "./DoneZone";
import type { BoardFilters, BoardViewProps, WorkItemRef } from "./types";
import { useBoardTabs, type BoardTab } from "./useBoard";
import { moveTargets, takesCards, useMove, type MoveTarget } from "./useMove";

export type BoardItems = components["schemas"]["BoardItems"];
export type BoardColumn = components["schemas"]["BoardColumn"];

/** The view's region's name. */
export const COLUMNS_NAME = "Board";
export const COLUMN_CHIPS = "Columns";
export const SPLIT_TEXT = "Doing · Done";
export const NO_ITEMS = "No items";
export const NO_MATCHES = "Nothing here matches the search";
export const LOADING_BOARD = "Loading the board";
/** Under the phone's column chips: the ways to move a card there. */
export const DRAG_HINT = "Hold a card to drag it onto another column, or use its ⋮ menu: Move to…";
/** How to drag a card with the keyboard, read out with the card. */
export const DRAG_INSTRUCTIONS =
  "To move the card, press Space or Enter, then the left and right arrows to choose a column, " +
  "and Space or Enter again to drop it. Escape puts it back.";
/** The Done zone as a drop target, apart from a Done column (Incl. done) beside it. */
export const DONE_ZONE_TARGET = "the Done zone";

/** How far a mouse or a pen moves a card before it drags, and a long-press may wander. */
const DRAG_DISTANCE = 5;
/** How long a touch holds a card before it drags. */
const LONG_PRESS_MS = 250;

/** The columns' ground (the mockup's), a step below the page's slate-900. */
const COLUMN_GROUND = "#0b1222";

/** The parts of the items' query key that name the board, not its search. */
const BOARD_PARTS = ["combined", "tab", "type", "level"] as const;

/** Whether two items keys are the same board, whatever their search. */
function sameBoard(a: readonly unknown[], b: readonly unknown[]): boolean {
  const [x, y] = [a[2], b[2]] as (Record<string, unknown> | undefined)[];
  return BOARD_PARTS.every((part) => x?.[part] === y?.[part]);
}

/** Whether the filters name a board to show: a tab's type, or the combined board's level. */
function boardChosen(filters: BoardFilters): boolean {
  if (filters.tab === null) return false;
  return filters.combined ? filters.level !== null : filters.type !== null;
}

/** GET /api/board/items for the filters, the board shown kept while only its search changes. */
function useBoardItems(filters: BoardFilters) {
  const key = itemsKey(filters);
  return useQuery({
    queryKey: key,
    enabled: boardChosen(filters),
    queryFn: ({ signal }) => {
      const { q, done } = filters;
      const search = { q: q || undefined, done: done || undefined };
      const query = filters.combined
        ? { combined: true, level: filters.level, ...search }
        : { tab: filters.tab, type: filters.type, ...search };
      return api.get("/api/board/items", { query, signal });
    },
    placeholderData: (previous, previousQuery) =>
      previousQuery !== undefined && sameBoard(previousQuery.queryKey, key) ? previous : undefined,
  });
}

/** Each customer's colour, tracker kind and connection, from GET /api/board's tabs. */
interface Customers {
  colorOf: (customerId: number) => string | null;
  kindOf: (customerId: number) => TrackerKind | null;
  /** The customer's tracker is connected (an unknown one is, for the move to say otherwise). */
  connectedOf: (customerId: number) => boolean;
  /** The tab with this key. */
  tabOf: (key: string | null) => BoardTab | undefined;
}

function useCustomers(): Customers {
  const tabs = useBoardTabs().data?.tabs;
  return useMemo(() => {
    const byId = new Map((tabs ?? []).map((tab) => [tab.customer_id, tab]));
    return {
      colorOf: (id) => byId.get(id)?.color ?? null,
      kindOf: (id) => byId.get(id)?.kind ?? null,
      connectedOf: (id) => byId.get(id)?.connected ?? true,
      tabOf: (key) => (tabs ?? []).find((tab) => tab.key === key),
    };
  }, [tabs]);
}

// ── Dragging ────────────────────────────────────────────────────────────────

/** What a dragged card carries: the card, the column it sits in, and that column's place. */
interface DragData {
  card: BoardCard;
  from: string;
  /** Its column's place in the keyboard's order (DropData's), also when it takes no drop. */
  order: number;
}

/** What a drop target carries: where a card dropped there goes, and how it is named. */
interface DropData {
  target: MoveTarget;
  /** Its place in the keyboard's order: the columns (or chips) left to right, the Done zone last. */
  order: number;
  /** What a screen reader hears: "the Resolved column", "the Done zone". */
  name: string;
}

function dragData(active: Active | null): DragData | undefined {
  return (active?.data.current ?? undefined) as DragData | undefined;
}

function dropData(over: Over | null): DropData | undefined {
  return (over?.data.current ?? undefined) as DropData | undefined;
}

/** A card's key on the board, and its draggable's id: its customer's and its id. */
function cardKey(card: BoardCard): string {
  return `${card.customer_id}-${card.id}`;
}

/** "the Resolved column": a column as a drop target. */
function columnName(name: string): string {
  return `the ${name} column`;
}

/**
 * The pointer sensor for a mouse or a pen. Touch is left to TouchSensor, whose
 * long-press keeps a swipe a scroll: the pointer events a touch fires first
 * would otherwise start the drag at once.
 */
class MouseAndPenSensor extends PointerSensor {
  static activators = [
    {
      eventName: "onPointerDown" as const,
      handler: (event: ReactPointerEvent, options: PointerSensorOptions) =>
        event.nativeEvent.pointerType !== "touch" &&
        PointerSensor.activators[0].handler(event, options),
    },
  ];
}

/**
 * The drop target under the pointer (or the finger); for the keyboard, the one
 * under the centre of the card it moves.
 */
const collisions: CollisionDetection = (args) => {
  if (args.pointerCoordinates !== null) return pointerWithin(args);
  const { left, top, width, height } = args.collisionRect;
  return pointerWithin({
    ...args,
    pointerCoordinates: { x: left + width / 2, y: top + height / 2 },
  });
};

/** The keys that take a card to the next drop target, and which way. */
const STEPS: Readonly<Record<string, -1 | 1>> = { ArrowLeft: -1, ArrowRight: 1 };

/**
 * The keyboard's moves: ← / → take the card to the previous or next drop
 * target of another column (DropData's order), its centre inside it, as near
 * its own height as that target allows.
 */
const columnKeys: KeyboardCoordinateGetter = (event, { context }) => {
  const step = STEPS[event.code];
  if (step === undefined) return undefined;
  event.preventDefault();
  const { collisionRect, droppableRects, droppableContainers, over } = context;
  if (collisionRect === null) return undefined;
  const targets = droppableContainers
    .getEnabled()
    .flatMap((container) => {
      const drop = container.data.current as DropData | undefined;
      const rect = droppableRects.get(container.id);
      return drop?.target && rect ? [{ id: container.id, drop, rect }] : [];
    })
    .sort((a, b) => a.drop.order - b.drop.order);
  const drag = dragData(context.active);
  const here = over === null ? -1 : targets.findIndex((each) => each.id === over.id);
  const column = here >= 0 ? targets[here].drop.target.column : drag?.from;
  let next = here >= 0 ? here : targets.findIndex((each) => each.drop.target.column === column);
  if (next < 0 && drag !== undefined) {
    // Its own column takes no drop (the Unassigned column): the step starts at its place.
    const after = targets.findIndex((each) => each.drop.order > drag.order);
    next = (after < 0 ? targets.length : after) - (step > 0 ? 1 : 0);
  }
  do next += step;
  while (next >= 0 && next < targets.length && targets[next].drop.target.column === column);
  const goal = targets[next];
  if (goal === undefined) return undefined;
  const { rect } = goal;
  const centre = collisionRect.top + collisionRect.height / 2;
  const y = Math.min(Math.max(centre, rect.top + 1), rect.top + rect.height - 1);
  return {
    x: rect.left + (rect.width - collisionRect.width) / 2,
    y: y - collisionRect.height / 2,
  };
};

/** What a screen reader hears while a card is dragged. */
const announcements: Announcements = {
  onDragStart: ({ active }) => {
    const drag = dragData(active);
    return drag ? `Picked up #${drag.card.id}, in ${columnName(drag.from)}.` : "";
  },
  onDragOver: ({ active, over }) => {
    const id = `#${dragData(active)?.card.id ?? ""}`;
    const drop = dropData(over);
    return drop ? `${id} is over ${drop.name}.` : `${id} is over no column.`;
  },
  onDragEnd: ({ active, over }) => {
    const drag = dragData(active);
    const drop = dropData(over);
    if (!drag) return "";
    return drop && drop.target.column !== drag.from
      ? `#${drag.card.id} was dropped on ${drop.name}.`
      : `#${drag.card.id} was put back.`;
  },
  onDragCancel: ({ active }) => `#${dragData(active)?.card.id ?? ""} was put back.`,
};

const useStyles = makeStyles({
  view: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    minWidth: 0,
  },
  // The columns' row, scrolling sideways, with the Done zone fixed at its right.
  board: {
    display: "flex",
    alignItems: "stretch",
    gap: "12px",
    minWidth: 0,
  },
  scroller: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: 0,
    minWidth: 0,
    display: "flex",
    alignItems: "flex-start",
    gap: "12px",
    overflowX: "auto",
    paddingBottom: "8px",
  },
  doneZone: { flexGrow: 0, flexShrink: 0, flexBasis: "136px", marginBottom: "8px" },
  column: {
    flexGrow: 1,
    flexShrink: 0,
    flexBasis: "272px",
    minWidth: "272px",
    maxWidth: "420px",
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    padding: "8px",
    border: "2px dashed transparent",
    borderRadius: "8px",
    backgroundColor: COLUMN_GROUND,
  },
  // At a phone's width: the one column shown, as wide as the screen.
  phoneColumn: { minWidth: 0, maxWidth: "none", flexBasis: "auto" },
  // A card is over it: the accent's dashed outline.
  over: { border: `2px dashed ${tokens.colorBrandStroke1}` },
  // The card that follows the pointer.
  lifted: {
    cursor: "grabbing",
    borderRadius: "6px",
    boxShadow: "0 12px 28px rgba(0, 0, 0, 0.55)",
  },
  head: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "4px 8px",
    padding: "2px 4px 8px",
    borderBottom: `${tokens.strokeWidthThin} solid ${slate[800]}`,
  },
  name: {
    margin: 0,
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    fontWeight: tokens.fontWeightSemibold,
  },
  count: {
    minWidth: "22px",
    height: "20px",
    padding: "0 7px",
    boxSizing: "border-box",
    borderRadius: "10px",
    backgroundColor: slate[700],
    color: slate[100],
    fontSize: tokens.fontSizeBase200,
    lineHeight: "20px",
    textAlign: "center",
  },
  split: { fontSize: tokens.fontSizeBase100, color: slate[400] },
  empty: {
    margin: 0,
    padding: "16px 6px",
    color: slate[400],
    fontSize: "13px",
    textAlign: "center",
  },

  // The phone's column chips: one line, scrolling sideways.
  chips: {
    display: "flex",
    gap: "6px",
    overflowX: "auto",
    paddingBottom: "2px",
  },
  chip: {
    flexShrink: 0,
    height: "34px",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    padding: "0 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: "17px",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: "13px",
    fontWeight: tokens.fontWeightSemibold,
    whiteSpace: "nowrap",
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  chipChosen: {
    backgroundColor: tokens.colorBrandBackground,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorBrandBackground}`,
    color: tokens.colorNeutralForegroundOnBrand,
    cursor: "default",
    ":hover": {
      backgroundColor: tokens.colorBrandBackground,
      color: tokens.colorNeutralForegroundOnBrand,
    },
  },
  chipCount: {
    minWidth: "20px",
    height: "18px",
    padding: "0 6px",
    boxSizing: "border-box",
    borderRadius: "9px",
    backgroundColor: slate[700],
    color: slate[100],
    fontSize: tokens.fontSizeBase100,
    lineHeight: "18px",
    textAlign: "center",
  },
  chipCountChosen: {
    backgroundColor: tokens.colorNeutralForegroundOnBrand,
    color: tokens.colorBrandBackground,
  },
  // A card is over the chip: its column's outline.
  chipOver: {
    border: `${tokens.strokeWidthThin} dashed ${tokens.colorBrandStroke1}`,
    backgroundColor: tokens.colorSubtleBackgroundHover,
    color: tokens.colorNeutralForeground1,
  },
  dragHint: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  phoneHead: { display: "flex", flexDirection: "column", gap: "6px" },

  // Loading: three columns of skeleton cards.
  skeletonCard: { height: "92px", borderRadius: "6px" },
  skeletonHead: { width: "45%", height: "20px" },
});

export interface ColumnsProps extends BoardViewProps {
  /** Open the add form for an item under a card (its ＋ and its ⋮ menu); none, no card adds. */
  onAdd?: (item: NewItem) => void;
}

/** The view's region: the board `filters` names, its cards calling `onOpen` and `onAdd`. */
export const Columns: FunctionComponent<ColumnsProps> = ({ filters, onOpen, onAdd }) => {
  const styles = useStyles();
  const items = useBoardItems(filters);
  return (
    <section aria-label={COLUMNS_NAME} className={styles.view}>
      {boardChosen(filters) && (
        <Content items={items} filters={filters} onOpen={onOpen} onAdd={onAdd} />
      )}
    </section>
  );
};

interface ContentProps {
  items: ReturnType<typeof useBoardItems>;
  filters: BoardFilters;
  onOpen: (item: WorkItemRef) => void;
  onAdd?: (item: NewItem) => void;
}

/** The board, or its skeleton while it loads, or why it could not load. */
function Content({ items, filters, onOpen, onAdd }: ContentProps) {
  const { data, error } = items;
  if (data === undefined) {
    if (error instanceof SignedOutError) return null; // its banner says so
    if (error) {
      return (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(error)}</MessageBarBody>
        </MessageBar>
      );
    }
    return <Loading />;
  }
  // Not ready: the toolbar's notice says why.
  if (data.state !== "ready") return null;
  return <Board items={data} filters={filters} onOpen={onOpen} onAdd={onAdd} />;
}

/** Skeleton cards while the board loads. */
function Loading() {
  const styles = useStyles();
  return (
    <Skeleton aria-label={LOADING_BOARD} className={styles.board}>
      <div className={styles.scroller}>
        {[3, 2, 1].map((cards, at) => (
          <div key={at} className={styles.column}>
            <SkeletonItem className={styles.skeletonHead} />
            {Array.from({ length: cards }, (_, card) => (
              <SkeletonItem key={card} className={styles.skeletonCard} />
            ))}
          </div>
        ))}
      </div>
    </Skeleton>
  );
}

interface BoardProps {
  items: BoardItems;
  filters: BoardFilters;
  onOpen: (item: WorkItemRef) => void;
  onAdd?: (item: NewItem) => void;
}

/** A chip at a phone's width: a column, or the Done zone. */
interface Chip {
  name: string;
  count: number;
  column: BoardColumn | null;
  /**
   * Where a card dropped on it goes; null for the Unassigned column, and for the Done zone of a
   * board without a Done column.
   */
  target: MoveTarget | null;
}

/** Where the focus goes back after a move: the card's key, and to the card or its ⋮ button. */
interface Refocus {
  key: string;
  to: "card" | "menu";
}

/** What every card of the board is given: its board, its customers and its moves. */
interface CardsProps {
  combined: boolean;
  customers: Customers;
  /** The board's cards drag (a tab's tracker is connected; on the combined board, each card's). */
  drags: boolean;
  /** Move to… for a card in the column `from`. */
  targets: (from: string) => MoveTarget[];
  /** Move to… chosen. */
  onMove: (card: BoardCard, from: string, to: MoveTarget) => void;
  onOpen: (item: WorkItemRef) => void;
  /** Add under a card: given to the cards whose customer's tracker is connected. */
  onAdd?: (item: NewItem) => void;
  refocus: Refocus | null;
}

/** The columns and the Done zone; at a phone's width, the chips and the one chosen. */
function Board({ items, filters, onOpen, onAdd }: BoardProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const customers = useCustomers();
  const move = useMove(filters);
  const [picked, setPicked] = useState<string | null>(null);
  const [dragged, setDragged] = useState<DragData | null>(null);
  const [refocus, setRefocus] = useState<Refocus | null>(null);
  const sensors = useSensors(
    useSensor(MouseAndPenSensor, { activationConstraint: { distance: DRAG_DISTANCE } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: LONG_PRESS_MS, tolerance: DRAG_DISTANCE },
    }),
    useSensor(KeyboardSensor, { coordinateGetter: columnKeys }),
  );
  const searching = filters.q !== "";
  const board = filters.combined
    ? `Every board · ${filters.level ?? ""}`
    : `${customers.tabOf(filters.tab)?.label ?? filters.tab ?? ""} · ${filters.type ?? ""}`;
  const drags = filters.combined || (customers.tabOf(filters.tab)?.connected ?? true);
  const doneColumn = items.done.column;
  const doneTarget: MoveTarget | null =
    doneColumn === null ? null : { column: doneColumn, done: true };
  // Where a card dropped on a column goes; none for the Unassigned column.
  const targetOf = (name: string): MoveTarget | null =>
    takesCards(name) ? { column: name, done: name === doneColumn } : null;

  const cards: CardsProps = {
    combined: filters.combined,
    customers,
    drags,
    targets: (from) => moveTargets(items, from),
    onMove: (card, from, to) => {
      setRefocus({ key: cardKey(card), to: "menu" });
      move(card, from, to);
    },
    onOpen,
    onAdd,
    refocus,
  };

  const column = (each: BoardColumn, order: number) => (
    <BoardColumnView
      key={each.name}
      column={each}
      target={targetOf(each.name)}
      order={order}
      searching={searching}
      phone={phone}
      cards={cards}
    />
  );
  const doneZone = (order: number) => (
    <DroppableDoneZone
      target={drags ? doneTarget : null}
      order={order}
      zone={items.done}
      board={board}
      combined={filters.combined}
      colorOf={customers.colorOf}
      onOpen={onOpen}
      phone={phone}
      className={phone ? undefined : styles.doneZone}
    />
  );

  let shown;
  if (!phone) {
    shown = (
      <div className={styles.board}>
        <div className={styles.scroller}>{items.columns.map((each, at) => column(each, at))}</div>
        {doneZone(items.columns.length)}
      </div>
    );
  } else {
    const chips: Chip[] = items.columns.map((each) => ({
      name: each.name,
      count: each.cards.length,
      column: each,
      target: targetOf(each.name),
    }));
    // The Done zone last, unless Incl. done shows its column already.
    if (!items.columns.some((each) => each.name === doneColumn)) {
      chips.push({ name: DONE_NAME, count: items.done.count, column: null, target: doneTarget });
    }
    const chosen = chips.find((chip) => chip.name === picked) ?? chips[0];
    // The column shown sits right after its chip in the keyboard's order.
    const at = chips.indexOf(chosen) + 0.5;
    shown = (
      <>
        <div className={styles.phoneHead}>
          <div role="group" aria-label={COLUMN_CHIPS} className={styles.chips}>
            {chips.map((chip, order) => (
              <ColumnChip
                key={chip.name}
                chip={chip}
                pressed={chip === chosen}
                order={order}
                drops={drags}
                onPick={() => setPicked(chip.name)}
              />
            ))}
          </div>
          {drags && <p className={styles.dragHint}>{DRAG_HINT}</p>}
        </div>
        {chosen.column === null ? doneZone(at) : column(chosen.column, at)}
      </>
    );
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisions}
      accessibility={{
        announcements,
        screenReaderInstructions: { draggable: DRAG_INSTRUCTIONS },
      }}
      onDragStart={({ active }) => setDragged(dragData(active) ?? null)}
      onDragCancel={() => setDragged(null)}
      onDragEnd={({ active, over, activatorEvent }) => {
        setDragged(null);
        const drag = dragData(active);
        const drop = dropData(over);
        if (drag === undefined || drop === undefined || drop.target.column === drag.from) return;
        if (activatorEvent instanceof KeyboardEvent) {
          setRefocus({ key: cardKey(drag.card), to: "card" });
        }
        move(drag.card, drag.from, drop.target);
      }}
    >
      {shown}
      <DragOverlay dropAnimation={null}>
        {dragged && (
          <div inert aria-hidden="true" className={styles.lifted}>
            <Card
              card={dragged.card}
              combined={filters.combined}
              color={customers.colorOf(dragged.card.customer_id)}
              kind={customers.kindOf(dragged.card.customer_id)}
              onOpen={() => {}}
              moves={[]}
              onMove={() => {}}
            />
          </div>
        )}
      </DragOverlay>
    </DndContext>
  );
}

interface ColumnChipProps {
  chip: Chip;
  pressed: boolean;
  order: number;
  /** A card can be dropped on it. */
  drops: boolean;
  onPick: () => void;
}

/** A phone's column chip: it shows its column, and a card dropped on it moves there. */
function ColumnChip({ chip, pressed, order, drops, onPick }: ColumnChipProps) {
  const styles = useStyles();
  const { target } = chip;
  const zone = chip.column === null;
  const { setNodeRef, isOver, active } = useDroppable({
    id: `chip:${chip.name}`,
    data:
      target === null
        ? undefined
        : ({
            target,
            order,
            name: zone ? DONE_ZONE_TARGET : columnName(chip.name),
          } satisfies DropData),
    disabled: !drops || target === null,
  });
  const over = isOver && target !== null && dragData(active)?.from !== target.column;
  return (
    <button
      ref={setNodeRef}
      type="button"
      aria-pressed={pressed}
      className={mergeClasses(styles.chip, pressed && styles.chipChosen, over && styles.chipOver)}
      onClick={onPick}
    >
      {chip.name}
      {/* A space, for the chip's name ("Active 3"); the gap draws it. */}{" "}
      <span className={mergeClasses(styles.chipCount, pressed && styles.chipCountChosen)}>
        {chip.count}
      </span>
    </button>
  );
}

/** The Done zone, a drop target for the board's Done column when `target` is given. */
function DroppableDoneZone({
  target,
  order,
  ...zone
}: Omit<DoneZoneProps, "drop"> & { target: MoveTarget | null; order: number }) {
  const { setNodeRef, isOver, active } = useDroppable({
    id: "done-zone",
    data:
      target === null ? undefined : ({ target, order, name: DONE_ZONE_TARGET } satisfies DropData),
    disabled: target === null,
  });
  const over = isOver && target !== null && dragData(active)?.from !== target.column;
  return <DoneZone {...zone} drop={target === null ? undefined : { ref: setNodeRef, over }} />;
}

interface BoardColumnProps {
  column: BoardColumn;
  /** Where a card dropped on it goes; null when it takes no drop (the Unassigned column). */
  target: MoveTarget | null;
  order: number;
  searching: boolean;
  phone: boolean;
  cards: CardsProps;
}

/**
 * One column: a section named by its column, with its count and its cards, a
 * drop target when it has a `target`.
 */
function BoardColumnView({ column, target, order, searching, phone, cards }: BoardColumnProps) {
  const styles = useStyles();
  const nameId = useId();
  const { setNodeRef, isOver, active } = useDroppable({
    id: `column:${column.name}`,
    data:
      target === null
        ? undefined
        : ({ target, order, name: columnName(column.name) } satisfies DropData),
    disabled: target === null,
  });
  const over = isOver && target !== null && dragData(active)?.from !== column.name;
  return (
    <section
      ref={setNodeRef}
      aria-labelledby={nameId}
      className={mergeClasses(styles.column, phone && styles.phoneColumn, over && styles.over)}
    >
      <div className={styles.head}>
        <h2 id={nameId} className={styles.name}>
          {column.name}
        </h2>
        <span className={styles.count}>{column.cards.length}</span>
        {column.split && <span className={styles.split}>{SPLIT_TEXT}</span>}
      </div>
      {column.cards.map((card) => (
        <DraggableCard
          key={cardKey(card)}
          card={card}
          from={column.name}
          order={order}
          {...cards}
        />
      ))}
      {column.cards.length === 0 && (
        <p className={styles.empty}>{searching ? NO_MATCHES : NO_ITEMS}</p>
      )}
    </section>
  );
}

/** A card in its column: it drags where its tracker is connected. */
function DraggableCard({
  card,
  from,
  combined,
  customers,
  drags,
  targets,
  onMove,
  onOpen,
  onAdd,
  refocus,
  order,
}: CardsProps & { card: BoardCard; from: string; order: number }) {
  const key = cardKey(card);
  const connected = customers.connectedOf(card.customer_id);
  const disabled = !drags || !connected;
  const { setNodeRef, setActivatorNodeRef, listeners, attributes, isDragging } = useDraggable({
    id: key,
    data: { card, from, order } satisfies DragData,
    disabled,
  });
  // The card is what drags, and where the keyboard picks it up (never its buttons).
  const ref = useCallback(
    (node: HTMLElement | null) => {
      setNodeRef(node);
      setActivatorNodeRef(node);
    },
    [setNodeRef, setActivatorNodeRef],
  );
  return (
    <Card
      card={card}
      combined={combined}
      color={customers.colorOf(card.customer_id)}
      kind={customers.kindOf(card.customer_id)}
      onOpen={onOpen}
      moves={targets(from)}
      onMove={(to) => onMove(card, from, to)}
      onAdd={connected ? onAdd : undefined}
      drag={
        disabled
          ? undefined
          : {
              ref,
              listeners,
              describedBy: attributes["aria-describedby"],
              dragging: isDragging,
            }
      }
      refocus={refocus?.key === key ? refocus.to : undefined}
    />
  );
}
