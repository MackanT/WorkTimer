/**
 * The Hierarchy view (spec next-ui-build-7 D12; decision 56's Q6; the
 * mockup, Main.dc.html 229–265 and renderVals' Hierarchy): the tab's tree
 * from GET /api/board/tree (treeKey), as indented rows.
 *
 * - **The rows**, a list named "Work items" with a list nested under each
 *   open row, indented by depth (less on a phone). A row has a toggle where
 *   items sit under it ("Close #101" while open, "Open #101" while closed;
 *   every row starts open), its colour square, its type (not on a phone),
 *   "#id", the title as a button that opens the item (`onOpen`, with the
 *   tab's customer), "N of M done" with its bar on the levels above the
 *   working one, the board column chip ("Active · done" in a split column's
 *   Done half; "No column" without one) and the assignee or "Unassigned"
 *   (not on a phone). Upper levels' titles are bold, done ones grey.
 * - **Tasks** fold under their working item as "2 tasks" (closed at first),
 *   one level deeper than the item, its tasks one deeper again. A tracker
 *   without a task level (Jira) folds nothing: its Sub-tasks are rows.
 * - **The colours:** each board column in view (the API's `columns`, sorted)
 *   takes the next of COLUMN_PALETTE's eight, which go round again after the
 *   eighth; done items are grey and items without a column (tasks) slate.
 *   The chip's text and border are in that colour, each at 4.5 : 1 or more
 *   on the tree's ground. The legend, a list named "Board column", lists the
 *   columns, then "No column (tasks)" and "Done" where the tree has such an
 *   item, folded or not.
 * - **Focus** (a select: "Whole tree", then the API's options) starts on the
 *   tree's default focus (the whole tree when it has none); **Closed** ("Show
 *   closed and removed items") adds the done and removed items. Neither is
 *   remembered, nor which rows are open. A tab change starts the tab's tree
 *   anew (Focus on its default, every row open, the tasks folded); Closed
 *   stays as it is. Unticking Closed while the focus is a done item, or a
 *   focus that is gone after a sync (404), goes back to the default focus.
 * - **The states:** nothing while there is no tab (`filters.tab` null) or the
 *   trackers are not ready, as BoardToolbar's BoardNotice says why; "No work
 *   items to show for <board>." for a tab with nothing to show; a load's
 *   error in a message bar (none once signed out: the banner says so).
 *
 * In this view the toolbar shows the tabs and not Combined (ticket 13): the
 * tree is one tab's.
 *
 * **Adding** (spec next-ui-build-8 D12, ticket 13), with the page's `onAdd`
 * and while the tab's tracker is connected (none of it otherwise; the
 * not-connected notice explains):
 * - **"＋ Task"**, a row under each item that takes tasks (a working item of
 *   a tracker with a task level: its `tasks` is not null), named "Add Task
 *   under #103": the add form for one of the tab's task type (its
 *   `moves_state`, the task level's types, the first), the item its parent.
 *   It sits where the tasks fold would end: after the unfolded tasks, or one
 *   level deeper than the item when it has none to fold. Not on a Jira-like
 *   tree, which folds nothing.
 * - **"Add under #<id>"**: with an item focused, `onAddUnder` hands the page
 *   (the toolbar's Add work item, BoardToolbar.tsx) the add under it: the
 *   focused item its parent, the level below its type the type. That level
 *   is its board's cards' `child_level` (GET /api/board/items for the tab and
 *   the item's type, as the Board view asks for it): null meanwhile, without a
 *   focus, on the lowest level, and once the view is gone.
 */
import {
  Checkbox,
  createFocusOutlineStyle,
  Label,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  tokens,
  useId,
} from "@fluentui/react-components";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useState, type FunctionComponent } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { slate } from "../theme";
import { itemsKey, TABS_KEY, treeKey } from "./boardKeys";
import type { NewItem } from "./Card";
import { START_FILTERS, type BoardFilters, type BoardViewProps, type WorkItemRef } from "./types";
import type { BoardTab } from "./useBoard";

type BoardTree = components["schemas"]["BoardTree"];
type TreeRow = components["schemas"]["BoardTreeRow"];

/** The view's region's name. */
export const HIERARCHY_NAME = "Hierarchy";
/** The rows' list's name. */
export const TREE_LABEL = "Work items";
export const FOCUS_LABEL = "Focus";
export const WHOLE_TREE = "Whole tree";
export const CLOSED_LABEL = "Closed";
export const CLOSED_HINT = "Show closed and removed items";
/** The legend's name, its eyebrow in capitals. */
export const LEGEND_LABEL = "Board column";
export const NO_COLUMN = "No column";
export const NO_COLUMN_LEGEND = "No column (tasks)";
export const DONE_LEGEND = "Done";
export const UNASSIGNED = "Unassigned";

/** The tree's ground (the mockup's), which the colours' 4.5 : 1 is measured on. */
export const TREE_GROUND = "#0b1222";

/**
 * The board columns' colours, in turn for the columns sorted: Tailwind's 400s
 * (the mockup's blue, cyan, amber and purple first), each 7 : 1 or more on
 * TREE_GROUND and 5.5 : 1 on slate-800.
 */
const COLUMN_PALETTE = [
  "#60a5fa", // blue
  "#22d3ee", // cyan
  "#fbbf24", // amber
  "#c084fc", // purple
  "#34d399", // emerald
  "#f472b6", // pink
  "#fb923c", // orange
  "#a3e635", // lime
] as const;

/** Done items: grey (Tailwind's neutral-400), 7.4 : 1 on TREE_GROUND. */
const DONE_COLOUR = "#a3a3a3";
/** Items without a column (tasks): slate (slate-300), 12.6 : 1 on TREE_GROUND. */
const NO_COLUMN_COLOUR = slate[300];
/** The progress bar's done part (the mockup's green-400). */
const PROGRESS_COLOUR = "#4ade80";
/** The line between rows (the mockup's). */
const ROW_LINE = "#131c2e";

/** A row's indent at `depth`: the mockup's, narrower on a phone. */
function indent(depth: number, phone: boolean): string {
  return `${phone ? 8 + depth * 14 : 12 + depth * 26}px`;
}

/** "#101", as the ids read everywhere on the Board. */
function idText(id: number): string {
  return `#${id}`;
}

/** `done` of `total` as a whole percentage; 0 of 0 is 0. */
function percent(done: number, total: number): number {
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

/** "1 task", "2 tasks". */
function tasksText(count: number): string {
  return `${count} ${count === 1 ? "task" : "tasks"}`;
}

/** The "＋ Task" row's name: "Add Task under #103". */
function addTaskText(type: string, id: number): string {
  return `Add ${type} under ${idText(id)}`;
}

/** One row with the rows under it, and its folded tasks (null: it folds none). */
interface TreeNode {
  row: TreeRow;
  children: TreeNode[];
  tasks: { count: number; nodes: TreeNode[] } | null;
  /** It takes tasks (a working item of a tracker with a task level), folded or none. */
  takesTasks: boolean;
}

/** The API's rows in tree order, nested by their depth. */
function nest(rows: readonly TreeRow[]): TreeNode[] {
  const roots: TreeNode[] = [];
  const open: TreeNode[] = [];
  for (const row of rows) {
    const node: TreeNode = {
      row,
      children: [],
      tasks:
        row.tasks && row.tasks.count > 0
          ? { count: row.tasks.count, nodes: nest(row.tasks.rows) }
          : null,
      takesTasks: row.tasks !== null,
    };
    while (open.length > 0 && open[open.length - 1].row.depth >= row.depth) open.pop();
    (open.length > 0 ? open[open.length - 1].children : roots).push(node);
    open.push(node);
  }
  return roots;
}

/** Every row of the tree, its folded tasks included. */
function everyRow(rows: readonly TreeRow[]): TreeRow[] {
  return rows.flatMap((row) => [row, ...everyRow(row.tasks?.rows ?? [])]);
}

/** The columns' colours, by the column's name in lower case. */
function columnColours(columns: readonly string[]): Map<string, string> {
  return new Map(
    columns.map((name, index) => [
      name.toLowerCase(),
      COLUMN_PALETTE[index % COLUMN_PALETTE.length],
    ]),
  );
}

function colourOf(row: TreeRow, colours: ReadonlyMap<string, string>): string {
  if (row.done) return DONE_COLOUR;
  if (row.column === null) return NO_COLUMN_COLOUR;
  return colours.get(row.column.toLowerCase()) ?? NO_COLUMN_COLOUR;
}

interface LegendEntry {
  name: string;
  colour: string;
}

/** The columns in view, then "No column (tasks)" and "Done" where the tree has one. */
function legendOf(tree: BoardTree, colours: ReadonlyMap<string, string>): LegendEntry[] {
  const entries: LegendEntry[] = tree.columns.map((name) => ({
    name,
    colour: colours.get(name.toLowerCase()) ?? NO_COLUMN_COLOUR,
  }));
  const rows = everyRow(tree.rows);
  if (rows.some((row) => colourOf(row, colours) === NO_COLUMN_COLOUR)) {
    entries.push({ name: NO_COLUMN_LEGEND, colour: NO_COLUMN_COLOUR });
  }
  if (rows.some((row) => row.done)) entries.push({ name: DONE_LEGEND, colour: DONE_COLOUR });
  return entries;
}

/** A set with `id` added, or taken out when it was there. */
function flip(set: ReadonlySet<number>, id: number): ReadonlySet<number> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

const useStyles = makeStyles({
  view: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    minWidth: 0,
  },
  loading: { justifyContent: "flex-start" },

  // Focus and Closed: one line, wrapping.
  controls: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 16px",
  },
  focus: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: 0,
  },
  focusSelect: {
    width: "300px",
    maxWidth: "64vw",
  },

  // The legend: the eyebrow, then each colour with its name, wrapping.
  legend: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px 16px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[300],
  },
  eyebrow: {
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: slate[400],
  },
  legendList: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px 16px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  legendEntry: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },

  // The tree: one box, its rows full width with a line between them.
  box: {
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: "8px",
    backgroundColor: TREE_GROUND,
    overflow: "hidden",
  },
  list: {
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  row: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "4px 8px",
    boxSizing: "border-box",
    minHeight: "42px",
    paddingTop: "5px",
    paddingBottom: "5px",
    paddingRight: "12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${ROW_LINE}`,
  },
  toggle: {
    flexShrink: 0,
    width: "26px",
    height: "26px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    padding: 0,
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: slate[300],
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  chevron: {
    transitionProperty: "transform",
    transitionDuration: tokens.durationFaster,
    "@media (prefers-reduced-motion: reduce)": { transitionDuration: "0.01ms" },
  },
  chevronOpen: { transform: "rotate(90deg)" },
  gap: { flexShrink: 0, width: "26px" },
  square: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "3px",
  },
  type: {
    flexShrink: 0,
    width: "78px",
    fontSize: tokens.fontSizeBase200,
    color: slate[400],
  },
  id: {
    flexShrink: 0,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: slate[400],
    fontVariantNumeric: "tabular-nums",
  },
  title: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "180px",
    minWidth: 0,
    padding: 0,
    border: "none",
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: "transparent",
    color: slate[100],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightRegular,
    lineHeight: "20px",
    textAlign: "left",
    overflowWrap: "anywhere",
    cursor: "pointer",
    ":hover": { textDecorationLine: "underline", textUnderlineOffset: "2px" },
    ...createFocusOutlineStyle(),
  },
  titleUpper: { fontWeight: tokens.fontWeightSemibold },
  titleDone: { color: slate[400] },
  progress: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.fontSizeBase200,
    color: slate[300],
    whiteSpace: "nowrap",
  },
  track: {
    display: "block",
    width: "56px",
    height: "6px",
    borderRadius: "3px",
    backgroundColor: slate[700],
    overflow: "hidden",
  },
  fill: {
    display: "block",
    height: "6px",
    backgroundColor: PROGRESS_COLOUR,
  },
  chip: {
    flexShrink: 0,
    boxSizing: "border-box",
    height: "22px",
    padding: "0 8px",
    // The border in the chip's colour, which its text is in (set per row).
    border: `${tokens.strokeWidthThin} solid currentColor`,
    borderRadius: "11px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: "20px",
    whiteSpace: "nowrap",
  },
  who: {
    flexShrink: 0,
    width: "96px",
    fontSize: tokens.fontSizeBase200,
    color: slate[400],
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  fold: {
    height: "28px",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "0 10px 0 4px",
    border: `${tokens.strokeWidthThin} dashed ${slate[600]}`,
    borderRadius: "14px",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  // "＋ Task": the fold's shape, dashed in the accent (the mockup's amber).
  addTask: {
    height: "28px",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "0 10px 0 6px",
    border: `${tokens.strokeWidthThin} dashed ${tokens.colorBrandStroke1}`,
    borderRadius: "14px",
    backgroundColor: "transparent",
    color: tokens.colorBrandForeground1,
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorBrandForeground2,
    },
    ...createFocusOutlineStyle(),
  },
  empty: {
    margin: 0,
    padding: "28px 16px",
    textAlign: "center",
    color: slate[400],
  },
});

export interface HierarchyViewProps extends BoardViewProps {
  /** Open the add form: a "＋ Task" row's add; none, no such rows. */
  onAdd?: (item: NewItem) => void;
  /**
   * Told where the toolbar's "Add under #<id>" adds: the focused item its
   * parent, its next level the type; null without one (and once the view is gone).
   */
  onAddUnder?: (item: NewItem | null) => void;
}

/** The view's region; with a tab, that tab's tree. */
export const HierarchyView: FunctionComponent<HierarchyViewProps> = ({
  filters,
  onOpen,
  onAdd,
  onAddUnder,
}) => {
  const styles = useStyles();
  // Closed stays as it is when the tab changes; the rest is the tab's own.
  const [closed, setClosed] = useState(false);
  return (
    <section aria-label={HIERARCHY_NAME} className={styles.view}>
      {filters.tab !== null && (
        <TabTree
          key={filters.tab}
          tabKey={filters.tab}
          closed={closed}
          onClosed={setClosed}
          onOpen={onOpen}
          onAdd={onAdd}
          onAddUnder={onAddUnder}
        />
      )}
    </section>
  );
};

/**
 * Where "Add under #<id>" adds, for `row` focused on `tab`: the row its
 * parent, the level below its type the type (its board's cards' child_level,
 * GET /api/board/items as the Board view asks for it, asked only when
 * `wanted` and the tab's tracker is connected). Null without a row, while the
 * level is not known, and on the lowest level.
 */
function useAddUnder(
  tab: BoardTab | undefined,
  row: TreeRow | undefined,
  wanted: boolean,
): NewItem | null {
  const filters: BoardFilters = {
    ...START_FILTERS,
    tab: tab?.key ?? null,
    type: row?.type ?? null,
  };
  const items = useQuery({
    queryKey: itemsKey(filters),
    queryFn: ({ signal }) =>
      api.get("/api/board/items", { query: { tab: filters.tab, type: filters.type }, signal }),
    enabled: wanted && tab !== undefined && tab.connected && row !== undefined,
  });
  const data = items.data;
  let type: string | null = null;
  if (row !== undefined && data?.state === "ready") {
    // Every card of the board is the row's type: the row's own card, else any.
    const cards = [...data.columns.flatMap((column) => column.cards), ...data.done.recent];
    const card = cards.find((each) => each.id === row.id) ?? cards[0];
    type = card?.child_level?.type ?? null;
  }
  const customerId = tab?.customer_id;
  const project = tab?.project ?? undefined;
  const parent = row?.id;
  return useMemo(
    () =>
      type === null || customerId === undefined || parent === undefined
        ? null
        : { customerId, project, type, parent },
    [customerId, project, type, parent],
  );
}

interface TabTreeProps {
  tabKey: string;
  closed: boolean;
  onClosed: (on: boolean) => void;
  onOpen: (item: WorkItemRef) => void;
  onAdd?: (item: NewItem) => void;
  onAddUnder?: (item: NewItem | null) => void;
}

/** One tab's tree, with its Focus, Closed and legend. */
function TabTree({ tabKey, closed, onClosed, onOpen, onAdd, onAddUnder }: TabTreeProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  // The page has the tabs already: their customer and label, never asked
  // for again on the view's account.
  const tabs = useQuery({
    queryKey: TABS_KEY,
    queryFn: ({ signal }) => api.get("/api/board", { signal }),
    refetchOnMount: false,
  });
  const tab = tabs.data?.tabs.find((each) => each.key === tabKey);
  // The focus chosen: an item's id, 0 for the whole tree, null for the default.
  const [focus, setFocus] = useState<number | null>(null);
  const [shut, setShut] = useState<ReadonlySet<number>>(() => new Set());
  const [unfolded, setUnfolded] = useState<ReadonlySet<number>>(() => new Set());
  const tree = useQuery({
    queryKey: treeKey(tabKey, focus, closed),
    queryFn: ({ signal }) =>
      api.get("/api/board/tree", { query: { tab: tabKey, focus, closed }, signal }),
    placeholderData: keepPreviousData,
  });

  // A focus the tree no longer shows (gone after a sync): the default again.
  const error = tree.error;
  if (focus !== null && error instanceof ApiError && error.status === 404) setFocus(null);

  const data = tree.data;
  const rows = data?.rows;
  const nodes = useMemo(() => nest(rows ?? []), [rows]);
  const columns = data?.columns;
  const colours = useMemo(() => columnColours(columns ?? []), [columns]);
  const focusId = useId("focus");

  // The focus applied (0: the whole tree) and its row; the add under it, told to the page.
  const ready = data?.state === "ready";
  const applied = focus ?? (ready ? data.default_focus : null) ?? 0;
  const focused = applied === 0 || !ready ? undefined : data.rows.find((row) => row.id === applied);
  const under = useAddUnder(tab, focused, onAddUnder !== undefined);
  useEffect(() => {
    onAddUnder?.(under);
    return () => onAddUnder?.(null);
  }, [onAddUnder, under]);

  if (data === undefined) {
    if (error instanceof SignedOutError) return null; // its banner says so
    if (error) {
      return (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(error)}</MessageBarBody>
        </MessageBar>
      );
    }
    return <Spinner size="tiny" label="Loading…" className={styles.loading} />;
  }
  // Not ready: the toolbar's notice says why.
  if (data.state !== "ready") return null;

  const label = tab?.label ?? tabKey;
  // "＋ Task": with the page's add, on a connected tracker with a task level.
  const taskType =
    onAdd !== undefined && tab !== undefined && tab.connected ? (tab.moves_state[0] ?? null) : null;
  const context: TreeContext = {
    phone,
    colours,
    shut,
    unfolded,
    taskType,
    onShut: (id) => setShut((before) => flip(before, id)),
    onFold: (id) => setUnfolded((before) => flip(before, id)),
    onOpen: (id) => {
      if (tab !== undefined) onOpen({ customerId: tab.customer_id, id });
    },
    onAddTask: (id) => {
      if (tab === undefined || taskType === null) return;
      onAdd?.({
        customerId: tab.customer_id,
        project: tab.project ?? undefined,
        type: taskType,
        parent: id,
      });
    },
  };

  return (
    <>
      <div className={styles.controls}>
        <div className={styles.focus}>
          <Label htmlFor={focusId} weight="semibold">
            {FOCUS_LABEL}
          </Label>
          <Select
            id={focusId}
            className={styles.focusSelect}
            value={String(applied)}
            onChange={(_, choice) => setFocus(Number(choice.value))}
          >
            <option value="0">{WHOLE_TREE}</option>
            {data.focus_options.map((option) => (
              <option key={option.id} value={String(option.id)}>
                {option.label}
              </option>
            ))}
          </Select>
        </div>
        <Checkbox
          label={CLOSED_LABEL}
          title={CLOSED_HINT}
          root={{ title: CLOSED_HINT }}
          checked={closed}
          onChange={(_, choice) => {
            const on = choice.checked === true;
            // A done focus is not in the tree without Closed: its default instead.
            if (!on && focused?.done) setFocus(null);
            onClosed(on);
          }}
        />
      </div>
      {data.rows.length > 0 && <Legend entries={legendOf(data, colours)} />}
      <div className={styles.box}>
        {data.rows.length > 0 ? (
          <Branch nodes={nodes} offset={0} context={context} label={TREE_LABEL} />
        ) : (
          <p className={styles.empty}>No work items to show for {label}.</p>
        )}
      </div>
    </>
  );
}

/** BOARD COLUMN: each colour in view with its name. */
function Legend({ entries }: { entries: readonly LegendEntry[] }) {
  const styles = useStyles();
  const id = useId("legend");
  return (
    <div className={styles.legend}>
      <span id={id} className={styles.eyebrow}>
        {LEGEND_LABEL}
      </span>
      <ul aria-labelledby={id} className={styles.legendList}>
        {entries.map((entry) => (
          <li key={entry.name} className={styles.legendEntry}>
            <span
              aria-hidden="true"
              data-colour=""
              className={styles.square}
              style={{ backgroundColor: entry.colour }}
            />
            {entry.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** What every row needs: the layout, the colours and the open rows. */
interface TreeContext {
  phone: boolean;
  colours: ReadonlyMap<string, string>;
  /** The rows closed (every row starts open). */
  shut: ReadonlySet<number>;
  /** The working items whose tasks are unfolded (they start folded). */
  unfolded: ReadonlySet<number>;
  /** The task type "＋ Task" adds; null: no such rows. */
  taskType: string | null;
  onShut: (id: number) => void;
  onFold: (id: number) => void;
  onOpen: (id: number) => void;
  /** "＋ Task" under the item `id`. */
  onAddTask: (id: number) => void;
}

interface BranchProps {
  nodes: readonly TreeNode[];
  /** How much deeper than their depth the rows sit: one for each task fold above. */
  offset: number;
  context: TreeContext;
  /** The top list's name; the nested ones have none. */
  label?: string;
}

/** A list of rows, each with what is under it. */
function Branch({ nodes, offset, context, label }: BranchProps) {
  const styles = useStyles();
  return (
    <ul aria-label={label} className={styles.list}>
      {nodes.map((node) => (
        <Item key={node.row.id} node={node} offset={offset} context={context} />
      ))}
    </ul>
  );
}

/** A row, the rows under it while it is open, its task fold and its "＋ Task". */
function Item({ node, offset, context }: { node: TreeNode; offset: number; context: TreeContext }) {
  const styles = useStyles();
  const { row, children, tasks } = node;
  const open = !context.shut.has(row.id);
  const unfolded = context.unfolded.has(row.id);
  const depth = row.depth + offset;
  const taskType = node.takesTasks ? context.taskType : null;
  // Where the tasks end: after the unfolded ones, or where the fold would be.
  const addTask = (at: number) =>
    taskType !== null && (
      <AddTaskRow
        type={taskType}
        id={row.id}
        depth={at}
        phone={context.phone}
        onAdd={() => context.onAddTask(row.id)}
      />
    );
  return (
    <li>
      <Row node={node} depth={depth} open={open} context={context} />
      {open && (children.length > 0 || tasks !== null || taskType !== null) && (
        <ul className={styles.list}>
          {children.map((child) => (
            <Item key={child.row.id} node={child} offset={offset} context={context} />
          ))}
          {tasks !== null && (
            <li>
              <div className={styles.row} style={{ paddingLeft: indent(depth + 1, context.phone) }}>
                <span className={styles.gap} />
                <button
                  type="button"
                  className={styles.fold}
                  aria-expanded={unfolded}
                  aria-label={`${tasksText(tasks.count)} under ${idText(row.id)}`}
                  onClick={() => context.onFold(row.id)}
                >
                  <Chevron open={unfolded} />
                  {tasksText(tasks.count)}
                </button>
              </div>
              {unfolded && <Branch nodes={tasks.nodes} offset={offset + 1} context={context} />}
              {unfolded && addTask(depth + 2)}
            </li>
          )}
          {tasks === null && taskType !== null && <li>{addTask(depth + 1)}</li>}
        </ul>
      )}
    </li>
  );
}

interface AddTaskRowProps {
  type: string;
  /** The item it adds under. */
  id: number;
  depth: number;
  phone: boolean;
  onAdd: () => void;
}

/** "＋ Task": a row whose button opens the add form for a task under the item. */
function AddTaskRow({ type, id, depth, phone, onAdd }: AddTaskRowProps) {
  const styles = useStyles();
  return (
    <div className={styles.row} style={{ paddingLeft: indent(depth, phone) }}>
      <span className={styles.gap} />
      <button
        type="button"
        className={styles.addTask}
        aria-label={addTaskText(type, id)}
        onClick={onAdd}
      >
        <Icon name="plus" size={14} strokeWidth={2} />
        {type}
      </button>
    </div>
  );
}

function Chevron({ open }: { open: boolean }) {
  const styles = useStyles();
  return (
    <Icon
      name="chevron"
      size={16}
      strokeWidth={2}
      className={mergeClasses(styles.chevron, open && styles.chevronOpen)}
    />
  );
}

interface RowProps {
  node: TreeNode;
  depth: number;
  open: boolean;
  context: TreeContext;
}

/** One item's row. */
function Row({ node, depth, open, context }: RowProps) {
  const styles = useStyles();
  const { row, children } = node;
  const id = idText(row.id);
  const colour = colourOf(row, context.colours);
  const chip = `${row.column ?? NO_COLUMN}${row.done_half ? " · done" : ""}`;
  const progress = row.progress;
  return (
    <div
      data-item={row.id}
      className={styles.row}
      style={{ paddingLeft: indent(depth, context.phone) }}
    >
      {children.length > 0 ? (
        <button
          type="button"
          className={styles.toggle}
          aria-expanded={open}
          aria-label={`${open ? "Close" : "Open"} ${id}`}
          onClick={() => context.onShut(row.id)}
        >
          <Chevron open={open} />
        </button>
      ) : (
        <span className={styles.gap} />
      )}
      <span
        aria-hidden="true"
        data-colour=""
        className={styles.square}
        style={{ backgroundColor: colour }}
      />
      {!context.phone && <span className={styles.type}>{row.type}</span>}
      <span className={styles.id}>{id}</span>
      <button
        type="button"
        className={mergeClasses(
          styles.title,
          progress !== null && styles.titleUpper,
          row.done && styles.titleDone,
        )}
        onClick={() => context.onOpen(row.id)}
      >
        {row.title || id}
      </button>
      {progress !== null && (
        <span
          role="progressbar"
          aria-label={`Progress of ${id}`}
          aria-valuemin={0}
          aria-valuemax={progress.total}
          aria-valuenow={progress.done}
          aria-valuetext={`${progress.done} of ${progress.total} done`}
          className={styles.progress}
        >
          <span className={styles.track}>
            <span
              className={styles.fill}
              style={{ width: `${percent(progress.done, progress.total)}%` }}
            />
          </span>
          {progress.done} of {progress.total} done
        </span>
      )}
      <span data-chip="" className={styles.chip} style={{ color: colour }}>
        {chip}
      </span>
      {!context.phone && (
        <span className={styles.who} title={row.assignee ?? undefined}>
          {row.assignee ?? UNASSIGNED}
        </span>
      )}
    </div>
  );
}
