/**
 * The Board page's toolbar (spec next-ui-build-7 D9; decision 56's Q11, Q12,
 * Q18, Q19; the mockup, Main.dc.html 90–153), as useBoard.ts sets it:
 *
 * - **SyncLine**, at the end of the title row: "Synced at HH:MM", the last
 *   sync's time (incremental or full, whichever ended last) as the API gives
 *   it, in the user's zone; and Sync now. While a sync runs, whoever started
 *   it, both read "Syncing…" and the button is disabled, as it is until the
 *   trackers are ready.
 * - **AddWorkItemButton**, after it (spec next-ui-build-8 D12, ticket 13;
 *   decision 57's Q1, Q4; the mockup, Main.dc.html 106, 857–876), while there
 *   is a board to show: "Add work item", which opens the add form with the
 *   tab's customer, its tracker project and the type shown (the type chips',
 *   also in the Hierarchy); on the combined board with no customer (Customer
 *   empty and required), unless every tab is one customer's, the user's one
 *   tracker customer, which it presets then (no project or type). On the
 *   Hierarchy with an item focused it reads "Add under #<id>": that item the
 *   parent, the level below it the type (HierarchyView.tsx's `onAddUnder`).
 *   None while the tab's tracker is not connected (its banner explains), nor
 *   on a combined board none of whose trackers is.
 * - **BoardNotice**, instead of the toolbar while there is no board to show:
 *   "Connecting to your trackers…", the first sync's "Syncing…" with nothing
 *   cached, or "No customers with tracker data available." (NiceGUI's text)
 *   with a link to Settings › Trackers.
 * - **BoardToolbar:**
 *   - the tabs, a tablist named "Board", each with its customer's colour dot,
 *     scrolling sideways when they don't fit (a phone). A tab whose tracker
 *     is down says "Not connected", and shows the mockup's banner under the
 *     tabs, its last sync ("21 Dec 2026, 09:12", the user's zone) left out
 *     when there is none. With one board its name shows instead of tabs.
 *     Combined hides both: the combined board is every tab's;
 *   - the filters, in the Board view only (the Hierarchy has its own, ticket
 *     16): the type chips (a group named "Type", the tab's types) or, when
 *     Combined, the level chips ("Level"); the search; "Incl. done", shown
 *     only with a search; and Combined.
 */
import {
  Button,
  Checkbox,
  createFocusOutlineStyle,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  Tab,
  TabList,
  tokens,
} from "@fluentui/react-components";
import { Link } from "react-router";
import { Icon } from "../shell/icons";
import { slate } from "../theme";
import type { NewItem } from "./Card";
import type { BoardFilters, BoardView } from "./types";
import type { BoardTab, SyncNow, SyncStatus } from "./useBoard";

export const SYNC_NOW = "Sync now";
export const SYNCING = "Syncing…";
export const SYNCED_AT = "Synced at";
export const CONNECTING = "Connecting to your trackers…";
export const CONNECTING_NOTE =
  "Your work items show here once WorkTimer has connected and the first sync is done.";
export const FIRST_SYNC_NOTE =
  "Your work items show here once the first sync with your tracker is done.";
export const NO_BOARDS = "No customers with tracker data available.";
export const TRACKER_SETTINGS = "Settings › Trackers";
/** Settings › Trackers in the new app (react-router's, under /next). */
export const TRACKER_SETTINGS_PATH = "/settings/trackers";
export const TABS_LABEL = "Board";
export const NOT_CONNECTED = "Not connected";
export const TYPE_LABEL = "Type";
export const LEVEL_LABEL = "Level";
export const SEARCH_LABEL = "Search the board";
export const SEARCH_PLACEHOLDER = "Title, #id, assignee, parent…";
export const INCL_DONE = "Incl. done";
export const COMBINED = "Combined";
export const ADD_WORK_ITEM = "Add work item";

/** The mockup's "Not connected" on a tab (Tailwind's orange-300). */
const NOT_CONNECTED_COLOUR = "#fdba74";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The wall clock of an API time in the user's zone ("2026-12-21T09:12:00+01:00"). */
function wallClock(iso: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return null;
  const [, year, month, day, hour, minute] = parts;
  return { year, month: Number(month), day: Number(day), time: `${hour}:${minute}` };
}

/** "Synced at 15:40": the time of day only, as the mockup has it. */
function syncedText(iso: string): string {
  return `${SYNCED_AT} ${wallClock(iso)?.time ?? iso}`;
}

/** A tab's last sync as the banner words it: "21 Dec 2026, 09:12". */
function lastSyncText(iso: string): string {
  const clock = wallClock(iso);
  if (!clock) return iso;
  return `${clock.day} ${MONTHS[clock.month - 1]} ${clock.year}, ${clock.time}`;
}

/** "Add under #207": the focused Hierarchy's add. */
function addUnderText(parent: number): string {
  return `Add under #${parent}`;
}

/** The last sync that ended, incremental or full; null for none since the trackers connected. */
function lastSync(status: SyncStatus | undefined): string | null {
  const times = [status?.last_sync ?? null, status?.last_full_sync ?? null].filter(
    (time): time is string => time !== null,
  );
  if (!times.length) return null;
  return times.reduce((latest, time) => (Date.parse(time) > Date.parse(latest) ? time : latest));
}

const useStyles = makeStyles({
  // The title row's end: the sync time and Sync now, wrapping as one.
  sync: {
    display: "flex",
    alignItems: "center",
    gap: "8px 12px",
  },
  synced: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
    whiteSpace: "nowrap",
  },
  spin: {
    animationName: { to: { transform: "rotate(360deg)" } },
    animationDuration: "1s",
    animationTimingFunction: "linear",
    animationIterationCount: "infinite",
    "@media (prefers-reduced-motion: reduce)": { animationName: "none" },
  },

  // The states: centred under the title row.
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

  // The tabs: one line, scrolling sideways when they don't fit.
  tabs: {
    flexWrap: "nowrap",
    overflowX: "auto",
    maxWidth: "100%",
    borderBottom: `${tokens.strokeWidthThin} solid ${slate[800]}`,
  },
  tab: { flexShrink: 0 },
  tabInner: {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    whiteSpace: "nowrap",
  },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  notConnected: {
    fontSize: tokens.fontSizeBase100,
    fontWeight: tokens.fontWeightSemibold,
    color: NOT_CONNECTED_COLOUR,
  },
  oneBoard: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    margin: 0,
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightSemibold,
  },

  // The filters: the chips, the search and the two boxes, wrapping.
  filters: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 14px",
    minWidth: 0,
  },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
  },
  eyebrow: {
    marginRight: "2px",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: slate[400],
  },
  chip: {
    height: "28px",
    padding: "0 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: "14px",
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
  search: {
    flexGrow: 1,
    flexShrink: 1,
    flexBasis: "220px",
    maxWidth: "340px",
    minWidth: 0,
  },
  searchIcon: { color: slate[400] },
});

// ── The sync line ───────────────────────────────────────────────────────────

export interface SyncLineProps {
  /** GET /api/tracker/sync's last answer; none yet. */
  status: SyncStatus | undefined;
  sync: SyncNow;
}

/** "Synced at HH:MM" and Sync now; "Syncing…" while a sync runs. */
export function SyncLine({ status, sync }: SyncLineProps) {
  const styles = useStyles();
  const last = lastSync(status);
  return (
    <div className={styles.sync}>
      {sync.busy ? (
        <span className={styles.synced}>{SYNCING}</span>
      ) : (
        last !== null && (
          <time dateTime={last} className={styles.synced}>
            {syncedText(last)}
          </time>
        )
      )}
      <Button
        appearance="outline"
        disabled={!sync.ready}
        icon={<Icon name="sync" size={16} className={sync.busy ? styles.spin : undefined} />}
        onClick={sync.start}
      >
        {sync.busy ? SYNCING : SYNC_NOW}
      </Button>
    </div>
  );
}

// ── Add work item ───────────────────────────────────────────────────────────

export interface AddWorkItemButtonProps {
  view: BoardView;
  /** GET /api/board's tabs. */
  tabs: readonly BoardTab[];
  /** The tab shown. */
  tab: BoardTab;
  /** What the views show: the tab's type, and whether Combined applies. */
  filters: BoardFilters;
  /**
   * The Hierarchy's focused item, as the add under it (HierarchyView.tsx's
   * `onAddUnder`); null without one. Only the Hierarchy's counts.
   */
  under: NewItem | null;
  /** Open the add form with these presets. */
  onAdd: (item: NewItem) => void;
}

/** What the toolbar's add presets; null where it shows not (no connected tracker to add to). */
function toolbarAdd({ view, tabs, tab, filters, under }: AddWorkItemButtonProps): NewItem | null {
  if (filters.combined) {
    if (!tabs.some((each) => each.connected)) return null;
    // The user's one tracker customer is preset; with several, Customer starts empty.
    const customers = new Set(tabs.map((each) => each.customer_id));
    return customers.size === 1 ? { customerId: tab.customer_id } : {};
  }
  if (!tab.connected) return null;
  if (view === "hierarchy" && under !== null) return under;
  return {
    customerId: tab.customer_id,
    project: tab.project ?? undefined,
    type: filters.type ?? undefined,
  };
}

/** Add work item, or "Add under #<id>" on a focused Hierarchy; none for a tracker not connected. */
export function AddWorkItemButton(props: AddWorkItemButtonProps) {
  const item = toolbarAdd(props);
  if (item === null) return null;
  return (
    <Button
      appearance="primary"
      icon={<Icon name="plus" size={16} strokeWidth={2} />}
      onClick={() => props.onAdd(item)}
    >
      {item.parent === undefined ? ADD_WORK_ITEM : addUnderText(item.parent)}
    </Button>
  );
}

// ── The states ──────────────────────────────────────────────────────────────

/** Why there is no board to show. */
export type BoardNoticeKind = "connecting" | "syncing" | "none";

/** Connecting, the first sync, or no board at all. */
export function BoardNotice({ kind }: { kind: BoardNoticeKind }) {
  const styles = useStyles();
  if (kind === "none") {
    return (
      <div className={styles.notice}>
        <Icon name="board" size={28} className={styles.noticeIcon} />
        <p className={styles.noticeTitle}>{NO_BOARDS}</p>
        <Link to={TRACKER_SETTINGS_PATH} className={styles.link}>
          {TRACKER_SETTINGS}
        </Link>
      </div>
    );
  }
  const connecting = kind === "connecting";
  return (
    <div role="status" className={styles.notice}>
      <Spinner size="small" />
      <p className={styles.noticeTitle}>{connecting ? CONNECTING : SYNCING}</p>
      <p className={styles.noticeText}>{connecting ? CONNECTING_NOTE : FIRST_SYNC_NOTE}</p>
    </div>
  );
}

// ── The toolbar ─────────────────────────────────────────────────────────────

export interface BoardToolbarProps {
  view: BoardView;
  /** GET /api/board's tabs. */
  tabs: readonly BoardTab[];
  /** The combined board's levels, root → leaf. */
  levels: readonly string[];
  /** The tab shown. */
  tab: BoardTab;
  /** What the views show: the chosen type and level, and whether Combined applies. */
  filters: BoardFilters;
  /** The search as typed. */
  search: string;
  /** Incl. done, ticked or not. */
  inclDone: boolean;
  onTab: (key: string) => void;
  onType: (type: string) => void;
  onLevel: (level: string) => void;
  onSearch: (text: string) => void;
  onInclDone: (on: boolean) => void;
  onCombined: (on: boolean) => void;
}

/** The tabs (or the one board's name), the not-connected banner and the filters. */
export function BoardToolbar(props: BoardToolbarProps) {
  const { view, tabs, tab, filters } = props;
  const styles = useStyles();
  const perTab = !filters.combined;
  return (
    <>
      {perTab &&
        (tabs.length > 1 ? (
          <TabList
            className={styles.tabs}
            selectedValue={tab.key}
            onTabSelect={(_, data) => props.onTab(String(data.value))}
            aria-label={TABS_LABEL}
          >
            {tabs.map((each) => (
              <Tab key={each.key} value={each.key} className={styles.tab}>
                <TabName tab={each} />
              </Tab>
            ))}
          </TabList>
        ) : (
          <p className={styles.oneBoard}>
            <TabName tab={tab} />
          </p>
        ))}
      {perTab && !tab.connected && <NotConnectedBanner tab={tab} />}
      {view === "board" && <Filters {...props} />}
    </>
  );
}

/** A tab's dot, its label, and "Not connected" while its tracker is down. */
function TabName({ tab }: { tab: BoardTab }) {
  const styles = useStyles();
  return (
    <span className={styles.tabInner}>
      {tab.color && (
        <span data-dot="" className={styles.dot} style={{ backgroundColor: tab.color }} />
      )}
      {tab.label}
      {/* A space, for the tab's name ("Demo Helpdesk Not connected"); the gap draws it. */}
      {!tab.connected && " "}
      {!tab.connected && <span className={styles.notConnected}>{NOT_CONNECTED}</span>}
    </span>
  );
}

/** The mockup's banner over a tab whose tracker is down. */
function NotConnectedBanner({ tab }: { tab: BoardTab }) {
  const styles = useStyles();
  const since = tab.last_sync === null ? "" : ` from its last sync, ${lastSyncText(tab.last_sync)}`;
  return (
    <MessageBar intent="warning" layout="multiline">
      <MessageBarBody>
        <strong>Not connected to {tab.tracker ?? "its tracker"}.</strong> These are the items
        {since}. Moves and saves are refused until it connects again: check its token under{" "}
        <Link to={TRACKER_SETTINGS_PATH} className={styles.link}>
          {TRACKER_SETTINGS}
        </Link>
        .
      </MessageBarBody>
    </MessageBar>
  );
}

/** The type or level chips, the search, Incl. done (with a search) and Combined. */
function Filters(props: BoardToolbarProps) {
  const { tab, levels, filters, search, inclDone } = props;
  const styles = useStyles();
  const combined = filters.combined;
  const label = combined ? LEVEL_LABEL : TYPE_LABEL;
  const chips = combined ? levels : tab.types;
  const chosen = combined ? filters.level : filters.type;
  const choose = combined ? props.onLevel : props.onType;
  return (
    <div className={styles.filters}>
      <div role="group" aria-label={label} className={styles.chips}>
        <span aria-hidden="true" className={styles.eyebrow}>
          {label}
        </span>
        {chips.map((chip) => {
          const pressed = chip === chosen;
          return (
            <button
              key={chip}
              type="button"
              aria-pressed={pressed}
              className={mergeClasses(styles.chip, pressed && styles.chipChosen)}
              onClick={() => {
                if (!pressed) choose(chip);
              }}
            >
              {chip}
            </button>
          );
        })}
      </div>
      <Input
        className={styles.search}
        type="search"
        aria-label={SEARCH_LABEL}
        placeholder={SEARCH_PLACEHOLDER}
        contentBefore={<Icon name="search" size={16} className={styles.searchIcon} />}
        value={search}
        onChange={(_, data) => props.onSearch(data.value)}
      />
      {search.trim() !== "" && (
        <Checkbox
          label={INCL_DONE}
          checked={inclDone}
          onChange={(_, data) => props.onInclDone(data.checked === true)}
        />
      )}
      <Checkbox
        label={COMBINED}
        checked={combined}
        onChange={(_, data) => props.onCombined(data.checked === true)}
      />
    </div>
  );
}
