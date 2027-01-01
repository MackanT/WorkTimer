/**
 * The Board at /next/board and its Hierarchy at /next/board/hierarchy (spec
 * next-ui-build-7 D9; decision 56's Q5, Q11, Q12, Q18, Q19; the mockup,
 * Main.dc.html 90–153): one page, whose view follows the address. The rail's
 * one Board entry opens it.
 *
 * - The title row: the board icon, "Board", the Board / Hierarchy toggle (a
 *   group named "View", each button with the mockup's icon), which goes to
 *   the other view's address and marks the one shown (aria-pressed), and at
 *   its end the sync line with Sync now (BoardToolbar.tsx's SyncLine) and,
 *   while there is a board to show, Add work item ("Add under #<id>" on a
 *   focused Hierarchy; BoardToolbar.tsx's AddWorkItemButton, spec
 *   next-ui-build-8 D12, ticket 13).
 * - Under it, once the tabs are known (useBoard.ts): the toolbar, or instead
 *   "Connecting to your trackers…", the first sync's "Syncing…", that there
 *   is no board, or, when the trackers' last start did not connect
 *   (`not_connected`, spec D17's Q31), "Could not connect to your trackers.
 *   Check their tokens under Settings › Trackers." with Try again, which
 *   starts them again at once: POST /api/tracker/connect ends the server's
 *   pause after that start and answers the state then, `connecting`
 *   (useBoard.ts's useTryAgain; D17's Q35), and the page follows it to the
 *   board, or to the message again. The page also asks every 5 s meanwhile,
 *   as while they connect, so it connects by itself once the server's pause
 *   is over. The views show nothing then (no tab).
 * - The view: the columns (Columns.tsx) or the tree (HierarchyView.tsx),
 *   always there, both with the filters (types.ts; their tab is null while
 *   there is none to show) and `onOpen`: a card's title, a child, a Done-popup
 *   row or a tree row opens the item's update drawer (forms/WorkItemForm.tsx,
 *   ticket 17) in the shell's FormHost, through the page's FormOpener. Its
 *   `onAdd` opens the add form there (forms/AddWorkItemForm.tsx) with a new
 *   item's presets: a card's ＋ and its ⋮ menu's Add <type>, the Hierarchy's
 *   "＋ Task"; the toolbar's Add work item does too. The Hierarchy tells the
 *   page its focused item's add (`onAddUnder`), which the toolbar's button
 *   then is.
 *
 * The view shown is remembered per user (prefs.ts): /next/board, arrived at
 * from elsewhere (the rail, a link, a reload), goes on to the Hierarchy when
 * that was the view last shown. Moving between the views in the page, Back
 * included, stays where the address says.
 *
 * The routes are App.tsx's: /next/board and /next/board/hierarchy, both this
 * page, so moving between them keeps its state; anything else under
 * /next/board shows the app's "This page does not exist.".
 */
import {
  Button,
  createFocusOutlineStyle,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useMatch, useNavigate } from "react-router";
import { api, errorMessage } from "../api/client";
import { SignedOutError } from "../api/session";
import {
  AddWorkItemButton,
  BoardNotice,
  BoardToolbar,
  SyncLine,
  TRACKER_SETTINGS,
  TRACKER_SETTINGS_PATH,
  type BoardNoticeKind,
} from "../board/BoardToolbar";
import type { NewItem } from "../board/Card";
import { Columns } from "../board/Columns";
import { HierarchyView } from "../board/HierarchyView";
import { readPrefs, rememberPref } from "../board/prefs";
import type { BoardView, BoardViewProps } from "../board/types";
import { useBoard, type Board } from "../board/useBoard";
import { FormOpener, type OpenForm } from "../forms/FormHost";
import { Icon, type IconName } from "../shell/icons";
import { slate } from "../theme";

/** The page's title. */
const TITLE = "Board";

/** The trackers' last start did not connect (`not_connected`). */
export const COULD_NOT_CONNECT = "Could not connect to your trackers.";
export const CHECK_TOKENS = "Check their tokens under";
export const TRY_AGAIN = "Try again";

/** Each view's address inside /next (react-router's, under the basename). */
const VIEW_PATHS: Readonly<Record<BoardView, string>> = {
  board: "/board",
  hierarchy: "/board/hierarchy",
};

/** The toggle's buttons, in the mockup's order, with its icons. */
const VIEWS: readonly { view: BoardView; label: string; icon: IconName }[] = [
  { view: "board", label: "Board", icon: "board" },
  { view: "hierarchy", label: "Hierarchy", icon: "tree" },
];

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    minWidth: 0,
  },
  // The mockup's title row: the icon, the heading, the toggle and, at its
  // end, the sync line, wrapping on a narrow window.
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
  spacer: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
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
    display: "flex",
    alignItems: "center",
    gap: "6px",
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
  loading: { justifyContent: "flex-start" },
  // The not-connected notice, as BoardToolbar's: centred under the title row.
  notice: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "10px",
    padding: "72px 16px",
    textAlign: "center",
  },
  noticeIcon: { color: slate[400] },
  noticeTitle: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  noticeText: { margin: 0, maxWidth: "440px", color: slate[400] },
  link: {
    color: tokens.colorBrandForegroundLink,
    fontWeight: tokens.fontWeightSemibold,
    textDecorationLine: "underline",
    textUnderlineOffset: "2px",
    borderRadius: tokens.borderRadiusSmall,
    ":hover": { color: tokens.colorBrandForegroundLinkHover },
    ...createFocusOutlineStyle(),
  },
});

/** Opens the add form with a new item's presets. */
function adder(openForm: OpenForm) {
  return (item: NewItem) => openForm({ kind: "addWorkItem", ...item });
}

export function BoardPage() {
  const styles = useStyles();
  const view: BoardView = useMatch(VIEW_PATHS.hierarchy) ? "hierarchy" : "board";
  useRememberedView(view);
  const board = useBoard(view);
  // The Hierarchy's focused item, as the add under it (none while the Board is shown).
  const [under, setUnder] = useState<NewItem | null>(null);

  return (
    <div className={styles.page}>
      <div className={styles.title}>
        <Icon name="board" size={24} className={styles.icon} />
        <h1 className={styles.heading}>{TITLE}</h1>
        <ViewToggle shown={view} />
        <div className={styles.spacer} />
        <SyncLine status={board.status} sync={board.sync} />
        <AddButton view={view} board={board} under={view === "hierarchy" ? under : null} />
      </div>
      <Toolbar view={view} board={board} />
      <FormOpener>
        {(openForm) => {
          // The item's update drawer, by its customer and id; the add form, by a new item's presets.
          const props: BoardViewProps = {
            filters: board.filters,
            onOpen: (item) => openForm({ kind: "workItem", ...item }),
          };
          const onAdd = adder(openForm);
          return view === "board" ? (
            <Columns {...props} onAdd={onAdd} />
          ) : (
            <HierarchyView {...props} onAdd={onAdd} onAddUnder={setUnder} />
          );
        }}
      </FormOpener>
    </div>
  );
}

/**
 * Remembers the view shown, per user; on arriving at /next/board, goes on to
 * the Hierarchy when that was the view last shown. Only on arriving: once the
 * page is open the address decides, so the toggle and Back stay where they go.
 */
function useRememberedView(view: BoardView) {
  const navigate = useNavigate();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const userKey = me.data?.user_key;
  const arriving = useRef(true);
  useEffect(() => {
    if (userKey === undefined) return;
    if (arriving.current) {
      arriving.current = false;
      if (view === "board" && readPrefs(userKey).view === "hierarchy") {
        navigate(VIEW_PATHS.hierarchy, { replace: true });
        return;
      }
    }
    rememberPref(userKey, "view", view);
  }, [userKey, view, navigate]);
}

/** The toolbar once there is a board, or why there is none yet. */
function Toolbar({ view, board }: { view: BoardView; board: Board }) {
  const styles = useStyles();
  const { tabs, tab } = board;
  const data = tabs.data;
  if (data === undefined && tabs.error instanceof SignedOutError) return null; // its banner says so
  if (data === undefined && tabs.isError) return <LoadError error={tabs.error} />;
  if (data === undefined || board.loading) {
    return <Spinner size="tiny" label="Loading…" className={styles.loading} />;
  }
  if (data.state === "not_connected") return <NotConnected onRetry={board.retry} />;
  const notice: BoardNoticeKind | null =
    data.state === "connecting" ? "connecting" : data.syncing ? "syncing" : null;
  if (notice !== null) return <BoardNotice kind={notice} />;
  if (tab === null) return <BoardNotice kind="none" />;
  return (
    <BoardToolbar
      view={view}
      tabs={data.tabs}
      levels={data.combined_levels}
      tab={tab}
      filters={board.filters}
      search={board.search}
      inclDone={board.inclDone}
      onTab={board.chooseTab}
      onType={board.chooseType}
      onLevel={board.chooseLevel}
      onSearch={board.setSearch}
      onInclDone={board.setInclDone}
      onCombined={board.setCombined}
    />
  );
}

/** The board to show, or null while there is none (Toolbar's notices say why). */
function boardShown(board: Board) {
  const data = board.tabs.data;
  if (data === undefined || board.loading || data.state !== "ready" || data.syncing) return null;
  return board.tab === null ? null : { tabs: data.tabs, tab: board.tab };
}

interface AddButtonProps {
  view: BoardView;
  board: Board;
  /** The Hierarchy's focused item, as the add under it; null without one. */
  under: NewItem | null;
}

/** Add work item at the title row's end, while there is a board to show. */
function AddButton({ view, board, under }: AddButtonProps) {
  const shown = boardShown(board);
  if (shown === null) return null;
  return (
    <FormOpener>
      {(openForm) => (
        <AddWorkItemButton
          view={view}
          tabs={shown.tabs}
          tab={shown.tab}
          filters={board.filters}
          under={under}
          onAdd={adder(openForm)}
        />
      )}
    </FormOpener>
  );
}

/** The trackers' last start did not connect: what to check, and Try again. */
function NotConnected({ onRetry }: { onRetry: () => void }) {
  const styles = useStyles();
  return (
    <div role="status" className={styles.notice}>
      <Icon name="warn" size={28} className={styles.noticeIcon} />
      <p className={styles.noticeTitle}>{COULD_NOT_CONNECT}</p>
      <p className={styles.noticeText}>
        {CHECK_TOKENS}{" "}
        <Link to={TRACKER_SETTINGS_PATH} className={styles.link}>
          {TRACKER_SETTINGS}
        </Link>
        .
      </p>
      <Button appearance="outline" onClick={onRetry}>
        {TRY_AGAIN}
      </Button>
    </div>
  );
}

function LoadError({ error }: { error: unknown }) {
  return (
    <MessageBar intent="error">
      <MessageBarBody>{errorMessage(error)}</MessageBarBody>
    </MessageBar>
  );
}

/** Board / Hierarchy: each button goes to its view's address; the one shown is pressed. */
function ViewToggle({ shown }: { shown: BoardView }) {
  const styles = useStyles();
  const navigate = useNavigate();
  return (
    <div role="group" aria-label="View" className={styles.views}>
      {VIEWS.map(({ view, label, icon }) => {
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
            <Icon name={icon} size={16} />
            {label}
          </button>
        );
      })}
    </div>
  );
}
