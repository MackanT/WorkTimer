/**
 * The Board's Done zone (spec next-ui-build-7 D10; the mockup, Main.dc.html
 * 218–228 and its popup 371–386), a section named "Done", from GET
 * /api/board/items' `done`:
 *
 * - **With a Done column** (the column the board's done items sit in): the
 *   check, "Done" and the count, one button that opens "Recently completed",
 *   a dialog with the 10 most recently changed of them, newest first ("No
 *   completed items yet." without any). Under its title it says which board
 *   they are from, or "Showing the 10 most recently changed items" when there
 *   are more. Each row opens its item (`onOpen`) and closes the dialog; Close,
 *   Escape and a click beside it close it.
 * - **When each changed** ends its row, muted, as the mockup has it: "Today,
 *   16:20", "Yesterday, 16:20", else the day ("21 Dec 2026"). The card's
 *   `changed` is in the user's zone, so its day and time are read from the
 *   text, never as a Date in this browser's zone; today is the day in that
 *   zone (clock.ts's todayIn, /api/me's zone). No time when the copy has
 *   none.
 * - **Without one:** greyed, with "No Done column found for this board", and
 *   nothing to open.
 *
 * Columns.tsx puts it at the right of the columns, outside their sideways
 * scroll, or at a phone's width in place of a column, as the last chip's.
 *
 * **A drop target** (spec D11), when Columns.tsx gives it `drop` (a board
 * with a Done column whose cards drag): a card dropped on it moves to the
 * board's Done column, and while one is over it its dashed outline turns
 * green. Its hint then reads "Drop a card here, or click to see the recent
 * ones"; where nothing can be dropped (a tracker not connected), "Click to
 * see the recent ones". Its drop target is named "the Done zone" (Columns.tsx's
 * announcements), apart from a Done column that Incl. done shows beside it.
 */
import {
  Button,
  createFocusOutlineStyle,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../api/client";
import type { components } from "../api/schema";
import { Icon } from "../shell/icons";
import { slate } from "../theme";
import { asUtc, DAY_MS, todayIn } from "../time/clock";
import type { BoardCard } from "./Card";
import type { WorkItemRef } from "./types";

export type BoardDoneZone = components["schemas"]["BoardDoneZone"];

export const DONE_NAME = "Done";
export const DONE_HINT = "Click to see the recent ones";
export const DROP_HINT = "Drop a card here, or click to see the recent ones";
export const NO_DONE_COLUMN = "No Done column found for this board";
export const RECENTLY_COMPLETED = "Recently completed";
export const SHOWING_RECENT = "Showing the 10 most recently changed items";
export const NO_COMPLETED = "No completed items yet.";
export const TODAY = "Today";
export const YESTERDAY = "Yesterday";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The day before `day` (YYYY-MM-DD); "" for none. */
function dayBefore(day: string): string {
  const midnight = asUtc({ date: day, time: "00:00" });
  return Number.isNaN(midnight) ? "" : new Date(midnight - DAY_MS).toISOString().slice(0, 10);
}

/**
 * When a card changed, from the API's ISO time in the user's zone, as the
 * mockup words it: "Today, 16:20", "Yesterday, 16:20" or "21 Dec 2026".
 * `today` is the day in the user's zone ("" while it is not known: the day).
 */
function changedText(iso: string, today: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return iso;
  const [, year, month, day, hour, minute] = parts;
  const date = `${year}-${month}-${day}`;
  const time = `${hour}:${minute}`;
  if (today && date === today) return `${TODAY}, ${time}`;
  if (today && date === dayBefore(today)) return `${YESTERDAY}, ${time}`;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}`;
}

/** The mockup's Done zone: a green check and count while it holds items (green-400, green-800). */
const DONE_CHECK = "#4ade80";
const DONE_COUNT_GROUND = "#166534";
/** The columns' ground (the mockup's), a step below the page's slate-900. */
const ZONE_GROUND = "#0b1222";

const useStyles = makeStyles({
  zone: {
    display: "flex",
    minHeight: "260px",
    border: `2px dashed ${slate[700]}`,
    borderRadius: "8px",
    backgroundColor: ZONE_GROUND,
  },
  phone: { minHeight: "180px" },
  // A card is over it: the green of its check.
  over: { border: `2px dashed ${DONE_CHECK}` },
  open: {
    flexGrow: 1,
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "8px",
    padding: "16px 10px",
    border: "none",
    borderRadius: "6px",
    backgroundColor: "transparent",
    color: slate[100],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    textAlign: "center",
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ...createFocusOutlineStyle(),
  },
  // Greyed: muted text (still 4.5 : 1 on its ground), no hover, nothing to open.
  none: {
    cursor: "default",
    color: slate[400],
    ":hover": { backgroundColor: "transparent" },
  },
  zoneNone: { border: `2px dashed ${slate[800]}` },
  checkSome: { color: DONE_CHECK },
  checkNone: { color: slate[500] },
  checkOff: { color: slate[600] },
  name: { fontWeight: tokens.fontWeightSemibold },
  count: {
    minWidth: "24px",
    height: "20px",
    padding: "0 7px",
    boxSizing: "border-box",
    borderRadius: "10px",
    backgroundColor: slate[700],
    color: slate[100],
    fontSize: tokens.fontSizeBase200,
    lineHeight: "20px",
  },
  countSome: { backgroundColor: DONE_COUNT_GROUND },
  hint: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },

  // The popup.
  surface: { width: "540px", maxWidth: "calc(100vw - 24px)" },
  sub: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  list: {
    display: "flex",
    flexDirection: "column",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  row: {
    width: "100%",
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minHeight: "44px",
    padding: "6px 10px",
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: slate[100],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    textAlign: "left",
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ...createFocusOutlineStyle(),
  },
  dot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: "50%",
  },
  rowId: {
    flexShrink: 0,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: slate[400],
  },
  rowTitle: { flexGrow: 1, minWidth: 0, fontWeight: tokens.fontWeightSemibold },
  rowBoard: { flexShrink: 0, fontSize: tokens.fontSizeBase200, color: slate[400] },
  // The mockup's: 12px, slate-400, as the board's name.
  rowWhen: { flexShrink: 0, fontSize: tokens.fontSizeBase200, color: slate[400] },
  empty: { padding: "20px", textAlign: "center", color: slate[400] },
});

/** The Done zone as a drop target (Columns.tsx's, from @dnd-kit's useDroppable). */
export interface DoneZoneDrop {
  /** The zone's element, where a card drops. */
  ref: (node: HTMLElement | null) => void;
  /** A card is over it: the outline shows it. */
  over: boolean;
}

export interface DoneZoneProps {
  zone: BoardDoneZone;
  /** Under the popup's title: the board its items are from ("Demo Helpdesk · Story"). */
  board: string;
  /** On the combined board: each row names its board. */
  combined: boolean;
  /** A customer's colour, the rows' dots; null without one. */
  colorOf: (customerId: number) => string | null;
  onOpen: (item: WorkItemRef) => void;
  /** In place of a column (a phone's width): as wide as the screen. */
  phone?: boolean;
  /** A card can be dropped on it; none, nothing can (and the hint says only "Click…"). */
  drop?: DoneZoneDrop;
  className?: string;
}

/** The Done zone, and its "Recently completed" popup. */
export function DoneZone(props: DoneZoneProps) {
  const { zone, phone = false, drop, className } = props;
  const styles = useStyles();
  const nameId = useId();
  const countId = useId();
  const hintId = useId();
  const [open, setOpen] = useState(false);
  const zoneClass = mergeClasses(styles.zone, phone && styles.phone, className);

  if (zone.column === null) {
    return (
      <section aria-label={DONE_NAME} className={mergeClasses(zoneClass, styles.zoneNone)}>
        <div className={mergeClasses(styles.open, styles.none)}>
          <Icon name="check" size={28} strokeWidth={2} className={styles.checkOff} />
          <span className={styles.name}>{DONE_NAME}</span>
          <span className={styles.hint}>{NO_DONE_COLUMN}</span>
        </div>
      </section>
    );
  }

  const some = zone.count > 0;
  return (
    <section
      ref={drop?.ref}
      aria-label={DONE_NAME}
      className={mergeClasses(zoneClass, drop?.over && styles.over)}
    >
      <button
        type="button"
        className={styles.open}
        aria-labelledby={`${nameId} ${countId}`}
        aria-describedby={hintId}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon
          name="check"
          size={28}
          strokeWidth={2}
          className={some ? styles.checkSome : styles.checkNone}
        />
        <span id={nameId} className={styles.name}>
          {DONE_NAME}
        </span>
        <span id={countId} className={mergeClasses(styles.count, some && styles.countSome)}>
          {zone.count}
        </span>
        <span id={hintId} className={styles.hint}>
          {drop ? DROP_HINT : DONE_HINT}
        </span>
      </button>
      {open && <RecentlyCompleted {...props} onClose={() => setOpen(false)} />}
    </section>
  );
}

/** "Recently completed": the zone's most recently changed items, each opening its own. */
function RecentlyCompleted({
  zone,
  board,
  combined,
  colorOf,
  onOpen,
  onClose,
}: DoneZoneProps & { onClose: () => void }) {
  const styles = useStyles();
  // The page has asked already (useBoard): the day in the user's zone, for Today and Yesterday.
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const today = todayIn(me.data?.timezone);
  const { recent } = zone;
  const sub = zone.count > recent.length ? SHOWING_RECENT : board;
  const openItem = (card: BoardCard) => {
    onClose();
    onOpen({ customerId: card.customer_id, id: card.id });
  };
  return (
    <Dialog open modalType="modal" onOpenChange={(_, data) => !data.open && onClose()}>
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>{RECENTLY_COMPLETED}</DialogTitle>
          <DialogContent>
            <p className={styles.sub}>{sub}</p>
            {recent.length === 0 ? (
              <p className={styles.empty}>{NO_COMPLETED}</p>
            ) : (
              <ul className={styles.list}>
                {recent.map((card) => {
                  const color = colorOf(card.customer_id);
                  return (
                    <li key={`${card.customer_id}-${card.id}`}>
                      <button type="button" className={styles.row} onClick={() => openItem(card)}>
                        {color && (
                          <span
                            data-dot=""
                            className={styles.dot}
                            style={{ backgroundColor: color }}
                          />
                        )}
                        <span className={styles.rowId}>#{card.id}</span>
                        <span className={styles.rowTitle}>{card.title}</span>
                        {combined && <span className={styles.rowBoard}>{card.board}</span>}
                        {card.changed && (
                          <time dateTime={card.changed} className={styles.rowWhen}>
                            {changedText(card.changed, today)}
                          </time>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </DialogContent>
          <DialogActions>
            <Button appearance="secondary" onClick={onClose}>
              Close
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
