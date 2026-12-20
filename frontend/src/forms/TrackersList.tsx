/**
 * The Trackers drawer's list (spec next-ui-build-3, ticket 06; decision 39;
 * C7, C11; the mockup's), 480 px: opened from the customer form's TRACKER
 * section ("Manage trackers"), with the back arrow to it.
 *
 * Each of the user's trackers (GET /api/trackers) on a row: its name; its
 * type, address and how many of the user's customers use it; and when its
 * token expires, amber within 30 days and red within 7 days or once expired
 * (the levels of NiceGUI's token_expiry_level, counted on the user's
 * calendar, /api/me's zone), else grey, or "No expiry date". A row opens its
 * tracker form, and "Add tracker" in the footer an empty one; without
 * trackers the list says so. The Demo tracker (development and tests only,
 * C7) is listed with the type "Demo" and no address.
 *
 * Closing it while the customer form behind it has unsaved edits asks first
 * (`closeAsks`, decision 30): "Discard your changes?" in the footer.
 */
import {
  Button,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { todayIn } from "../time/clock";
import { AMBER } from "../theme";
import {
  DISCARD,
  DISCARD_TITLE,
  FormDrawer,
  KEEP_EDITING,
  type Confirmation,
} from "./FormDrawer";
import { NO_TRACKERS } from "./TrackerFields";

type Tracker = components["schemas"]["Tracker"];
type TrackerType = Tracker["type"];

export const LIST_TITLE = "Trackers";
export const LIST_SUB = "Azure DevOps and Jira sign-ins";
export const LIST_INTRO =
  "A tracker is a sign-in to Azure DevOps or Jira. " +
  "Customers use one to store time and to show their boards.";
export const ADD_TRACKER = "Add tracker";
export const NO_EXPIRY = "No expiry date";

/** How a tracker's type reads: its row, and the form on Update. */
const TYPE_NAMES: Record<TrackerType, string> = {
  devops: "Azure DevOps",
  jira: "Jira",
  demo: "Demo",
};

/** The type's badge on a row: its letters and colour. */
const BADGES: Record<TrackerType, { text: string; color: string }> = {
  devops: { text: "DO", color: "#38bdf8" },
  jira: { text: "JI", color: "#93c5fd" },
  demo: { text: "DE", color: "#a3e635" },
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const DAY_MS = 24 * 60 * 60 * 1000;

/** "2026-11-05" → "5 Nov 2026". */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/** Whole days from `today` to `day`, both YYYY-MM-DD; negative once it has passed. */
function daysFrom(today: string, day: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
}

/**
 * How near a token's expiry is, as NiceGUI's token_expiry_level judges it:
 * expired (past), critical (7 days or fewer), warning (30 or fewer), ok.
 */
type ExpiryLevel = "expired" | "critical" | "warning" | "ok";

function expiryLevel(days: number): ExpiryLevel {
  if (days < 0) return "expired";
  if (days <= 7) return "critical";
  if (days <= 30) return "warning";
  return "ok";
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** A row's expiry line and its level; no level without a date or before today is known. */
function expiry(
  expires: string | null,
  today: string,
): { text: string; level: ExpiryLevel | null } {
  if (!expires) return { text: NO_EXPIRY, level: null };
  if (!today) return { text: `Token expires ${dayText(expires)}`, level: null };
  const days = daysFrom(today, expires);
  const level = expiryLevel(days);
  if (level === "expired") return { text: `Token expired ${dayText(expires)}`, level };
  if (level === "ok") return { text: `Token expires ${dayText(expires)}`, level };
  const when = days === 0 ? "today" : `in ${plural(days, "day", "days")}`;
  return { text: `Token expires ${when} (${dayText(expires)})`, level };
}

/** A row's second line: "Azure DevOps · my-organisation · 2 customers". */
function whereText(tracker: Tracker): string {
  const customers = tracker.customers.length;
  return [
    TYPE_NAMES[tracker.type],
    // The Demo tracker reads no address.
    tracker.type === "demo" ? null : tracker.address,
    customers ? plural(customers, "customer", "customers") : "no customers",
  ]
    .filter(Boolean)
    .join(" · ");
}

const useStyles = makeStyles({
  intro: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    color: tokens.colorNeutralForeground2,
  },
  empty: {
    padding: "16px",
    border: `${tokens.strokeWidthThin} dashed ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground2,
  },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "12px",
    width: "100%",
    padding: "10px 8px 10px 12px",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground2,
    color: tokens.colorNeutralForeground1,
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    textAlign: "start",
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "1px",
    },
  },
  badge: {
    flexShrink: 0,
    width: "34px",
    height: "34px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralBackground2,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightBold,
  },
  text: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
  },
  name: {
    fontWeight: tokens.fontWeightSemibold,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  where: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  expiry: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  amber: { color: AMBER },
  red: { color: tokens.colorPaletteRedForeground1 },
  chevron: { flexShrink: 0, color: tokens.colorNeutralForeground3 },
  count: {
    flexGrow: 1,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
});

/** One tracker's row: the button that opens its form. */
function TrackerRow({
  tracker,
  today,
  onOpen,
}: {
  tracker: Tracker;
  today: string;
  onOpen: () => void;
}) {
  const styles = useStyles();
  const nameId = useId();
  const detailsId = useId();
  const badge = BADGES[tracker.type];
  const { text, level } = expiry(tracker.token_expires, today);
  const red = level === "expired" || level === "critical";
  const warns = red || level === "warning";
  return (
    <li>
      <button
        type="button"
        className={styles.row}
        aria-labelledby={nameId}
        aria-describedby={detailsId}
        onClick={onOpen}
      >
        <span className={styles.badge} style={{ backgroundColor: badge.color }} aria-hidden="true">
          {badge.text}
        </span>
        <span className={styles.text}>
          <span id={nameId} className={styles.name} title={tracker.name}>
            {tracker.name}
          </span>
          <span id={detailsId} className={styles.text}>
            <span className={styles.where}>{whereText(tracker)}</span>
            <span
              className={mergeClasses(styles.expiry, red ? styles.red : warns && styles.amber)}
              data-level={level ?? "none"}
            >
              {warns && <Icon name="warn" size={14} strokeWidth={2} />}
              {text}
            </span>
          </span>
        </span>
        <Icon name="chevron" size={18} className={styles.chevron} />
      </button>
    </li>
  );
}

export interface TrackersListProps {
  onClose: () => void;
  /** Opened from another form (the customer form): its back arrow returns there. */
  onBack?: () => void;
  /** The back arrow's name, "Back" unless said. */
  backLabel?: string;
  /** A form behind it has unsaved edits: closing asks "Discard your changes?" first. */
  closeAsks?: boolean;
  /** A row: Update tracker for it. */
  onOpen: (tracker: Tracker) => void;
  /** "Add tracker": an empty tracker form. */
  onAdd: () => void;
}

export function TrackersList({
  onClose,
  onBack,
  backLabel,
  closeAsks = false,
  onOpen,
  onAdd,
}: TrackersListProps) {
  const styles = useStyles();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const trackers = useQuery({
    queryKey: ["trackers"],
    queryFn: ({ signal }) => api.get("/api/trackers", { signal }),
  });
  const today = todayIn(me.data?.timezone);
  const listed = trackers.data?.trackers;
  // Closing with the customer form's edits behind it: the question waits for an answer.
  const [askingClose, setAskingClose] = useState(false);
  const close = () => (closeAsks ? setAskingClose(true) : onClose());
  const closeQuestion: Confirmation | null = askingClose
    ? {
        title: DISCARD_TITLE,
        cancelLabel: KEEP_EDITING,
        confirmLabel: DISCARD,
        danger: true,
        onCancel: () => setAskingClose(false),
        onConfirm: onClose,
      }
    : null;

  const loadFailure = [trackers, me].find(
    (query) => query.isError && !(query.error instanceof SignedOutError),
  );

  return (
    <FormDrawer
      title={LIST_TITLE}
      sub={LIST_SUB}
      width={480}
      dirty={false}
      onClose={close}
      onBack={onBack}
      backLabel={backLabel}
      confirmation={closeQuestion}
      footer={
        <>
          {listed && (
            <span className={styles.count}>{plural(listed.length, "tracker", "trackers")}</span>
          )}
          <Button appearance="primary" onClick={onAdd}>
            {ADD_TRACKER}
          </Button>
        </>
      }
    >
      <div className={styles.intro}>{LIST_INTRO}</div>
      {trackers.isPending && <Spinner size="tiny" label="Loading…" />}
      {listed?.length === 0 && <div className={styles.empty}>{NO_TRACKERS}</div>}
      {listed && listed.length > 0 && (
        <ul className={styles.list} aria-label={LIST_TITLE}>
          {listed.map((tracker) => (
            <TrackerRow
              key={tracker.name}
              tracker={tracker}
              today={today}
              onOpen={() => onOpen(tracker)}
            />
          ))}
        </ul>
      )}
      {loadFailure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(loadFailure.error)}</MessageBarBody>
        </MessageBar>
      )}
    </FormDrawer>
  );
}
