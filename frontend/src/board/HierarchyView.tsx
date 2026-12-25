/**
 * The Hierarchy view (spec next-ui-build-7 D12): the tab's indented tree,
 * with Focus and Closed. A stub for now: ticket 16 fills it, and its region
 * keeps its name.
 */
import type { FunctionComponent } from "react";
import type { BoardViewProps } from "./types";

/** The view's region's name. */
export const HIERARCHY_NAME = "Hierarchy";

/** The view's region; ticket 16 shows `filters`' tab's tree in it, its rows calling `onOpen`. */
export const HierarchyView: FunctionComponent<BoardViewProps> = () => (
  <section aria-label={HIERARCHY_NAME} />
);
