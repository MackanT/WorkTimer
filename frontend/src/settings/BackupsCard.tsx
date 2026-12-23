/**
 * Settings › Data › Backups (spec next-ui-build-6 D1, D2, D5; decisions 54's
 * Q16, Q17 and 55's Q4, Q5; ticket 06; the mockup's "Build 6" Backups card and
 * its Restore dialog).
 *
 * The card is a region its h3 title names from the first render on, while the
 * list loads and when it cannot be had (a 404 with the switch off), as
 * DataSection.test.tsx and settings.spec.ts check. Under the title and "Back
 * up now", the mockup's text on what a backup holds, then the user's backups
 * (GET /api/data/backups, dataKeys.ts's BACKUPS_KEY: newest first, at most
 * 10), "No backups yet." without one. Each row: when it was written, in the
 * user's zone as the API gives it ("23 Dec 2026, 15:31"), its tag as a chip
 * ("Before import" / "Before restore"), its file name and size, a download
 * (a plain link the browser downloads: GET /api/data/backups/{name} answers the
 * file, named in Content-Disposition) and Restore. On a narrow screen the table
 * keeps the mockup's min-width and scrolls sideways inside the card.
 *
 * Back up now (POST /api/data/backups, 201 with the new entry) puts the new
 * backup at the top of the list, notifies "Backup saved" and loads the list
 * again (the oldest may be pruned).
 *
 * Restore opens a small centred alert dialog that closes only with Cancel or
 * Restore (54's Q17: no Escape, no click outside). It loads the restore's
 * preview (GET /api/data/backups/{name}/restore) and shows the mockup's title
 * and text, a line that notes and settings stay (D2: only the database is
 * restored), the YOUR ACCOUNT NOW / IN THE BACKUP table of the five rows, the
 * running-timer line when the backup has timers with no end, the preview's
 * notes, and its problems, which disable Restore. Restore posts the restore:
 * the toast "Restored the backup of {when}. What you had is saved first,
 * tagged Before restore.", the before-restore backup at the top of the list,
 * and every /api query loads again, the account having changed. A 409
 * (another import or restore runs, or the backup has problems) is a warning
 * toast with its text, and the preview loads again; any other failure stays
 * in the dialog. The preview is not asked for while the restore runs.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { slate } from "../theme";
import { BACKUPS_KEY } from "./dataKeys";

type Backup = components["schemas"]["Backup"];
type DataCounts = components["schemas"]["DataCounts"];

export const TITLE = "Backups";
export const INTRO =
  "Everything in your account: customers and their rates, projects, time entries, bonuses, " +
  "trackers, work items and saved queries. The 10 newest are kept.";
export const BACK_UP_NOW = "Back up now";
export const BACKED_UP = "Backup saved";
export const NO_BACKUPS = "No backups yet.";
export const BEFORE_IMPORT = "Before import";
export const BEFORE_RESTORE = "Before restore";
export const RESTORE = "Restore";
export const RESTORING = "Restoring…";
export const CANCEL = "Cancel";
export const RESTORE_TEXT =
  "Everything in your account is replaced by this backup. A backup of what you have now is " +
  "saved first, so you can go back.";
export const STAYS_TEXT = "Your notes and settings stay as they are.";
export const NOW_HEAD = "Your account now";
export const BACKUP_HEAD = "In the backup";

/** How many backups the server keeps (services/backups.py's KEEP). */
const KEEP = 10;

/** The dialog's rows: the preview's counts, in the mockup's order. */
const ROWS: readonly (readonly [string, keyof DataCounts])[] = [
  ["Customers", "customers"],
  ["Projects", "projects"],
  ["Time entries", "time_entries"],
  ["Trackers", "trackers"],
  ["Saved queries", "saved_queries"],
];

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * When a backup was written, from the API's ISO time in the user's zone, as
 * the mockup shows it: "23 Dec 2026, 15:31". Read as text, never as a Date in
 * the browser's zone.
 */
function backupWhen(iso: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return iso;
  const [, year, month, day, hour, minute] = parts;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

/** A backup's size: "418 KB" (at least 1 KB), "12.4 MB" from a megabyte on. */
function backupSize(bytes: number): string {
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.max(1, Math.round(kb)).toLocaleString("en-US")} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * A file's size as the backups list writes it (backupSize), for the account
 * import's preview (ImportCard.tsx). A component, as this file may export only
 * components and constants (react-refresh's lint rule).
 */
export function FileSize({ bytes }: { bytes: number }) {
  return <>{backupSize(bytes)}</>;
}

/** A tag's chip text. */
function tagLabel(tag: NonNullable<Backup["tag"]>): string {
  return tag === "before-import" ? BEFORE_IMPORT : BEFORE_RESTORE;
}

/** The dialog's title. */
function restoreTitle(when: string): string {
  return `Restore the backup of ${when}?`;
}

/** The toast after a restore. */
function restoredText(when: string): string {
  return `Restored the backup of ${when}. What you had is saved first, tagged Before restore.`;
}

/** The line for the backup's timers with no end. */
function runningText(count: number): string {
  return count === 1
    ? "1 timer was running in this backup; it runs again from its start."
    : `${count.toLocaleString("en-US")} timers were running in this backup; ` +
        "they run again from their start.";
}

/** The list with `entry` at the top (once), at most KEEP. */
function withNewest(list: Backup[] | undefined, entry: Backup): Backup[] {
  return [entry, ...(list ?? []).filter((b) => b.name !== entry.name)].slice(0, KEEP);
}

/** The restore preview's query: under BACKUPS_KEY, as a backup's own. */
function previewKey(name: string) {
  return [...BACKUPS_KEY, name, "restore"] as const;
}

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  head: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 12px",
  },
  heading: {
    flexGrow: 1,
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  spinner: { justifyContent: "flex-start" },
  // The table keeps its min-width and scrolls sideways inside the card. Its
  // own containing block, so the hidden "Actions" header, absolutely placed,
  // stays inside it too rather than widening the page.
  scroll: {
    position: "relative",
    overflowX: "auto",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  table: {
    width: "100%",
    minWidth: "520px",
    borderCollapse: "separate",
    borderSpacing: 0,
  },
  dialogTable: { minWidth: "320px" },
  cell: {
    boxSizing: "border-box",
    height: "36px",
    padding: "4px 12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    textAlign: "left",
    fontVariantNumeric: "tabular-nums",
  },
  lastRow: { borderBottomStyle: "none" },
  columnHead: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    whiteSpace: "nowrap",
  },
  sizeCol: { width: "90px" },
  actionsCol: { width: "150px" },
  hidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    margin: 0,
    overflow: "hidden",
    clip: "rect(0 0 0 0)",
    whiteSpace: "nowrap",
  },
  whenLine: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "4px 8px",
  },
  when: { fontWeight: tokens.fontWeightSemibold },
  tag: {
    padding: "0 6px",
    border: `${tokens.strokeWidthThin} solid ${slate[500]}`,
    borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase200,
    lineHeight: "18px",
    color: tokens.colorNeutralForeground1,
    whiteSpace: "nowrap",
  },
  file: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
    overflowWrap: "anywhere",
  },
  size: { color: tokens.colorNeutralForeground2, whiteSpace: "nowrap" },
  actions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: "4px",
  },
  // The dialog: small and centred, inside the screen on a phone.
  surface: { maxWidth: "min(520px, calc(100vw - 32px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  dialogText: { margin: 0, color: tokens.colorNeutralForeground2 },
  rowHead: {
    color: tokens.colorNeutralForeground2,
    fontWeight: tokens.fontWeightRegular,
    whiteSpace: "nowrap",
  },
  // On a phone the dialog's headers wrap, so its table fits without scrolling.
  wrapHead: { whiteSpace: "normal" },
  lines: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
  },
  note: { color: tokens.colorNeutralForeground3 },
  problem: { color: tokens.colorStatusDangerForeground1 },
  danger: {
    backgroundColor: tokens.colorStatusDangerBackground3,
    color: tokens.colorNeutralForegroundStaticInverted,
    border: `${tokens.strokeWidthThin} solid transparent`,
    ":hover": {
      backgroundColor: tokens.colorStatusDangerBackground3Hover,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":hover:active": {
      backgroundColor: tokens.colorStatusDangerBackground3Pressed,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":disabled": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
    ":disabled:hover": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
  },
});

export function BackupsCard() {
  const styles = useStyles();
  const headingId = useId();
  const queryClient = useQueryClient();
  const backups = useQuery({
    queryKey: BACKUPS_KEY,
    queryFn: ({ signal }) => api.get("/api/data/backups", { signal }),
  });
  const [restoring, setRestoring] = useState<Backup | null>(null);
  const backUp = useMutation({
    mutationFn: () => api.post("/api/data/backups"),
    onSuccess: (entry) => {
      queryClient.setQueryData<Backup[]>(BACKUPS_KEY, (list) => withNewest(list, entry));
      notify(BACKED_UP, "success");
    },
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (failure instanceof SignedOutError) return;
      notify(errorMessage(failure), "error");
    },
    // The newest KEEP: the oldest may have been pruned.
    onSettled: () => queryClient.invalidateQueries({ queryKey: BACKUPS_KEY, exact: true }),
  });

  const failure =
    backups.isError && !(backups.error instanceof SignedOutError) ? backups.error : null;
  const list = backups.data;

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.head}>
        <h3 id={headingId} className={styles.heading}>
          {TITLE}
        </h3>
        <Button appearance="outline" disabled={backUp.isPending} onClick={() => backUp.mutate()}>
          {BACK_UP_NOW}
        </Button>
      </div>
      <p className={styles.text}>{INTRO}</p>
      {backups.isPending && <Spinner size="tiny" label="Loading…" className={styles.spinner} />}
      {failure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(failure)}</MessageBarBody>
        </MessageBar>
      )}
      {list && list.length === 0 && <p className={styles.text}>{NO_BACKUPS}</p>}
      {list && list.length > 0 && (
        <BackupTable backups={list} onRestore={(backup) => setRestoring(backup)} />
      )}
      {restoring && <RestoreDialog backup={restoring} onClose={() => setRestoring(null)} />}
    </section>
  );
}

interface BackupTableProps {
  backups: Backup[];
  onRestore: (backup: Backup) => void;
}

/** The backups, newest first: when, tag and file; size; download and Restore. */
function BackupTable({ backups, onRestore }: BackupTableProps) {
  const styles = useStyles();
  const head = (...classes: (string | false)[]) =>
    mergeClasses(styles.cell, styles.columnHead, ...classes);
  return (
    <div className={styles.scroll}>
      <table aria-label="Your backups, newest first" className={styles.table}>
        <thead>
          <tr>
            <th scope="col" className={head()}>
              Backup
            </th>
            <th scope="col" className={head(styles.sizeCol)}>
              Size
            </th>
            <th scope="col" className={head(styles.actionsCol)}>
              <span className={styles.hidden}>Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {backups.map((backup, index) => {
            const when = backupWhen(backup.created);
            const cell = mergeClasses(styles.cell, index === backups.length - 1 && styles.lastRow);
            return (
              <tr key={backup.name}>
                <td className={cell}>
                  <div className={styles.whenLine}>
                    <time dateTime={backup.created} className={styles.when}>
                      {when}
                    </time>
                    {backup.tag && <span className={styles.tag}>{tagLabel(backup.tag)}</span>}
                  </div>
                  <div className={styles.file}>{backup.name}</div>
                </td>
                <td className={mergeClasses(cell, styles.size)}>{backupSize(backup.size)}</td>
                <td className={cell}>
                  <div className={styles.actions}>
                    {/* The browser downloads it, named by the answer's Content-Disposition. */}
                    <Button
                      as="a"
                      href={`/api/data/backups/${encodeURIComponent(backup.name)}`}
                      download={backup.name}
                      appearance="subtle"
                      icon={<Icon name="download" size={18} />}
                      aria-label={`Download the backup of ${when}`}
                    />
                    <Button
                      appearance="outline"
                      icon={<Icon name="restore" size={16} />}
                      aria-label={`Restore the backup of ${when}`}
                      onClick={() => onRestore(backup)}
                    >
                      {RESTORE}
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

interface RestoreDialogProps {
  backup: Backup;
  /** The dialog closes: after a restore, or on Cancel. */
  onClose: () => void;
}

/** Restore's confirmation: the account now beside the backup, Cancel and Restore. */
function RestoreDialog({ backup, onClose }: RestoreDialogProps) {
  const styles = useStyles();
  const textId = useId();
  const queryClient = useQueryClient();
  const when = backupWhen(backup.created);
  const [error, setError] = useState<string | null>(null);

  const restore = useMutation({
    mutationFn: () => api.post("/api/data/backups/{name}/restore", { path: { name: backup.name } }),
    onSuccess: (answer) => {
      queryClient.setQueryData<Backup[]>(BACKUPS_KEY, (list) =>
        withNewest(list, answer.before_restore),
      );
      notify(restoredText(when), "success");
      onClose();
      // The account changed: everything the pages show loads again, the list too.
      void queryClient.invalidateQueries();
    },
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (failure instanceof SignedOutError) return;
      if (failure instanceof ApiError && failure.status === 409) {
        notify(failure.message, "warning");
        void queryClient.invalidateQueries({ queryKey: previewKey(backup.name) });
      } else {
        setError(errorMessage(failure));
      }
    },
  });
  const busy = restore.isPending;

  const preview = useQuery({
    queryKey: previewKey(backup.name),
    queryFn: ({ signal }) =>
      api.get("/api/data/backups/{name}/restore", { path: { name: backup.name }, signal }),
    // Asked anew each time the dialog opens; never while the restore runs, nor
    // after it, as the dialog closes (the backup may be pruned by then).
    gcTime: 0,
    enabled: !busy && !restore.isSuccess,
  });
  const data = preview.data;
  const previewFailure =
    preview.isError && !(preview.error instanceof SignedOutError) ? preview.error : null;
  const blocked = !data || data.problems.length > 0;

  return (
    // Closes only with Cancel or Restore: Escape asks to close, and is ignored.
    <Dialog modalType="alert" open onOpenChange={() => {}}>
      <DialogSurface className={styles.surface} aria-describedby={textId}>
        <DialogBody>
          <DialogTitle>{restoreTitle(when)}</DialogTitle>
          <DialogContent className={styles.content}>
            <p id={textId} className={styles.dialogText}>
              {RESTORE_TEXT}
            </p>
            <p className={styles.dialogText}>{STAYS_TEXT}</p>
            {preview.isPending && !previewFailure && (
              <Spinner size="tiny" label="Loading…" className={styles.spinner} />
            )}
            {previewFailure && (
              <MessageBar intent="error">
                <MessageBarBody>{errorMessage(previewFailure)}</MessageBarBody>
              </MessageBar>
            )}
            {data && <CountsTable now={data.now} backup={data.backup} />}
            {data && data.running > 0 && (
              <p className={styles.dialogText}>{runningText(data.running)}</p>
            )}
            {data && data.notes.length > 0 && (
              <ul aria-label="Notes" className={styles.lines}>
                {data.notes.map((note, i) => (
                  <li key={i} className={styles.note}>
                    <span aria-hidden="true">• </span>
                    {note}
                  </li>
                ))}
              </ul>
            )}
            {data && data.problems.length > 0 && (
              <ul aria-label="Problems" className={styles.lines}>
                {data.problems.map((problem, i) => (
                  <li key={i} className={styles.problem}>
                    <span aria-hidden="true">✖ </span>
                    {problem}
                  </li>
                ))}
              </ul>
            )}
            {error && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={onClose}>
              {CANCEL}
            </Button>
            <Button
              className={styles.danger}
              disabled={busy || blocked}
              onClick={() => {
                setError(null);
                restore.mutate();
              }}
            >
              {busy ? RESTORING : RESTORE}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

/** YOUR ACCOUNT NOW beside IN THE BACKUP, by the mockup's five rows. */
function CountsTable({ now, backup }: { now: DataCounts; backup: DataCounts }) {
  const styles = useStyles();
  const head = mergeClasses(styles.cell, styles.columnHead, styles.wrapHead);
  return (
    <div className={styles.scroll}>
      <table
        aria-label="Your account now and in the backup"
        className={mergeClasses(styles.table, styles.dialogTable)}
      >
        <thead>
          <tr>
            <td className={styles.cell} />
            <th scope="col" className={head}>
              {NOW_HEAD}
            </th>
            <th scope="col" className={head}>
              {BACKUP_HEAD}
            </th>
          </tr>
        </thead>
        <tbody>
          {ROWS.map(([label, key], index) => {
            const cell = mergeClasses(styles.cell, index === ROWS.length - 1 && styles.lastRow);
            return (
              <tr key={key}>
                <th scope="row" className={mergeClasses(cell, styles.rowHead)}>
                  {label}
                </th>
                <td className={cell}>{now[key].toLocaleString("en-US")}</td>
                <td className={cell}>{backup[key].toLocaleString("en-US")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
