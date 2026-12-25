/**
 * The TanStack Query keys of the Board page (spec next-ui-build-7 D8, D9),
 * shared by its parts (the toolbar, the columns, the Hierarchy, the update
 * drawer and its comments), so one part can load another's data again
 * without importing it: a sync, a move or an Update calls invalidateBoard.
 *
 * - The board's data sits under BOARD_KEY: the tabs, a board's items and a
 *   tab's tree. invalidateBoard loads all of it again.
 * - One item's detail and its comments sit under WORK_ITEM_KEY, outside it:
 *   loading the board again never reloads a drawer while it is being edited.
 *   An item's queries load again when its drawer opens (they are stale at
 *   once), and its own writes refresh them.
 * - The sync status is the key Settings › Trackers asks it under
 *   (TrackersSection.tsx), so both pages share its answer.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { BoardFilters, WorkItemRef } from "./types";

/** Everything the Board shows: the tabs, the boards' items and the trees. */
export const BOARD_KEY = ["board"] as const;

/** GET /api/board: the trackers' state, the tabs and the combined levels. */
export const TABS_KEY = [...BOARD_KEY, "tabs"] as const;

/**
 * GET /api/board/items for `filters`, keyed by what that request sends: a
 * tab's board by its tab and type, the combined board by its level, each with
 * the search and Incl. done.
 */
export function itemsKey(filters: BoardFilters) {
  const { q, done } = filters;
  return filters.combined
    ? ([...BOARD_KEY, "items", { combined: true, level: filters.level, q, done }] as const)
    : ([...BOARD_KEY, "items", { tab: filters.tab, type: filters.type, q, done }] as const);
}

/**
 * GET /api/board/tree for a tab: its focus (an item's id, 0 for the whole
 * tree, null for the default focus) and Closed.
 */
export function treeKey(tab: string, focus: number | null, closed: boolean) {
  return [...BOARD_KEY, "tree", tab, { focus, closed }] as const;
}

/** Every work item's detail and comments. */
export const WORK_ITEM_KEY = ["work-item"] as const;

/** GET /api/work-items/{customer_id}/{item_id}: the item's detail (the update drawer). */
export function workItemKey(item: WorkItemRef) {
  return [...WORK_ITEM_KEY, item.customerId, item.id] as const;
}

/** GET /api/work-items/{customer_id}/{item_id}/comments: its comments, newest first. */
export function commentsKey(item: WorkItemRef) {
  return [...workItemKey(item), "comments"] as const;
}

/**
 * GET /api/tracker/sync: the sync status (Settings › Trackers' key, under
 * "trackers": a tracker saved or deleted loads it again).
 */
export const SYNC_STATUS_KEY = ["trackers", "sync"] as const;

/**
 * Loads the board's data again (BOARD_KEY): the tabs, every board's items and
 * every tree. What is shown loads at once, the rest when it is next shown.
 */
export function invalidateBoard(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: BOARD_KEY });
}
