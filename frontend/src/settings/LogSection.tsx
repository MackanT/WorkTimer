/**
 * Settings › Log (spec next-ui-build-5 D8, D13; decision 54; the mockup): the
 * user's recent log lines, newest first, live while shown, under the title
 * and description SettingsPage.tsx shows. logLines.ts holds what it does with
 * the lines; this file polls and shows them.
 *
 * - **Polling:** GET /api/log?after=<the newest seq the page has> at once,
 *   then every POLL_MS (3 s) while the section is shown, not paused and the
 *   browser tab visible. A tab that comes back into view asks at once. A
 *   server that restarted (an answer with another `boot` than the last one,
 *   or a `last` below the `after` asked with: logLines.ts) is asked again from
 *   0 at once. A failed request shows its error above the lines and the
 *   polling goes on; a signed-out tab stops (its banner says why).
 * - **State:** a dot and "Live" or "Paused", with Pause / Resume. Pause stops
 *   the polling: an answer on its way is dropped, and nothing new shows until
 *   Resume, which asks at once.
 * - **Filters:** the level (All, Warnings and errors, Errors), the source
 *   select (the sources the lines have) and a search over message and source.
 * - **The lines:** newest first, each with its time (HH:MM:SS, in the user's
 *   zone), level, source and message, in D13's level colours; a long message
 *   wraps, so nothing is wider than a phone's screen. Below them the count
 *   line; with none shown, the empty text: no match, cleared, or none yet.
 * - **Download** saves the lines shown as worktimer_log_<date>_<HHMM>.txt on
 *   the user's clock (/api/me's zone; disabled until it is known).
 * - **Clear** empties the view only: new lines keep coming, and the server's
 *   buffer is untouched.
 */
import {
  Button,
  createFocusOutlineStyle,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errorMessage, saveFile } from "../api/client";
import { isSignedOut, SignedOutError, useSignedOut } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { slate } from "../theme";
import {
  clearLog,
  CLEARED_NOTE,
  countText,
  downloadName,
  downloadText,
  EMPTY_LOG,
  emptyText,
  LEVEL_CHOICES,
  levelLabel,
  levelTone,
  lineTime,
  mergeLines,
  NO_FILTER,
  POLL_MS,
  restarted,
  shownLines,
  sourceChoices,
  visibleLines,
  type LevelTone,
  type LogFilter,
  type LogState,
} from "./logLines";

export const LIVE = "Live";
export const PAUSED = "Paused";
export const PAUSE = "Pause";
export const RESUME = "Resume";
export const DOWNLOAD = "Download";
export const CLEAR = "Clear";
export const ALL_SOURCES = "All sources";

/** The source select's value for every source. */
const ALL = "";

/** The mockup's level colours (D13). */
const TONE_COLOURS: Record<LevelTone, string> = {
  debug: slate[500],
  info: slate[400],
  warning: "#fde047",
  error: "#f87171",
};

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    padding: "14px 16px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  toolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 10px",
    minWidth: 0,
  },

  // The level choice: joined buttons in one frame, the chosen one in the accent.
  levels: {
    display: "flex",
    maxWidth: "100%",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  level: {
    height: "30px",
    padding: "0 10px",
    border: "none",
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground2,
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
  levelChosen: {
    backgroundColor: tokens.colorBrandBackground,
    color: tokens.colorNeutralForegroundOnBrand,
    ":hover": {
      backgroundColor: tokens.colorBrandBackgroundHover,
      color: tokens.colorNeutralForegroundOnBrand,
    },
  },

  source: { width: "150px", maxWidth: "100%" },
  search: { flex: "1 1 180px", minWidth: "150px", maxWidth: "100%" },
  searchIcon: { color: tokens.colorNeutralForeground3 },

  state: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
  },
  dot: {
    width: "8px",
    height: "8px",
    borderRadius: "4px",
    backgroundColor: "#4ade80",
  },
  dotPaused: { backgroundColor: slate[500] },
  // The mockup's compact buttons: as wide as their text.
  button: { minWidth: "auto", padding: "0 10px" },

  // The lines: a dark well, monospace, scrolling within its own height.
  lines: {
    maxHeight: "460px",
    overflowX: "hidden",
    overflowY: "auto",
    padding: "6px 0",
    backgroundColor: slate[950],
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: "6px",
    fontFamily: "'Cascadia Code', Consolas, 'SFMono-Regular', Menlo, monospace",
    fontSize: "12.5px",
    lineHeight: "20px",
  },
  line: {
    display: "flex",
    gap: "12px",
    padding: "1px 12px",
  },
  time: { flexShrink: 0, color: slate[500] },
  levelName: { flexShrink: 0, width: "40px", fontWeight: tokens.fontWeightBold },
  // A long source wraps in its column rather than push the message along.
  sourceName: { flexShrink: 0, width: "64px", color: slate[400], overflowWrap: "anywhere" },
  message: {
    flexGrow: 1,
    minWidth: 0,
    color: "#e2e8f0",
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  empty: {
    padding: "28px 16px",
    textAlign: "center",
    color: tokens.colorNeutralForeground3,
    fontFamily: tokens.fontFamilyBase,
    fontSize: tokens.fontSizeBase300,
  },
  count: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: "16px",
    color: tokens.colorNeutralForeground3,
  },
});

interface Log {
  /** The lines the page has, and Clear's mark. */
  log: LogState;
  /** Whether the first request has ended, answered or not. */
  loaded: boolean;
  /** Why the last request failed; null once one is answered. */
  error: unknown;
  /** Empties the view: the lines the page has leave it, new ones still come. */
  clear: () => void;
}

/**
 * The user's lines, polled while `paused` is false, the section is shown (it
 * is mounted) and the browser tab is visible.
 */
function useLog(paused: boolean): Log {
  // What the poller reads and writes; the state below is what renders.
  const store = useRef<LogState>(EMPTY_LOG);
  const [log, setLog] = useState<LogState>(EMPTY_LOG);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const apply = useCallback((next: LogState) => {
    store.current = next;
    setLog(next);
  }, []);

  useEffect(() => {
    if (paused) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | null = null;

    const poll = async () => {
      timer = undefined;
      // A hidden tab waits for visibilitychange below; a signed-out one stops.
      if (stopped || isSignedOut() || document.visibilityState === "hidden") return;
      const controller = new AbortController();
      request = controller;
      const asked = store.current.after;
      let next = POLL_MS;
      try {
        const answer = await api.get("/api/log", {
          query: { after: asked },
          signal: controller.signal,
        });
        if (stopped) return;
        const again = restarted(store.current, asked, answer);
        apply(mergeLines(store.current, asked, answer));
        setError(null);
        if (again) next = 0; // from 0, at once
      } catch (caught) {
        if (stopped || caught instanceof SignedOutError) return;
        setError(caught);
      } finally {
        request = null;
      }
      setLoaded(true);
      timer = setTimeout(() => void poll(), next);
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden" || timer !== undefined || request) return;
      void poll();
    };

    document.addEventListener("visibilitychange", onVisibility);
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
      request?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [paused, apply]);

  const clear = useCallback(() => apply(clearLog(store.current)), [apply]);
  return { log, loaded, error, clear };
}

export function LogSection() {
  const styles = useStyles();
  const signedOut = useSignedOut();
  const [paused, setPaused] = useState(false);
  const [filter, setFilter] = useState<LogFilter>(NO_FILTER);
  const { log, loaded, error, clear } = useLog(paused);
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const zone = me.data?.timezone;

  const visible = useMemo(() => visibleLines(log), [log]);
  const shown = useMemo(() => shownLines(visible, filter), [visible, filter]);
  const sources = useMemo(() => sourceChoices(visible, filter.source), [visible, filter.source]);

  // A signed-out tab's banner says it instead.
  if (!loaded) return signedOut ? null : <Spinner label="Loading…" />;

  const download = () => {
    const name = downloadName(Date.now(), zone);
    if (name === null) return;
    const blob = new Blob([downloadText(shown)], { type: "text/plain;charset=utf-8" });
    saveFile({ name, blob });
  };

  const onClear = () => {
    clear();
    notify(CLEARED_NOTE, "success");
  };

  return (
    <div className={styles.card}>
      {error !== null && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(error)}</MessageBarBody>
        </MessageBar>
      )}
      <div className={styles.toolbar}>
        <div role="group" aria-label="Level" className={styles.levels}>
          {LEVEL_CHOICES.map((choice) => {
            const chosen = filter.level === choice.value;
            return (
              <button
                key={choice.value}
                type="button"
                aria-pressed={chosen}
                className={mergeClasses(styles.level, chosen && styles.levelChosen)}
                onClick={() => setFilter({ ...filter, level: choice.value })}
              >
                {choice.label}
              </button>
            );
          })}
        </div>
        <Select
          className={styles.source}
          aria-label="Source"
          value={filter.source ?? ALL}
          onChange={(_, data) =>
            setFilter({ ...filter, source: data.value === ALL ? null : data.value })
          }
        >
          <option value={ALL}>{ALL_SOURCES}</option>
          {sources.map((source) => (
            <option key={source} value={source}>
              {source}
            </option>
          ))}
        </Select>
        <Input
          className={styles.search}
          type="search"
          aria-label="Search the log"
          placeholder="Search"
          contentBefore={<Icon name="search" size={16} className={styles.searchIcon} />}
          value={filter.search}
          onChange={(_, data) => setFilter({ ...filter, search: data.value })}
        />
        <span role="status" className={styles.state}>
          <span className={mergeClasses(styles.dot, paused && styles.dotPaused)} />
          {paused ? PAUSED : LIVE}
        </span>
        <Button
          appearance="outline"
          className={styles.button}
          icon={<Icon name={paused ? "play" : "pause"} size={16} />}
          onClick={() => setPaused(!paused)}
        >
          {paused ? RESUME : PAUSE}
        </Button>
        <Button appearance="outline" className={styles.button} disabled={!zone} onClick={download}>
          {DOWNLOAD}
        </Button>
        <Button appearance="outline" className={styles.button} onClick={onClear}>
          {CLEAR}
        </Button>
      </div>
      <div role="log" aria-label="Log lines, newest first" className={styles.lines}>
        {shown.map((line) => (
          <div key={line.seq} className={styles.line} data-seq={line.seq}>
            <span className={styles.time}>{lineTime(line)}</span>
            <span
              className={styles.levelName}
              style={{ color: TONE_COLOURS[levelTone(line.level)] }}
              data-level={line.level}
            >
              {levelLabel(line.level)}
            </span>
            <span className={styles.sourceName}>{line.source}</span>
            <span className={styles.message}>{line.message}</span>
          </div>
        ))}
        {!shown.length && <div className={styles.empty}>{emptyText(filter, log)}</div>}
      </div>
      <div className={styles.count}>{countText(shown.length, visible.length)}</div>
    </div>
  );
}
