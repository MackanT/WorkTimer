/**
 * The Board page's shared shapes (spec next-ui-build-7 D9–D12): the filters
 * the toolbar sets and both views read, and the props of the two views, the
 * columns (Columns.tsx) and the tree (HierarchyView.tsx).
 *
 * Ticket 13's toolbar fills the filters from GET /api/board and the choices
 * remembered in this browser; until then the page passes START_FILTERS.
 * Work items are named by customer + id everywhere: ids repeat across
 * customers (spec D2 d; the Demo's Webshop and Helpdesk both have a #101).
 */

/** The page's two views: /next/board and /next/board/hierarchy (spec D9). */
export type BoardView = "board" | "hierarchy";

/** What the views show: one tab's board, or every tab's on one (Combined). */
export interface BoardFilters {
  /** The tab's key (GET /api/board's); null until the tabs have loaded, or with none. */
  tab: string | null;
  /** The tab's work-item type; null until its preferred type is known. */
  type: string | null;
  /** Every tab on one board, by level instead of type (the Board view only). */
  combined: boolean;
  /** The combined board's level ("Working items"…); null until the levels are known. */
  level: string | null;
  /** The search; "" for none. */
  q: string;
  /** Incl. done: with a search, the done items too. */
  done: boolean;
}

/** The filters before the toolbar has set any: no tab, no search, not Combined. */
export const START_FILTERS: BoardFilters = {
  tab: null,
  type: null,
  combined: false,
  level: null,
  q: "",
  done: false,
};

/** One work item: its customer and its id in that customer's tracker. */
export interface WorkItemRef {
  customerId: number;
  id: number;
}

/** The props both views take. */
export interface BoardViewProps {
  filters: BoardFilters;
  /** Open the item's update drawer (a card's title, a child, a tree row). */
  onOpen: (item: WorkItemRef) => void;
}
