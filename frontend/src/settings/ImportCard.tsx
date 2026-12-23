/**
 * Settings › Data › Import an account (spec next-ui-build-6 D3, D5; decisions
 * 53's Q12 and 55's Q6, Q7; ticket 07; the mockup's "Build 6" import card).
 *
 * The card is a region its h3 title names from the first render on; it asks
 * the API nothing until a file is chosen, so it stands while the section's
 * other cards load and when /api/data answers 404 (the switch off).
 *
 * Under the title, the mockup's text on the files it takes (up to 95 MB) and
 * "Choose a file…". A chosen file over importer.UPLOAD_MAX_BYTES is refused in
 * the page with the server's 413 text, without sending it, as NiceGUI's upload
 * does; any other is posted to POST /api/data/import as multipart (the field
 * `file`: uploadImport below, as the api client sends only JSON), where it
 * waits in the user's upload slot. A refused upload (413, 409 "This file can't
 * be read: …", 400) leaves nothing waiting: the card shows why, and no preview.
 *
 * The preview: the file's kind (KINDS: "WorkTimer backup", as NiceGUI's
 * preview names it first, ticket 20), name and size (the backups list's
 * format) with "nothing is written until you import", the IN THE FILE / IN
 * YOUR ACCOUNT NOW table of the five counts, the notes and settings files line
 * (or that yours stay, for a file without any) with "No problems found.", the
 * • note lines, and the ✖ problem lines, which disable Import. On an account
 * with data, "Replace everything in this account" with the mockup's help
 * text: Import is disabled until it is ticked. As in NiceGUI, the checkbox
 * shows only for a file that can be imported: with problems there is none
 * (Import stays disabled). An empty account has no checkbox, and its import
 * takes no backup (there is nothing to save).
 *
 * Cancel (DELETE /api/data/import) empties the slot and the card starts over.
 * Import (POST /api/data/import/confirm) shows the per-customer before/after
 * table, the file's numbers beside the account's after the import, with its
 * match line; toasts the mockup's "Imported 6 customers, 17 projects and 1,204
 * time entries.", adding "What you had is saved as a backup first." when a
 * before-import backup was taken; puts that backup at the top of the backups
 * list (dataKeys.ts's BACKUPS_KEY, as Restore does) and loads every /api query
 * again, the account having changed. Notes and settings that failed to be
 * written after the data was imported are a warning toast.
 *
 * Failed imports: a 410 (the file waited 30 minutes) and a 404 (what a 410
 * becomes after a server restart) start the card over with their text; so
 * does a 409 for a file that can no longer be read. A 409 with `problems` shows
 * them (Import disabled, the checkbox gone); one saying the account has data
 * now shows the checkbox; one for another import or restore running is a
 * warning toast. A
 * 500 (the backup or the import failed) or no answer leaves the preview, the
 * file still waiting, so Import can be tried again.
 *
 * The expiry (D5): 30 minutes after the preview came, the card starts over
 * with "The file has expired: choose it again." by itself, as the server has
 * dropped the file by then (the timer starts after the server's stamp, so it
 * never fires early). Not while an import runs: it then fires when that ends.
 *
 * At a phone's width the tables keep their min-widths and scroll sideways
 * inside the card.
 */
import {
  Button,
  Checkbox,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { answerMessage, api, ApiError, errorMessage, NETWORK_ERROR } from "../api/client";
import type { components, paths } from "../api/schema";
import { endsSession, isSignedOut, markSignedOut, SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { FileSize } from "./BackupsCard";
import { BACKUPS_KEY } from "./dataKeys";

type AccountImported = components["schemas"]["AccountImported"];
type Backup = components["schemas"]["Backup"];
type DataCounts = components["schemas"]["DataCounts"];
type ImportPreview = components["schemas"]["ImportPreview"];
type ImportedCustomer = components["schemas"]["ImportedCustomer"];
type ImportKind = ImportPreview["kind"];

export const TITLE = "Import an account";
export const INTRO =
  "From a WorkTimer backup (.json.gz), an older WorkTimer's database (.db), or a zip of a 5.x " +
  "install with its notes and settings. Up to 95 MB.";
export const CHOOSE = "Choose a file…";
export const CHOOSE_INPUT = "The file to import";
export const CHECKING = "Checking the file…";
export const NOTHING_WRITTEN = "nothing is written until you import";
export const FILE_HEAD = "In the file";
export const NOW_HEAD = "In your account now";
export const STAYS_TEXT = "Your notes and settings stay as they are.";
export const NO_PROBLEMS = "No problems found.";
export const FIX_IN_5X = "Nothing can be imported until these are fixed in 5.x.";
export const REPLACE = "Replace everything in this account";
export const REPLACE_HELP =
  "Your account already has data, so the file replaces it. A backup of what you have now is " +
  "saved first.";
export const CANCEL = "Cancel";
export const IMPORT = "Import";
export const IMPORTING = "Importing…";
export const SAVED_FIRST = "What you had is saved as a backup first.";
export const MATCHED = "Every customer's numbers match: entries, hours and cost.";
export const DIFFERS = "Some numbers differ: see the customers marked No under Match.";
export const NO_CUSTOMER = "No customer";
/** importer.TOO_LARGE: the 413's text, also shown without sending. */
export const TOO_LARGE = "The file is over 95 MB — leave out data\\backups";
/** routes_data.EXPIRED: the 410's text, also shown when the card's own timer runs out. */
export const EXPIRED = "The file has expired: choose it again.";
/** importer.UPLOAD_MAX_BYTES. */
export const MAX_BYTES = 95 * 1024 * 1024;
/** How long a file waits on the server (routes_data.UPLOAD_EXPIRY_SECONDS), in ms. */
export const EXPIRY_MS = 30 * 60 * 1000;

/** routes_data.FILE_UNREADABLE: a 409 that has also emptied the slot. */
const UNREADABLE = "This file can't be read";
/** importer.HAS_DATA: the account has data now, and `replace` was not sent. */
const HAS_DATA = "This account already has data";
/** How many backups the server keeps (services/backups.py's KEEP). */
const KEEP = 10;

/** The preview's first words: the file's kind (importer.Prepared.kind) as the card names it. */
const KINDS: Readonly<Record<ImportKind, string>> = {
  "v6 export": "WorkTimer backup",
  "5.x database": "WorkTimer 5.x database",
  "5.x data folder (zip)": "WorkTimer 5.x data folder (zip)",
};

/** The counts tables' rows, in the mockup's order. */
const ROWS: readonly (readonly [string, keyof DataCounts])[] = [
  ["Customers", "customers"],
  ["Projects", "projects"],
  ["Time entries", "time_entries"],
  ["Trackers", "trackers"],
  ["Saved queries", "saved_queries"],
];

/** The upload's path: typed by the schema, posted by uploadImport. */
const UPLOAD_PATH = "/api/data/import" satisfies keyof paths;

/**
 * Posts `file` to POST /api/data/import as multipart, in the field `file`,
 * and answers the preview. Like the api client: same origin, no redirects, a
 * signed-out tab sends nothing and an ended session marks it signed out, and
 * an error answer is an ApiError with the server's text.
 */
async function uploadImport(file: File): Promise<ImportPreview> {
  if (isSignedOut()) throw new SignedOutError();
  const body = new FormData();
  body.append("file", file, file.name);
  let response: Response;
  try {
    response = await fetch(UPLOAD_PATH, {
      method: "POST",
      headers: { Accept: "application/json" },
      body,
      credentials: "same-origin",
      redirect: "manual",
    });
  } catch {
    throw new ApiError(NETWORK_ERROR, 0);
  }
  if (endsSession(response)) {
    markSignedOut();
    throw new SignedOutError();
  }
  const isJson = /[/+]json\b/i.test(response.headers.get("content-type") ?? "");
  const json: unknown = isJson ? await response.json().catch(() => undefined) : undefined;
  if (!response.ok) throw new ApiError(answerMessage(response.status, json), response.status, json);
  if (json === undefined) {
    const status = response.status;
    throw new ApiError(`WorkTimer's answer was not JSON (HTTP ${status})`, status);
  }
  return json as ImportPreview;
}

/** "1 customer", "1,204 time entries". */
function counted(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** "Its 8 notes and 3 settings files" and whether that is one file; null for none. */
function itsFiles(notes: number, settings: number): { text: string; one: boolean } | null {
  const parts: string[] = [];
  if (notes > 0) parts.push(counted(notes, "note", "notes"));
  if (settings > 0) parts.push(counted(settings, "settings file", "settings files"));
  if (parts.length === 0) return null;
  return { text: `Its ${parts.join(" and ")}`, one: notes + settings === 1 };
}

/** The preview's line on the notes and settings files, and "No problems found.". */
function filesLine(preview: ImportPreview): string {
  const files = itsFiles(preview.note_files, preview.settings_files);
  const text = files ? `${files.text} ${files.one ? "comes" : "come"} along.` : STAYS_TEXT;
  return preview.problems.length === 0 ? `${text} ${NO_PROBLEMS}` : text;
}

/** After the import: the notes and settings files written; null for none. */
function writtenLine(answer: AccountImported): string | null {
  const files = itsFiles(answer.note_files, answer.settings_files);
  if (!files) return null;
  return `${files.text} ${files.one ? "is" : "are"} written; any you had are kept aside.`;
}

/** The toast after an import, as the mockup's. */
function importedText(counts: DataCounts, backedUp: boolean): string {
  const text =
    `Imported ${counted(counts.customers, "customer", "customers")}, ` +
    `${counted(counts.projects, "project", "projects")} and ` +
    `${counted(counts.time_entries, "time entry", "time entries")}.`;
  return backedUp ? `${text} ${SAVED_FIRST}` : text;
}

/** Hours and cost: two decimals, grouped. */
function decimal(value: number): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** A 409's problems, when it was refused for them. */
function problemsOf(body: unknown): string[] {
  if (typeof body !== "object" || body === null || !("problems" in body)) return [];
  const { problems } = body;
  return Array.isArray(problems) ? problems.filter((p): p is string => typeof p === "string") : [];
}

/** A text the card shows in a message bar. */
interface Message {
  text: string;
  intent: "error" | "warning";
}

/** The file waiting on the server, and its preview. */
interface Chosen {
  name: string;
  size: number;
  preview: ImportPreview;
  /** When the card gives the file up (Date.now()'s clock): EXPIRY_MS after the preview came. */
  deadline: number;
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
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  choose: { display: "flex" },
  spinner: { justifyContent: "flex-start" },
  // The preview and the result: a box of their own inside the card.
  box: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    padding: "12px 14px",
    backgroundColor: tokens.colorNeutralBackground2,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  strong: { margin: 0, fontWeight: tokens.fontWeightSemibold, overflowWrap: "anywhere" },
  line: { margin: 0, color: tokens.colorNeutralForeground2 },
  // A table keeps its min-width and scrolls sideways inside the card. Its own
  // containing block, so nothing absolutely placed in it widens the page.
  scroll: {
    position: "relative",
    overflowX: "auto",
  },
  table: {
    width: "100%",
    minWidth: "340px",
    borderCollapse: "separate",
    borderSpacing: 0,
  },
  resultTable: { minWidth: "640px" },
  cell: {
    boxSizing: "border-box",
    height: "36px",
    padding: "4px 12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    textAlign: "left",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  lastRow: { borderBottomStyle: "none" },
  columnHead: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
  },
  rowHead: {
    color: tokens.colorNeutralForeground2,
    fontWeight: tokens.fontWeightRegular,
  },
  customer: { whiteSpace: "normal", minWidth: "140px" },
  differs: { color: tokens.colorStatusDangerForeground1 },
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
  replaceLabel: {
    display: "flex",
    flexDirection: "column",
  },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: "8px",
  },
});

export function ImportCard() {
  const styles = useStyles();
  const headingId = useId();
  const queryClient = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<Chosen | null>(null);
  const [replace, setReplace] = useState(false);
  /** Why the card started over (no preview). */
  const [message, setMessage] = useState<Message | null>(null);
  /** An Import or Cancel that failed, under the preview. */
  const [failure, setFailure] = useState<Message | null>(null);
  const [imported, setImported] = useState<AccountImported | null>(null);

  /** No file waiting: "Choose a file…" again, with why when there is a reason. */
  const startOver = (why: Message | null = null) => {
    setChosen(null);
    setReplace(false);
    setFailure(null);
    setMessage(why);
  };

  const upload = useMutation({
    mutationFn: (file: File) => uploadImport(file),
    onMutate: () => {
      setMessage(null);
      setImported(null);
    },
    onSuccess: (preview, file) => {
      setChosen({ name: file.name, size: file.size, preview, deadline: Date.now() + EXPIRY_MS });
      setReplace(false);
      setFailure(null);
    },
    onError: (error) => {
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      setMessage({ text: errorMessage(error), intent: "error" });
    },
  });

  const confirm = useMutation({
    mutationFn: (replaceAll: boolean) =>
      api.post("/api/data/import/confirm", { body: { replace: replaceAll } }),
    onMutate: () => setFailure(null),
    onSuccess: (answer) => {
      startOver();
      setImported(answer);
      const backup = answer.before_import;
      if (backup) {
        queryClient.setQueryData<Backup[]>(
          BACKUPS_KEY,
          (list) => list && [backup, ...list.filter((b) => b.name !== backup.name)].slice(0, KEEP),
        );
      }
      notify(importedText(answer.counts, backup !== null), answer.matched ? "success" : "warning");
      if (answer.warning) notify(answer.warning, "warning");
      // The account changed: everything the pages show loads again, the backups too.
      void queryClient.invalidateQueries();
    },
    onError: (error) => {
      if (error instanceof SignedOutError) return;
      if (!(error instanceof ApiError)) {
        setFailure({ text: errorMessage(error), intent: "error" });
        return;
      }
      if (error.status === 410 || error.status === 404) {
        // The file is gone (a 404 is what a 410 becomes after a restart).
        startOver({ text: error.message, intent: "warning" });
        return;
      }
      if (error.status === 409) {
        const problems = problemsOf(error.body);
        if (problems.length > 0) {
          // The file read again has problems: no checkbox any more, as for a preview with them.
          setChosen((now) => now && { ...now, preview: { ...now.preview, problems } });
          setReplace(false);
        } else if (error.message.startsWith(UNREADABLE)) {
          startOver({ text: error.message, intent: "error" }); // the slot is emptied
        } else if (error.message.startsWith(HAS_DATA)) {
          setChosen((now) => now && { ...now, preview: { ...now.preview, account_empty: false } });
          setReplace(false);
          setFailure({ text: error.message, intent: "warning" });
        } else {
          notify(error.message, "warning"); // another import or restore runs
        }
        return;
      }
      // A failed backup or import: the file still waits, and Import can be tried again.
      setFailure({ text: error.message, intent: "error" });
    },
  });

  const cancel = useMutation({
    mutationFn: () => api.delete("/api/data/import"),
    onMutate: () => setFailure(null),
    onSuccess: () => startOver(),
    onError: (error) => {
      if (error instanceof SignedOutError) return;
      setFailure({ text: errorMessage(error), intent: "error" });
    },
  });

  const importing = confirm.isPending;
  const busy = upload.isPending || importing || cancel.isPending;

  // The server keeps a file EXPIRY_MS: then the card starts over too. Not
  // while an import runs (it has the file); after one that failed, at once if
  // the time has passed.
  const deadline = chosen?.deadline;
  useEffect(() => {
    if (deadline === undefined || importing) return;
    const timer = setTimeout(
      () => {
        setChosen(null);
        setReplace(false);
        setFailure(null);
        setMessage({ text: EXPIRED, intent: "warning" });
      },
      Math.max(0, deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [deadline, importing]);

  const onChoose = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // the same file again is a new choice
    if (!file) return;
    if (file.size > MAX_BYTES) {
      // As the server would answer (413), without sending it.
      setImported(null);
      setMessage({ text: TOO_LARGE, intent: "error" });
      return;
    }
    upload.mutate(file);
  };

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h3 id={headingId} className={styles.heading}>
        {TITLE}
      </h3>
      <p className={styles.text}>{INTRO}</p>
      {!chosen && (
        <div className={styles.choose}>
          <Button
            appearance="outline"
            icon={<Icon name="export" size={16} />}
            disabled={busy}
            onClick={() => input.current?.click()}
          >
            {CHOOSE}
          </Button>
        </div>
      )}
      <input
        ref={input}
        type="file"
        accept=".gz,.db,.zip"
        hidden
        aria-label={CHOOSE_INPUT}
        onChange={onChoose}
      />
      {upload.isPending && <Spinner size="tiny" label={CHECKING} className={styles.spinner} />}
      {message && !chosen && (
        <MessageBar intent={message.intent}>
          <MessageBarBody>{message.text}</MessageBarBody>
        </MessageBar>
      )}
      {chosen && (
        <Preview
          chosen={chosen}
          replace={replace}
          onReplace={setReplace}
          failure={failure}
          busy={busy}
          importing={importing}
          onCancel={() => cancel.mutate()}
          onImport={() => confirm.mutate(!chosen.preview.account_empty && replace)}
        />
      )}
      {imported && !chosen && <Result answer={imported} />}
    </section>
  );
}

interface PreviewProps {
  chosen: Chosen;
  replace: boolean;
  onReplace: (replace: boolean) => void;
  failure: Message | null;
  busy: boolean;
  importing: boolean;
  onCancel: () => void;
  onImport: () => void;
}

/** The waiting file against the account now: Replace everything, Cancel and Import. */
function Preview({
  chosen,
  replace,
  onReplace,
  failure,
  busy,
  importing,
  onCancel,
  onImport,
}: PreviewProps) {
  const styles = useStyles();
  const helpId = useId();
  const { preview } = chosen;
  const importable = preview.problems.length === 0;
  const blocked = !importable || (!preview.account_empty && !replace);
  return (
    <div className={styles.box}>
      <p className={styles.strong}>
        {KINDS[preview.kind]} · {chosen.name} · <FileSize bytes={chosen.size} /> ·{" "}
        {NOTHING_WRITTEN}
      </p>
      <CountsTable file={preview.file} now={preview.now} />
      <p className={styles.line}>{filesLine(preview)}</p>
      {preview.notes.length > 0 && (
        <ul aria-label="Notes" className={styles.lines}>
          {preview.notes.map((note, i) => (
            <li key={i} className={styles.note}>
              <span aria-hidden="true">• </span>
              {note}
            </li>
          ))}
        </ul>
      )}
      {preview.problems.length > 0 && (
        <ul aria-label="Problems" className={styles.lines}>
          {preview.problems.map((problem, i) => (
            <li key={i} className={styles.problem}>
              <span aria-hidden="true">✖ </span>
              {problem}
            </li>
          ))}
          <li className={styles.problem}>{FIX_IN_5X}</li>
        </ul>
      )}
      {/* Only for a file that can be imported, as NiceGUI's (not empty and not problems). */}
      {!preview.account_empty && importable && (
        <Checkbox
          checked={replace}
          disabled={busy}
          onChange={(_, data) => onReplace(data.checked === true)}
          aria-describedby={helpId}
          label={{
            className: styles.replaceLabel,
            children: (
              <>
                <span className={styles.strong}>{REPLACE}</span>
                {/* Its description, not part of its name. */}
                <span id={helpId} aria-hidden="true" className={styles.help}>
                  {REPLACE_HELP}
                </span>
              </>
            ),
          }}
        />
      )}
      {failure && (
        <MessageBar intent={failure.intent}>
          <MessageBarBody>{failure.text}</MessageBarBody>
        </MessageBar>
      )}
      <div className={styles.actions}>
        <Button appearance="outline" disabled={busy} onClick={onCancel}>
          {CANCEL}
        </Button>
        <Button appearance="primary" disabled={busy || blocked} onClick={onImport}>
          {importing ? IMPORTING : IMPORT}
        </Button>
      </div>
    </div>
  );
}

/** IN THE FILE beside IN YOUR ACCOUNT NOW, by the mockup's five rows. */
function CountsTable({ file, now }: { file: DataCounts; now: DataCounts }) {
  const styles = useStyles();
  const head = mergeClasses(styles.cell, styles.columnHead);
  return (
    <div className={styles.scroll}>
      <table aria-label="In the file and in your account now" className={styles.table}>
        <thead>
          <tr>
            <td className={styles.cell} />
            <th scope="col" className={head}>
              {FILE_HEAD}
            </th>
            <th scope="col" className={head}>
              {NOW_HEAD}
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
                <td className={cell}>{file[key].toLocaleString("en-US")}</td>
                <td className={cell}>{now[key].toLocaleString("en-US")}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** After the import: its match line, and each customer in the file beside the account now. */
function Result({ answer }: { answer: AccountImported }) {
  const styles = useStyles();
  const written = writtenLine(answer);
  const head = (...classes: (string | false)[]) =>
    mergeClasses(styles.cell, styles.columnHead, ...classes);
  const rows = answer.customers;
  return (
    <div className={styles.box}>
      <p className={mergeClasses(styles.strong, !answer.matched && styles.differs)}>
        {answer.matched ? MATCHED : DIFFERS}
      </p>
      {written && <p className={styles.line}>{written}</p>}
      <div className={styles.scroll}>
        <table
          aria-label="Each customer in the file and in your account now"
          className={mergeClasses(styles.table, styles.resultTable)}
        >
          <thead>
            <tr>
              <th scope="col" rowSpan={2} className={head()}>
                Customer
              </th>
              <th scope="colgroup" colSpan={3} className={head()}>
                {FILE_HEAD}
              </th>
              <th scope="colgroup" colSpan={3} className={head()}>
                {NOW_HEAD}
              </th>
              <th scope="col" rowSpan={2} className={head()}>
                Match
              </th>
            </tr>
            <tr>
              {["Entries", "Hours", "Cost", "Entries", "Hours", "Cost"].map((name, i) => (
                <th key={i} scope="col" className={head()}>
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <CustomerRow key={row.customer ?? ""} row={row} last={index === rows.length - 1} />
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** One customer's numbers in the file and after the import. */
function CustomerRow({ row, last }: { row: ImportedCustomer; last: boolean }) {
  const styles = useStyles();
  const cell = mergeClasses(styles.cell, last && styles.lastRow);
  return (
    <tr>
      <th scope="row" className={mergeClasses(cell, styles.rowHead, styles.customer)}>
        {row.customer ?? NO_CUSTOMER}
      </th>
      <td className={cell}>{row.entries_before.toLocaleString("en-US")}</td>
      <td className={cell}>{decimal(row.hours_before)}</td>
      <td className={cell}>{decimal(row.cost_before)}</td>
      <td className={cell}>{row.entries_after.toLocaleString("en-US")}</td>
      <td className={cell}>{decimal(row.hours_after)}</td>
      <td className={cell}>{decimal(row.cost_after)}</td>
      <td className={mergeClasses(cell, !row.match && styles.differs)}>
        {row.match ? "Yes" : "No"}
      </td>
    </tr>
  );
}
