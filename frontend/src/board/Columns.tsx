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
 */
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
import { useId, useMemo, useState, type FunctionComponent } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { usePhoneLayout } from "../shell/nav";
import { slate } from "../theme";
import { itemsKey } from "./boardKeys";
import { Card, type TrackerKind } from "./Card";
import { DONE_NAME, DoneZone } from "./DoneZone";
import type { BoardFilters, BoardViewProps, WorkItemRef } from "./types";
import { useBoardTabs } from "./useBoard";

export type BoardItems = components["schemas"]["BoardItems"];
export type BoardColumn = components["schemas"]["BoardColumn"];

/** The view's region's name. */
export const COLUMNS_NAME = "Board";
export const COLUMN_CHIPS = "Columns";
export const SPLIT_TEXT = "Doing · Done";
export const NO_ITEMS = "No items";
export const NO_MATCHES = "Nothing here matches the search";
export const LOADING_BOARD = "Loading the board";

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

/** Each customer's colour and tracker kind, from GET /api/board's tabs. */
interface Customers {
  colorOf: (customerId: number) => string | null;
  kindOf: (customerId: number) => TrackerKind | null;
  /** What the shown tab reads ("Demo Webshop · Webshop"). */
  labelOf: (key: string | null) => string;
}

function useCustomers(): Customers {
  const tabs = useBoardTabs().data?.tabs;
  return useMemo(() => {
    const byId = new Map((tabs ?? []).map((tab) => [tab.customer_id, tab]));
    return {
      colorOf: (id) => byId.get(id)?.color ?? null,
      kindOf: (id) => byId.get(id)?.kind ?? null,
      labelOf: (key) => (tabs ?? []).find((tab) => tab.key === key)?.label ?? key ?? "",
    };
  }, [tabs]);
}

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

  // Loading: three columns of skeleton cards.
  skeletonCard: { height: "92px", borderRadius: "6px" },
  skeletonHead: { width: "45%", height: "20px" },
});

/** The view's region: the board `filters` names, its cards calling `onOpen`. */
export const Columns: FunctionComponent<BoardViewProps> = ({ filters, onOpen }) => {
  const styles = useStyles();
  const items = useBoardItems(filters);
  return (
    <section aria-label={COLUMNS_NAME} className={styles.view}>
      {boardChosen(filters) && <Content items={items} filters={filters} onOpen={onOpen} />}
    </section>
  );
};

interface ContentProps {
  items: ReturnType<typeof useBoardItems>;
  filters: BoardFilters;
  onOpen: (item: WorkItemRef) => void;
}

/** The board, or its skeleton while it loads, or why it could not load. */
function Content({ items, filters, onOpen }: ContentProps) {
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
  return <Board items={data} filters={filters} onOpen={onOpen} />;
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
}

/** A chip at a phone's width: a column, or the Done zone. */
interface Chip {
  name: string;
  count: number;
  column: BoardColumn | null;
}

/** The columns and the Done zone; at a phone's width, the chips and the one chosen. */
function Board({ items, filters, onOpen }: BoardProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const customers = useCustomers();
  const [picked, setPicked] = useState<string | null>(null);
  const searching = filters.q !== "";
  const board = filters.combined
    ? `Every board · ${filters.level ?? ""}`
    : `${customers.labelOf(filters.tab)} · ${filters.type ?? ""}`;

  const column = (each: BoardColumn) => (
    <BoardColumnView
      key={each.name}
      column={each}
      combined={filters.combined}
      searching={searching}
      customers={customers}
      phone={phone}
      onOpen={onOpen}
    />
  );
  const doneZone = (
    <DoneZone
      zone={items.done}
      board={board}
      combined={filters.combined}
      colorOf={customers.colorOf}
      onOpen={onOpen}
      phone={phone}
      className={phone ? undefined : styles.doneZone}
    />
  );

  if (!phone) {
    return (
      <div className={styles.board}>
        <div className={styles.scroller}>{items.columns.map(column)}</div>
        {doneZone}
      </div>
    );
  }

  const chips: Chip[] = items.columns.map((each) => ({
    name: each.name,
    count: each.cards.length,
    column: each,
  }));
  // The Done zone last, unless Incl. done shows its column already.
  if (!items.columns.some((each) => each.name === items.done.column)) {
    chips.push({ name: DONE_NAME, count: items.done.count, column: null });
  }
  const chosen = chips.find((chip) => chip.name === picked) ?? chips[0];
  return (
    <>
      <div role="group" aria-label={COLUMN_CHIPS} className={styles.chips}>
        {chips.map((chip) => {
          const pressed = chip === chosen;
          return (
            <button
              key={chip.name}
              type="button"
              aria-pressed={pressed}
              className={mergeClasses(styles.chip, pressed && styles.chipChosen)}
              onClick={() => setPicked(chip.name)}
            >
              {chip.name}
              {/* A space, for the chip's name ("Active 3"); the gap draws it. */}{" "}
              <span className={mergeClasses(styles.chipCount, pressed && styles.chipCountChosen)}>
                {chip.count}
              </span>
            </button>
          );
        })}
      </div>
      {chosen.column === null ? doneZone : column(chosen.column)}
    </>
  );
}

interface BoardColumnProps {
  column: BoardColumn;
  combined: boolean;
  searching: boolean;
  customers: Customers;
  phone: boolean;
  onOpen: (item: WorkItemRef) => void;
}

/** One column: a section named by its column, with its count and its cards. */
function BoardColumnView({
  column,
  combined,
  searching,
  customers,
  phone,
  onOpen,
}: BoardColumnProps) {
  const styles = useStyles();
  const nameId = useId();
  return (
    <section
      aria-labelledby={nameId}
      className={mergeClasses(styles.column, phone && styles.phoneColumn)}
    >
      <div className={styles.head}>
        <h2 id={nameId} className={styles.name}>
          {column.name}
        </h2>
        <span className={styles.count}>{column.cards.length}</span>
        {column.split && <span className={styles.split}>{SPLIT_TEXT}</span>}
      </div>
      {column.cards.map((card) => (
        <Card
          key={`${card.customer_id}-${card.id}`}
          card={card}
          combined={combined}
          color={customers.colorOf(card.customer_id)}
          kind={customers.kindOf(card.customer_id)}
          onOpen={onOpen}
        />
      ))}
      {column.cards.length === 0 && (
        <p className={styles.empty}>{searching ? NO_MATCHES : NO_ITEMS}</p>
      )}
    </section>
  );
}
