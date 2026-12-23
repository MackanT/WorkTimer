/**
 * The running timers in the shell (spec next-ui-build-1, decisions 9, 19, 24
 * and 25; ticket 06): pinned at the bottom of the open rail as rows "Customer
 * / Project" with the ticking time and Stop; in the collapsed rail and in the
 * phone's top bar a timer icon with their count that opens the same list. A
 * timer past the user's limit is red with a warning icon and says so in words
 * too; the count turns red when one is. Each warning the API gives is shown
 * once per browser and user (warnings.ts), once /api/me has said who that is.
 *
 * Nothing shows while no timer runs, and nothing when /api/timers fails: the
 * Time Tracker's own errors say what is wrong. Stop opens the stop dialog
 * (StopDialog.tsx, ticket 07) for that timer, and closes the list's popover.
 */
import {
  Button,
  makeStyles,
  mergeClasses,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { slate } from "../theme";
import { Icon } from "../shell/icons";
import { StopDialog } from "./StopDialog";
import { elapsedSince, useNow, useRunningTimers, type RunningTimer } from "./useTimers";
import { useTimerWarnings } from "./warnings";

/** Said of a timer past the user's limit, besides the red and the icon. */
export const TOO_LONG = "running too long";

const useStyles = makeStyles({
  list: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    maxHeight: "40vh",
    margin: 0,
    padding: 0,
    overflowY: "auto",
    listStyleType: "none",
  },
  listInPopover: { minWidth: "240px", maxWidth: "min(320px, 85vw)" },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    padding: "6px 6px 6px 10px",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
  },
  rowLong: {
    border: `${tokens.strokeWidthThin} solid ${tokens.colorPaletteRedBorder2}`,
  },
  text: {
    display: "flex",
    flexDirection: "column",
    flexGrow: 1,
    minWidth: 0,
  },
  label: {
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground2,
  },
  stop: { flexShrink: 0, minWidth: 0 },

  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    flexShrink: 0,
    alignSelf: "flex-start",
    padding: "0 6px",
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: `color-mix(in srgb, ${tokens.colorBrandForeground1} 14%, transparent)`,
    color: tokens.colorBrandForeground1,
    fontSize: tokens.fontSizeBase200,
    lineHeight: "20px",
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  chipLong: {
    backgroundColor: tokens.colorPaletteRedBackground2,
    color: tokens.colorPaletteRedForeground1,
  },

  // The count sits on the icon's top right, as the update badge's dot.
  triggerWrap: { position: "relative", display: "inline-flex" },
  trigger: {
    width: "44px",
    minWidth: "44px",
    maxWidth: "44px",
    height: "40px",
    color: tokens.colorBrandForeground1,
    ":hover": { color: tokens.colorBrandForeground1 },
    ":hover:active": { color: tokens.colorBrandForeground1 },
  },
  triggerLong: {
    color: tokens.colorPaletteRedForeground1,
    ":hover": { color: tokens.colorPaletteRedForeground1 },
    ":hover:active": { color: tokens.colorPaletteRedForeground1 },
  },
  count: {
    position: "absolute",
    top: "2px",
    right: "2px",
    minWidth: "16px",
    height: "16px",
    padding: "0 4px",
    boxSizing: "border-box",
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: tokens.colorBrandBackground,
    color: slate[900],
    fontSize: "11px",
    lineHeight: "16px",
    fontWeight: tokens.fontWeightBold,
    textAlign: "center",
    pointerEvents: "none",
  },
  countLong: {
    backgroundColor: tokens.colorPaletteRedBackground3,
    color: tokens.colorNeutralForegroundOnBrand,
  },
  surface: { padding: "10px" },
  heading: {
    margin: "0 0 8px",
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightSemibold,
  },
});

/** Where the timers sit: the open rail, the collapsed rail, or the phone's top bar. */
export type RunningTimersPlace = "rail" | "collapsed" | "phone";

export interface RunningTimersProps {
  place: RunningTimersPlace;
}

export function RunningTimers({ place }: RunningTimersProps) {
  const { data: timers } = useRunningTimers();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  useTimerWarnings(timers, me.data?.user_key);
  // The timer as Stop found it: the dialog stays open if it ends elsewhere meanwhile.
  const [stopping, setStopping] = useState<RunningTimer | null>(null);
  const dialog = stopping && (
    <StopDialog key={stopping.id} timer={stopping} onClose={() => setStopping(null)} />
  );
  let list = null;
  if (timers?.length) {
    list =
      place === "rail" ? (
        <TimerList timers={timers} onStop={setStopping} />
      ) : (
        <TimersButton timers={timers} place={place} onStop={setStopping} />
      );
  }
  // One shape whether timers run or not, so the dialog is never mounted anew
  // when its timer leaves the list.
  return (
    <>
      {list}
      {dialog}
    </>
  );
}

/** "Customer / Project". */
function timerLabel(timer: RunningTimer): string {
  return `${timer.customer_name} / ${timer.project_name}`;
}

function TimerList({
  timers,
  onStop,
  inPopover = false,
}: {
  timers: readonly RunningTimer[];
  onStop: (timer: RunningTimer) => void;
  inPopover?: boolean;
}) {
  const styles = useStyles();
  return (
    <ul
      aria-label="Running timers"
      className={mergeClasses(styles.list, inPopover && styles.listInPopover)}
    >
      {timers.map((timer) => {
        const label = timerLabel(timer);
        return (
          <li key={timer.id} className={mergeClasses(styles.row, timer.long && styles.rowLong)}>
            <div className={styles.text}>
              <span className={styles.label} title={label}>
                {label}
              </span>
              <ElapsedChip timer={timer} />
            </div>
            <Button
              size="small"
              className={styles.stop}
              icon={<Icon name="stop" size={14} filled />}
              aria-label={`Stop ${label}`}
              onClick={() => onStop(timer)}
            >
              Stop
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/** The collapsed rail's and the phone's timer icon with the count, opening the list. */
function TimersButton({
  timers,
  place,
  onStop,
}: {
  timers: readonly RunningTimer[];
  place: "collapsed" | "phone";
  onStop: (timer: RunningTimer) => void;
}) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const long = timers.filter((timer) => timer.long).length;
  const label =
    `${timers.length} running ${timers.length === 1 ? "timer" : "timers"}` +
    (long ? `, ${long} ${TOO_LONG}` : "");
  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning={place === "phone" ? "below-end" : { position: "after", align: "bottom" }}
      withArrow
    >
      <span className={styles.triggerWrap}>
        <PopoverTrigger disableButtonEnhancement>
          <Button
            appearance="subtle"
            className={mergeClasses(styles.trigger, long > 0 && styles.triggerLong)}
            icon={<Icon name={long ? "warn" : "timer"} />}
            aria-label={label}
            title={label}
          />
        </PopoverTrigger>
        <span
          className={mergeClasses(styles.count, long > 0 && styles.countLong)}
          data-long={long > 0 ? "true" : "false"}
          aria-hidden="true"
        >
          {timers.length}
        </span>
      </span>
      <PopoverSurface className={styles.surface} aria-label="Running timers">
        <div className={styles.heading}>Running timers</div>
        <TimerList
          timers={timers}
          onStop={(timer) => {
            setOpen(false);
            onStop(timer);
          }}
          inPopover
        />
      </PopoverSurface>
    </Popover>
  );
}

/**
 * A running timer's time, ticking every second (h:mm:ss); past the user's
 * limit red, with a warning icon and "running too long" for screen readers.
 */
export function ElapsedChip({ timer }: { timer: RunningTimer }) {
  const styles = useStyles();
  const now = useNow();
  const time = elapsedSince(timer.start_epoch, now);
  return (
    <span
      className={mergeClasses(styles.chip, timer.long && styles.chipLong)}
      role="timer"
      aria-label={timer.long ? `${time}, ${TOO_LONG}` : time}
      title={timer.long ? `Running longer than your limit, since ${timer.start_local}` : undefined}
    >
      {timer.long && <Icon name="warn" size={14} strokeWidth={2} />}
      {time}
    </span>
  );
}
