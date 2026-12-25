/**
 * The names and colours a work item is drawn with, shared by the Board's cards
 * (Card.tsx) and the update drawer (forms/WorkItemForm.tsx), spec
 * next-ui-build-7 D10 and D13. A module of its own: a component file may
 * export no objects (react-refresh/only-export-components), and the drawer,
 * which the shell's form host loads with the entry, then does not bring the
 * cards along.
 */
import { slate } from "../theme";
import type { BoardTab } from "./useBoard";

/** The trackers' names, as "Open in …" reads them (a card's ⋮ menu, the drawer's header). */
export const TRACKER_NAMES: Readonly<Record<NonNullable<BoardTab["kind"]>, string>> = {
  devops: "Azure DevOps",
  jira: "Jira",
  demo: "Demo",
};

/** The priorities' names and dots, 1 Critical … 4 Low (the mockup's; NiceGUI's labels). */
export const PRIORITIES: Readonly<Record<number, { name: string; color: string }>> = {
  1: { name: "Critical", color: "#f87171" },
  2: { name: "High", color: "#fb923c" },
  3: { name: "Medium", color: "#60a5fa" },
  4: { name: "Low", color: slate[500] },
};
