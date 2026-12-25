/**
 * The Board view (spec next-ui-build-7 D10, D11): the columns and their
 * cards, the Done zone, and at 390 px one column at a time. A stub for now:
 * ticket 14 fills it, and its region keeps its name.
 */
import type { FunctionComponent } from "react";
import type { BoardViewProps } from "./types";

/** The view's region's name. */
export const COLUMNS_NAME = "Board";

/** The view's region; ticket 14 shows `filters`' board in it, its cards calling `onOpen`. */
export const Columns: FunctionComponent<BoardViewProps> = () => (
  <section aria-label={COLUMNS_NAME} />
);
