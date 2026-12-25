/**
 * The Board at /next/board and its Hierarchy at /next/board/hierarchy (spec
 * next-ui-build-7 D9; decision 56's Q5; the mockup's title row, Main.dc.html
 * 90–118): one page, whose view follows the address. The rail's one Board
 * entry opens it.
 *
 * - The title row: the board icon, "Board", and the Board / Hierarchy toggle
 *   (a group named "View"), which goes to the other view's address and marks
 *   the one shown (aria-pressed). Ticket 13 adds the sync line, the tabs and
 *   the filters.
 * - The view: the columns (Columns.tsx) or the tree (HierarchyView.tsx), both
 *   with the filters and `onOpen` (types.ts). Until ticket 13 the filters
 *   are START_FILTERS, and until ticket 17 `onOpen` opens nothing.
 *
 * The routes are App.tsx's: /next/board and /next/board/hierarchy, both this
 * page, so moving between them keeps its state; anything else under
 * /next/board shows the app's "This page does not exist.".
 */
import {
  createFocusOutlineStyle,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { useMatch, useNavigate } from "react-router";
import { Columns } from "../board/Columns";
import { HierarchyView } from "../board/HierarchyView";
import { START_FILTERS, type BoardView, type BoardViewProps } from "../board/types";
import { Icon } from "../shell/icons";
import { slate } from "../theme";

/** The page's title. */
const TITLE = "Board";

/** Each view's address inside /next (react-router's, under the basename). */
const VIEW_PATHS: Readonly<Record<BoardView, string>> = {
  board: "/board",
  hierarchy: "/board/hierarchy",
};

/** The toggle's buttons, in the mockup's order. */
const VIEWS: readonly { view: BoardView; label: string }[] = [
  { view: "board", label: "Board" },
  { view: "hierarchy", label: "Hierarchy" },
];

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    minWidth: 0,
  },
  // The mockup's title row: the icon, the heading and the toggle, wrapping
  // on a narrow window.
  title: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "10px 12px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
  },
  icon: { color: tokens.colorBrandForeground1 },
  // The toggle: two buttons in one outlined box, the view shown light on
  // dark text (the mockup's).
  views: {
    display: "flex",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  view: {
    height: "30px",
    padding: "0 12px",
    border: "none",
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
  viewShown: {
    backgroundColor: slate[100],
    color: slate[900],
    cursor: "default",
    ":hover": { backgroundColor: slate[100], color: slate[900] },
  },
});

/** Opens nothing yet: ticket 17 opens the item's update drawer. */
function openNothing() {}

export function BoardPage() {
  const styles = useStyles();
  const view: BoardView = useMatch(VIEW_PATHS.hierarchy) ? "hierarchy" : "board";
  const props: BoardViewProps = { filters: START_FILTERS, onOpen: openNothing };

  return (
    <div className={styles.page}>
      <div className={styles.title}>
        <Icon name="board" size={24} className={styles.icon} />
        <h1 className={styles.heading}>{TITLE}</h1>
        <ViewToggle shown={view} />
      </div>
      {view === "board" ? <Columns {...props} /> : <HierarchyView {...props} />}
    </div>
  );
}

/** Board / Hierarchy: each button goes to its view's address; the one shown is pressed. */
function ViewToggle({ shown }: { shown: BoardView }) {
  const styles = useStyles();
  const navigate = useNavigate();
  return (
    <div role="group" aria-label="View" className={styles.views}>
      {VIEWS.map(({ view, label }) => {
        const pressed = view === shown;
        return (
          <button
            key={view}
            type="button"
            aria-pressed={pressed}
            className={mergeClasses(styles.view, pressed && styles.viewShown)}
            onClick={() => {
              if (!pressed) navigate(VIEW_PATHS[view]);
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}
