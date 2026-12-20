/**
 * The token warning (spec next-ui-build-3, ticket 07; decision 41; C8; the
 * mockup's), as NiceGUI's shell warns about a tracker token: once a day per
 * browser and user, on load, until dismissed.
 *
 * Of the user's trackers (GET /api/trackers), the one whose token expires
 * soonest within 30 days, or has expired, on the user's calendar (/api/me's
 * zone): a card at the bottom right, full width on a phone. "<tracker>: the
 * token expires in N days" (today, or "has expired"), "It expires on <date>.
 * Renew it in <type>, then paste the new token into the tracker.", with
 * Dismiss and Update tracker (its form, `onUpdate`). Amber within 30 days,
 * red within 7 or once expired: the levels of NiceGUI's token_expiry_level
 * (src/helpers.py), which the Trackers list shows too. A tracker without an
 * expiry date is never warned about.
 *
 * Dismiss and Update tracker hide it for the day: the browser keeps the
 * user's date under `worktimer.trackers.warned.<user_key>`, as the timer
 * warnings keep theirs per user (timers/warnings.ts), and a later load that
 * day shows nothing and asks for no trackers. A load before either shows it
 * again, and so does the next day. Until /api/me and the trackers answer,
 * and for a zone this browser does not know, nothing shows. When the storage
 * is blocked, this page remembers the day for as long as it is open.
 *
 * It lives on the Time Tracker page for now, inside its FormHost (C8), the
 * new app's only page; the first page after it to move takes the warning and
 * the host up into the shell.
 */
import { Button, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../api/client";
import type { components } from "../api/schema";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { amber, AMBER } from "../theme";
import { todayIn } from "./clock";

type Tracker = components["schemas"]["Tracker"];
type TrackerType = Tracker["type"];

/** The start of each user's key: `worktimer.trackers.warned.<user_key>`, holding their date. */
export const TRACKERS_WARNED_KEY = "worktimer.trackers.warned";

export const DISMISS = "Dismiss";
export const UPDATE_TRACKER = "Update tracker";

/** A token expiring within this many days is warned about, in amber. */
export const WARN_DAYS = 30;
/** Within this many days, or once expired, the warning is red. */
export const CRITICAL_DAYS = 7;

/** How the type reads in "Renew it in <type>". */
const TYPE_NAMES: Record<TrackerType, string> = {
  devops: "Azure DevOps",
  jira: "Jira",
  demo: "Demo",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How near a token's expiry is, as NiceGUI's token_expiry_level judges it:
 * expired (past), critical (7 days or fewer), warning (30 or fewer), ok.
 */
type ExpiryLevel = "expired" | "critical" | "warning" | "ok";

function expiryLevel(days: number): ExpiryLevel {
  if (days < 0) return "expired";
  if (days <= CRITICAL_DAYS) return "critical";
  if (days <= WARN_DAYS) return "warning";
  return "ok";
}

/** Whole days from `today` to `day`, both YYYY-MM-DD; negative once it has passed. */
function daysFrom(today: string, day: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS);
}

/** "2026-11-05" → "5 Nov 2026", as the Trackers list shows days. */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** The tracker to warn about and how near its expiry is. */
interface Due {
  tracker: Tracker;
  expires: string;
  days: number;
  level: Exclude<ExpiryLevel, "ok">;
}

/**
 * The tracker whose token expires soonest within 30 days, or has expired
 * (the one expired longest first); the first listed of those on the same day.
 */
function dueTracker(trackers: readonly Tracker[], today: string): Due | null {
  let soonest: Due | null = null;
  for (const tracker of trackers) {
    const expires = tracker.token_expires;
    if (!expires) continue;
    const days = daysFrom(today, expires);
    if (Number.isNaN(days)) continue;
    const level = expiryLevel(days);
    if (level === "ok") continue;
    if (!soonest || days < soonest.days) soonest = { tracker, expires, days, level };
  }
  return soonest;
}

/** The card's two lines. */
function wording({ tracker, expires, days }: Due): { title: string; text: string } {
  const when =
    days < 0
      ? "has expired"
      : `expires ${days === 0 ? "today" : `in ${plural(days, "day", "days")}`}`;
  return {
    title: `${tracker.name}: the token ${when}`,
    text:
      `${days < 0 ? "It expired on" : "It expires on"} ${dayText(expires)}. ` +
      `Renew it in ${TYPE_NAMES[tracker.type]}, then paste the new token into the tracker.`,
  };
}

// ── Once a day ──────────────────────────────────────────────────────────────

/** The days hidden, by key, while storage is blocked. */
const unstored = new Map<string, string>();

function warnedKey(userKey: number): string {
  return `${TRACKERS_WARNED_KEY}.${userKey}`;
}

/** The user's date this browser last hid the warning on; null for none. */
function warnedOn(userKey: number): string | null {
  const key = warnedKey(userKey);
  try {
    return window.localStorage.getItem(key);
  } catch {
    return unstored.get(key) ?? null;
  }
}

function rememberWarned(userKey: number, day: string): void {
  const key = warnedKey(userKey);
  unstored.set(key, day);
  try {
    window.localStorage.setItem(key, day);
  } catch {
    // storage blocked: `unstored` keeps it for this page
  }
}

// ── The card ────────────────────────────────────────────────────────────────

const useStyles = makeStyles({
  card: {
    position: "fixed",
    // Above the page, below Fluent's drawers, menus and notifications (their layer is 1000000).
    zIndex: 10,
    bottom: "16px",
    right: "16px",
    width: "420px",
    maxWidth: "calc(100vw - 32px)",
    boxSizing: "border-box",
    display: "flex",
    gap: "12px",
    padding: "14px 14px 12px",
    backgroundColor: tokens.colorNeutralBackground1,
    borderRadius: tokens.borderRadiusLarge,
    boxShadow: "0 12px 32px rgba(0, 0, 0, 0.5)",
    color: tokens.colorNeutralForeground1,
  },
  phone: {
    left: "12px",
    right: "12px",
    width: "auto",
    maxWidth: "none",
  },
  amber: { border: `${tokens.strokeWidthThin} solid ${amber[70]}` },
  red: { border: `${tokens.strokeWidthThin} solid ${tokens.colorPaletteRedBorder2}` },
  icon: { flexShrink: 0 },
  amberIcon: { color: AMBER },
  redIcon: { color: tokens.colorPaletteRedForeground1 },
  body: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  title: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    fontWeight: tokens.fontWeightSemibold,
  },
  text: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    color: tokens.colorNeutralForeground2,
  },
  actions: {
    display: "flex",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: "8px",
  },
});

export interface TokenWarningProps {
  /** Update tracker: the tracker's form. */
  onUpdate: (tracker: Tracker) => void;
}

export function TokenWarning({ onUpdate }: TokenWarningProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const titleId = useId();
  const textId = useId();
  // The user's date it was hidden on here, as stored (also when the storage is blocked).
  const [hiddenOn, setHiddenOn] = useState<string | null>(null);
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const userKey = me.data?.user_key;
  const today = todayIn(me.data?.timezone);
  const warnedToday =
    userKey !== undefined && today !== "" && (hiddenOn === today || warnedOn(userKey) === today);
  const trackers = useQuery({
    queryKey: ["trackers"],
    queryFn: ({ signal }) => api.get("/api/trackers", { signal }),
    // Hidden today already: not asked for.
    enabled: userKey !== undefined && today !== "" && !warnedToday,
  });

  if (userKey === undefined || today === "" || warnedToday || !trackers.data) return null;
  const due = dueTracker(trackers.data.trackers, today);
  if (!due) return null;

  const { title, text } = wording(due);
  const red = due.level !== "warning";
  const hide = () => {
    rememberWarned(userKey, today);
    setHiddenOn(today);
  };
  return (
    <div
      role="alert"
      aria-labelledby={titleId}
      aria-describedby={textId}
      className={mergeClasses(styles.card, red ? styles.red : styles.amber, phone && styles.phone)}
      data-level={due.level}
    >
      <Icon
        name="warn"
        size={22}
        className={mergeClasses(styles.icon, red ? styles.redIcon : styles.amberIcon)}
      />
      <div className={styles.body}>
        <div>
          <div id={titleId} className={styles.title}>
            {title}
          </div>
          <div id={textId} className={styles.text}>
            {text}
          </div>
        </div>
        <div className={styles.actions}>
          <Button onClick={hide}>{DISMISS}</Button>
          <Button
            appearance="primary"
            onClick={() => {
              hide();
              onUpdate(due.tracker);
            }}
          >
            {UPDATE_TRACKER}
          </Button>
        </div>
      </div>
    </div>
  );
}
