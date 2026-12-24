/**
 * Settings › Data › Import time from Excel (spec next-ui-build-6 D4, D5;
 * decision 55's Q8, Q9; ticket 08; the mockup's "Build 6" Excel card): a time
 * report copied from a spreadsheet and pasted in, its columns, its customers
 * to tick, Import, and the earlier imports with their Undo. The server reads
 * the paste every time (POST /api/data/paste/check, .../import): the card
 * sends the text with how to read it, never entries of its own.
 *
 * The card is a region its h3 title names from the first render on, while the
 * earlier imports load and when /api/data answers 404 (the switch off), as
 * DataSection.test.tsx and settings.spec.ts check. Beside the title, "How it
 * works" opens Help › Excel import (a link inside the app; a plain one where
 * the card stands without a router, as DataSection.test.tsx renders it).
 *
 * The paste box (the mockup's label and placeholder) is checked DEBOUNCE_MS
 * after the typing or pasting stops, its header and columns guessed. Once the
 * paste has rows, the box gives way, as in the mockup, to:
 *
 * - "The first row is a header" and one select per column (Date, Customer,
 *   Project, Hours, Start, End, Comment, — ignore —) over the preview: the
 *   header's cells and the first 5 rows, with "… and N more rows". A change
 *   checks the paste again with the header and columns as chosen; a field
 *   picked for a second column leaves the first one ignored, as NiceGUI's
 *   selects do, so no field is ever sent for two columns (a 422).
 * - The row problems (the first 15, "… and N more"), which block the import.
 * - CUSTOMERS IN THE PASTE: per customer a tick (on by default), the name with
 *   "Already here · N projects" / "New customer · N projects" and the "here,
 *   disabled" badge, its entries, hours, period, projects (new ones marked
 *   "(new)") and how many are already here; a new customer's hourly rate (a
 *   whole number, in SEK; left empty it is 0) and Active (as the check says
 *   it starts: time within 90 days), "Its own rate" for one already here.
 *   Under it, NiceGUI's skipped counts for the ticked customers and, with a
 *   new customer, its note on the rate and Active.
 * - "No problems found.", "Start over" (the card empties, the box comes back)
 *   and "Import N entries" (the ticked customers' entries not here yet), or
 *   "Tick a customer" when none is ticked.
 *
 * Import (POST /api/data/paste/import) toasts "Imported N entries. Undo is
 * under Earlier imports.", empties the card, and loads every /api query again:
 * the earlier imports (dataKeys.ts's EARLIER_IMPORTS_KEY) and the rest of the
 * account's data (the entries, customers, the month). A 409 (another import or
 * restore runs, problems, or nothing left to import) is a warning toast with
 * its text, and the paste is checked again; any other failure stays in the
 * card.
 *
 * EARLIER IMPORTS (GET /api/data/paste/imports, newest first): "None yet.", or
 * per import when it was made, in the user's zone as the API gives it ("2 Nov
 * 2026, 10:31"), its entries, the days it brought time for in the customers
 * grid's form ("2 – 27 Nov 2026", as NiceGUI's list names them; ticket 22),
 * its customers, and Undo; an undone import shows "Undone" and no button.
 * Undo opens a small alert dialog that closes only with Cancel or Undo import
 * (54's Q17), in NiceGUI's words; after it, the toast "Import undone: N
 * entries removed." and every /api query loads again. A 404 or 409 (not
 * there, undone already, another import or restore runs) is a warning toast
 * and the dialog closes; any other failure stays in it.
 *
 * At a phone's width the preview and the customers grid keep their
 * min-widths and scroll sideways inside the card, and the dialog fits the
 * screen.
 */
import {
  Button,
  Checkbox,
  createFocusOutlineStyle,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import { slate } from "../theme";
import { DATA_KEY, EARLIER_IMPORTS_KEY } from "./dataKeys";

type CheckPaste = components["schemas"]["CheckPaste"];
type EarlierImport = components["schemas"]["EarlierImport"];
type ImportPaste = components["schemas"]["ImportPaste"];
type PasteChecked = components["schemas"]["PasteChecked"];
type PasteCustomer = components["schemas"]["PasteCustomer"];
type PasteProblem = components["schemas"]["PasteProblem"];
type Column = PasteChecked["columns"][number];

export const TITLE = "Import time from Excel";
export const HOW_IT_WORKS = "How it works";
/** Help › Excel import (docs/excel_import.md), under react-router's basename /next. */
export const HELP_PATH = "/settings/help/excel_import";
export const PASTE_LABEL = "Paste rows copied from Excel";
export const PASTE_PLACEHOLDER =
  "Select your table in Excel, header row included, copy it and paste it here";
export const CHECKING = "Checking the paste…";
export const HEADER = "The first row is a header";
/** The column selects' fields, as NiceGUI's FIELD_LABELS. */
const FIELDS: readonly (readonly [Column, string])[] = [
  ["date", "Date"],
  ["customer", "Customer"],
  ["project", "Project"],
  ["hours", "Hours"],
  ["start", "Start"],
  ["end", "End"],
  ["comment", "Comment"],
  ["ignore", "— ignore —"],
];
export const PREVIEW_LABEL = "The paste's first rows";
export const CUSTOMERS_HEAD = "Customers in the paste";
export const HERE = "Already here";
export const NEW = "New customer";
export const HERE_DISABLED = "here, disabled";
export const OWN_RATE = "Its own rate";
export const CURRENCY = "SEK";
export const BAD_RATE = "A rate is a whole number, 0 or more.";
export const RATE_NOTE =
  "A new customer's rate applies from its first imported day; left empty, it is 0 — set it " +
  "later under Customers → Update. Customers not ticked Active are created disabled: their " +
  "time still counts in Reports.";
export const NO_PROBLEMS = "No problems found.";
export const START_OVER = "Start over";
export const TICK_A_CUSTOMER = "Tick a customer";
export const IMPORTING = "Importing…";
export const EARLIER_HEAD = "Earlier imports";
export const NONE_YET = "None yet.";
export const UNDO = "Undo";
export const UNDONE = "Undone";
export const CANCEL = "Cancel";
export const UNDO_IMPORT = "Undo import";
export const UNDOING = "Undoing…";
/** How long the typing or pasting pauses before the paste is checked, in ms (NiceGUI's 400). */
export const DEBOUNCE_MS = 400;

/** The paste's checks: under DATA_KEY, so a restore or an import reads it again too. */
const CHECK_KEY = [...DATA_KEY, "paste", "check"] as const;

/** Whether `key` is one of the paste's checks (CHECK_KEY and what follows it). */
function isCheck(key: readonly unknown[]): boolean {
  return CHECK_KEY.every((part, i) => key[i] === part);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "1 entry", "1,204 entries". */
function counted(n: number, one: string, many: string): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

/** Hours to 2 decimals at most: "46.5", "14", "1,234.25". */
function hoursText(hours: number): string {
  return hours.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** A YYYY-MM-DD day's parts, read as text (never as a Date in the browser's zone). */
function dayParts(iso: string): { day: number; month: string; year: string } | null {
  const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!parts) return null;
  return { day: Number(parts[3]), month: MONTHS[Number(parts[2]) - 1], year: parts[1] };
}

/**
 * A customer's pasted days, or an earlier import's, as the mockup writes them:
 * "2 – 27 Nov 2026".
 */
function periodText(first: string, last: string): string {
  const a = dayParts(first);
  const b = dayParts(last);
  if (!a || !b) return `${first} – ${last}`;
  const end = `${b.day} ${b.month} ${b.year}`;
  if (first === last) return end;
  if (a.year !== b.year) return `${a.day} ${a.month} ${a.year} – ${end}`;
  if (a.month !== b.month) return `${a.day} ${a.month} – ${end}`;
  return `${a.day} – ${end}`;
}

/**
 * When an earlier import was made, from the API's ISO time in the user's zone,
 * as the mockup shows it: "2 Nov 2026, 10:31". Read as text, never as a Date in
 * the browser's zone.
 */
function importedWhen(iso: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return iso;
  const [, year, month, day, hour, minute] = parts;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

/** A rate typed: null for none (0), a whole number of 0 or more, or "bad". */
function rateValue(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return "bad";
  const rate = Number(value);
  return Number.isSafeInteger(rate) && rate <= 2 ** 31 - 1 ? rate : "bad";
}

/** A problem's line, as NiceGUI's: "Row 3: …", or the message alone for the whole paste. */
function problemText(problem: PasteProblem): string {
  return problem.row ? `Row ${problem.row}: ${problem.message}` : problem.message;
}

/** The line over the problems, as NiceGUI's. */
function problemsLead(total: number): string {
  return (
    `${total.toLocaleString("en-US")} row${total === 1 ? "" : "s"} to fix in Excel before ` +
    "importing — then copy and paste again:"
  );
}

/** NiceGUI's line under the customers: what the import adds and what it skips. */
function skippedText(toImport: number, already: number, withoutTime: number): string {
  let text = `${counted(toImport, "entry", "entries")} to import`;
  if (already) text += ` · ${already.toLocaleString("en-US")} already here (skipped)`;
  if (withoutTime) text += ` · ${counted(withoutTime, "row", "rows")} without time (skipped)`;
  return text;
}

/** The line under a customer's name. */
function customerNote(customer: PasteCustomer): string {
  const where = customer.status === "new" ? NEW : HERE;
  return `${where} · ${counted(customer.projects.length, "project", "projects")}`;
}

/** The toast after an import, as the mockup's. */
function importedText(entries: number): string {
  return `Imported ${counted(entries, "entry", "entries")}. Undo is under Earlier imports.`;
}

/** The Undo dialog's title. */
function undoTitle(when: string): string {
  return `Undo the import of ${when}?`;
}

/** The Undo dialog's text, as NiceGUI's. */
function undoText(entries: number): string {
  const removed =
    entries === 1
      ? "Its 1 time entry is removed."
      : `Its ${entries.toLocaleString("en-US")} time entries are removed.`;
  return `${removed} Customers and projects it created stay — disable them if you don't need them.`;
}

/** The toast after an Undo. */
function undoneText(removed: number): string {
  return `Import undone: ${counted(removed, "entry", "entries")} removed.`;
}

/** The paste as last read from the box: a new id each time its text changes. */
interface Pasted {
  id: number;
  text: string;
}

/** How to read the paste: null is guessed by the server. */
interface Choice {
  header: boolean | null;
  columns: Column[] | null;
}

const GUESS: Choice = { header: null, columns: null };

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
  // The mockup's `.lnk`: the accent's link colour, bold and underlined.
  link: {
    color: tokens.colorBrandForegroundLink,
    fontWeight: tokens.fontWeightSemibold,
    textDecorationLine: "underline",
    textUnderlineOffset: "2px",
    borderRadius: tokens.borderRadiusSmall,
    ":hover": { color: tokens.colorBrandForegroundLinkHover },
    ...createFocusOutlineStyle(),
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  spinner: { justifyContent: "flex-start" },
  textarea: { width: "100%" },
  headerLine: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "4px 12px",
  },
  // The mockup's `.sx`: a small, bold, spaced-out uppercase label.
  subhead: {
    margin: 0,
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
  },
  earlierHead: { paddingTop: "6px" },
  // A table keeps its min-width and scrolls sideways inside the card. Its own
  // containing block, so nothing absolutely placed in it widens the page.
  scroll: {
    position: "relative",
    overflowX: "auto",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground2,
  },
  table: {
    width: "100%",
    borderCollapse: "separate",
    borderSpacing: 0,
  },
  previewTable: { minWidth: "600px" },
  customersTable: { minWidth: "640px" },
  cell: {
    boxSizing: "border-box",
    height: "36px",
    padding: "4px 12px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    textAlign: "left",
    fontVariantNumeric: "tabular-nums",
  },
  lastRow: { borderBottomStyle: "none" },
  // The customers' nine columns: closer together, to fit a wide card whole.
  tight: { padding: "4px 8px" },
  columnHead: {
    color: tokens.colorNeutralForeground3,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    whiteSpace: "nowrap",
  },
  selectHead: { padding: "8px 8px 4px", minWidth: "120px" },
  pastedHead: {
    color: tokens.colorNeutralForeground1,
    fontWeight: tokens.fontWeightSemibold,
    whiteSpace: "nowrap",
  },
  pasted: { color: tokens.colorNeutralForeground2, whiteSpace: "nowrap" },
  nowrap: { whiteSpace: "nowrap" },
  number: { textAlign: "right", whiteSpace: "nowrap" },
  // A two-word head may take two lines.
  wrapHead: { whiteSpace: "normal" },
  name: { minWidth: "140px" },
  nameLine: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "2px 8px",
    fontWeight: tokens.fontWeightSemibold,
  },
  badge: {
    padding: "0 6px",
    border: `${tokens.strokeWidthThin} solid ${slate[500]}`,
    borderRadius: tokens.borderRadiusMedium,
    fontSize: tokens.fontSizeBase200,
    lineHeight: "18px",
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground1,
    whiteSpace: "nowrap",
  },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  projects: { minWidth: "110px" },
  muted: { color: tokens.colorNeutralForeground3 },
  rate: { width: "96px" },
  problems: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    color: tokens.colorStatusDangerForeground1,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
  },
  problemsLead: { margin: 0, fontWeight: tokens.fontWeightSemibold },
  lines: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  small: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: "8px",
  },
  actionsNote: { flex: "1 1 200px", color: tokens.colorNeutralForeground3 },
  imports: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  importRow: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px 12px",
    minHeight: "32px",
    padding: "8px 8px 8px 12px",
    backgroundColor: tokens.colorNeutralBackground2,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  importText: { flex: "1 1 220px", fontVariantNumeric: "tabular-nums" },
  when: { fontWeight: tokens.fontWeightSemibold },
  undone: { color: tokens.colorNeutralForeground3, paddingRight: "8px" },
  // The dialog: small and centred, inside the screen on a phone.
  surface: { maxWidth: "min(480px, calc(100vw - 32px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  dialogText: { margin: 0, color: tokens.colorNeutralForeground2 },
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

export function ExcelImportCard() {
  const styles = useStyles();
  const headingId = useId();
  const queryClient = useQueryClient();

  /** The box's text as typed or pasted. */
  const [text, setText] = useState("");
  /** The text checked: DEBOUNCE_MS after it last changed. */
  const [pasted, setPasted] = useState<Pasted | null>(null);
  const [choice, setChoice] = useState<Choice>(GUESS);
  /** The customers unticked, by name: every other one is imported. */
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  /** New customers' rates as typed, by name. */
  const [rates, setRates] = useState<Readonly<Record<string, string>>>({});
  /** New customers' Active as changed, by name; else as the check says it starts. */
  const [active, setActive] = useState<Readonly<Record<string, boolean>>>({});
  /** An import that failed for any reason but a 409. */
  const [failure, setFailure] = useState<string | null>(null);
  const [undoing, setUndoing] = useState<EarlierImport | null>(null);

  const pastes = useRef(0);
  const pasteBox = useRef<HTMLTextAreaElement>(null);
  const headerBox = useRef<HTMLInputElement>(null);

  /** The card empty, as at first. */
  const startOver = () => {
    setText("");
    setPasted(null);
    setChoice(GUESS);
    setUnticked(new Set());
    setRates({});
    setActive({});
    setFailure(null);
  };

  // The paste is checked once the typing or pasting pauses; a new one is read
  // anew, its header and columns guessed and its choices cleared.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (text.trim() === "") {
        setPasted(null);
        return;
      }
      pastes.current += 1;
      setPasted({ id: pastes.current, text });
      setChoice(GUESS);
      setUnticked(new Set());
      setRates({});
      setActive({});
      setFailure(null);
    }, DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const request: CheckPaste | null = pasted && {
    text: pasted.text,
    header: choice.header,
    columns: choice.columns,
  };
  const check = useQuery({
    queryKey: [...CHECK_KEY, pasted?.id ?? 0, choice.header, choice.columns],
    queryFn: request
      ? ({ signal }) => api.post("/api/data/paste/check", { body: request, signal })
      : skipToken,
    // While a new header or column is checked, the last answer for the same
    // paste stays; a new paste has none.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[3] === pasted?.id ? previous : undefined,
    gcTime: 0,
  });
  const checked = pasted ? check.data : undefined;
  const checkFailure =
    pasted && check.isError && !(check.error instanceof SignedOutError) ? check.error : null;
  const showing =
    checked !== undefined &&
    (checked.preview.rows.length > 0 || checked.preview.header_row !== null);

  const earlier = useQuery({
    queryKey: EARLIER_IMPORTS_KEY,
    queryFn: ({ signal }) => api.get("/api/data/paste/imports", { signal }),
  });
  const earlierFailure =
    earlier.isError && !(earlier.error instanceof SignedOutError) ? earlier.error : null;

  const importPaste = useMutation({
    mutationFn: (body: ImportPaste) => api.post("/api/data/paste/import", { body }),
    onMutate: () => setFailure(null),
    onSuccess: (answer) => {
      startOver();
      notify(importedText(answer.imported), "success");
      // The earlier imports, and the rest of the account's data: the
      // entries, the customers it created, the month. Not the paste's check:
      // the card is empty now.
      void queryClient.invalidateQueries({ predicate: (query) => !isCheck(query.queryKey) });
    },
    onError: (error) => {
      // A signed-out tab says so in its banner.
      if (error instanceof SignedOutError) return;
      if (error instanceof ApiError && error.status === 409) {
        // Another import or restore runs, the paste has problems, or what was
        // to import is here now: the paste is checked again.
        notify(error.message, "warning");
        void queryClient.invalidateQueries({ queryKey: CHECK_KEY });
        return;
      }
      setFailure(errorMessage(error));
    },
  });
  const importing = importPaste.isPending;

  // When the box gives way to the paste's columns, or comes back, the focus it
  // or its buttons held goes to the header checkbox, or to the box.
  const wasShowing = useRef(false);
  useEffect(() => {
    if (wasShowing.current === showing) return;
    wasShowing.current = showing;
    const focused = document.activeElement;
    if (focused && focused !== document.body) return;
    (showing ? headerBox : pasteBox).current?.focus();
  }, [showing]);

  // How the paste is read: as chosen, at once, while its check is on its way.
  const header = choice.header ?? checked?.header ?? true;
  const columns = choice.columns ?? checked?.columns ?? [];
  const customers = checked?.customers ?? [];
  const ticked = customers.filter((customer) => !unticked.has(customer.name));
  const toImport = ticked.reduce((sum, c) => sum + c.entries - c.already_here, 0);
  const alreadyHere = ticked.reduce((sum, c) => sum + c.already_here, 0);
  const rateOf = (customer: PasteCustomer) => rateValue(rates[customer.name] ?? "");
  const activeOf = (customer: PasteCustomer) => active[customer.name] ?? customer.active;
  const badRate = ticked.some((c) => c.needs_rate && rateOf(c) === "bad");
  const blocked =
    !checked ||
    checked.problems_total > 0 ||
    toImport === 0 ||
    badRate ||
    check.isFetching ||
    importing;
  const importLabel =
    customers.length > 0 && ticked.length === 0
      ? TICK_A_CUSTOMER
      : `Import ${counted(toImport, "entry", "entries")}`;

  const onImport = () => {
    if (!pasted || !checked) return;
    const rated: Record<string, number> = {};
    for (const customer of ticked) {
      const rate = customer.needs_rate ? rateOf(customer) : null;
      if (typeof rate === "number") rated[customer.name] = rate;
    }
    importPaste.mutate({
      text: pasted.text,
      header,
      columns,
      customers: ticked.map((c) => c.name),
      rates: rated,
      inactive: ticked.filter((c) => c.status === "new" && !activeOf(c)).map((c) => c.name),
    });
  };

  const onColumn = (index: number, field: Column) => {
    // One column per field, as NiceGUI's selects: another holding it is ignored.
    const next = columns.map((now, i) =>
      i === index ? field : field !== "ignore" && now === field ? "ignore" : now,
    );
    setChoice({ header, columns: next });
  };

  const onTick = (name: string, on: boolean) =>
    setUnticked((now) => {
      const next = new Set(now);
      if (on) next.delete(name);
      else next.add(name);
      return next;
    });

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.head}>
        <h3 id={headingId} className={styles.heading}>
          {TITLE}
        </h3>
        <HowItWorks className={styles.link} />
      </div>
      {!showing && (
        <>
          <Field label={{ children: PASTE_LABEL, weight: "semibold" }}>
            <Textarea
              ref={pasteBox}
              className={styles.textarea}
              rows={5}
              resize="vertical"
              placeholder={PASTE_PLACEHOLDER}
              value={text}
              onChange={(_, data) => setText(data.value)}
            />
          </Field>
          {pasted && check.isFetching && (
            <Spinner size="tiny" label={CHECKING} className={styles.spinner} />
          )}
        </>
      )}
      {checkFailure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(checkFailure)}</MessageBarBody>
        </MessageBar>
      )}
      {showing && checked && (
        <>
          <div className={styles.headerLine}>
            <Checkbox
              ref={headerBox}
              label={HEADER}
              checked={header}
              disabled={importing}
              onChange={(_, data) => setChoice({ header: data.checked === true, columns })}
            />
            {check.isFetching && (
              <Spinner size="tiny" label={CHECKING} className={styles.spinner} />
            )}
          </div>
          <PreviewTable
            preview={checked.preview}
            columns={columns}
            disabled={importing}
            onColumn={onColumn}
          />
          {checked.preview.more > 0 && (
            <p className={styles.small}>
              … and {counted(checked.preview.more, "more row", "more rows")}
            </p>
          )}
          {checked.problems_total > 0 && <Problems checked={checked} />}
          {customers.length > 0 && (
            <CustomersTable
              customers={customers}
              unticked={unticked}
              rates={rates}
              activeOf={activeOf}
              disabled={importing}
              onTick={onTick}
              onRate={(name, value) => setRates((now) => ({ ...now, [name]: value }))}
              onActive={(name, on) => setActive((now) => ({ ...now, [name]: on }))}
            />
          )}
          {customers.length > 0 && (
            <p className={styles.small}>
              {skippedText(toImport, alreadyHere, checked.without_time)}
            </p>
          )}
          {customers.some((c) => c.needs_rate) && <p className={styles.small}>{RATE_NOTE}</p>}
          {failure && (
            <MessageBar intent="error">
              <MessageBarBody>{failure}</MessageBarBody>
            </MessageBar>
          )}
          <div className={styles.actions}>
            <span className={styles.actionsNote}>
              {checked.problems_total === 0 ? NO_PROBLEMS : ""}
            </span>
            <Button appearance="outline" disabled={importing} onClick={startOver}>
              {START_OVER}
            </Button>
            <Button appearance="primary" disabled={blocked} onClick={onImport}>
              {importing ? IMPORTING : importLabel}
            </Button>
          </div>
        </>
      )}
      <EarlierImports
        imports={earlier.data}
        loading={earlier.isPending}
        failure={earlierFailure}
        onUndo={setUndoing}
      />
      {undoing && <UndoDialog earlier={undoing} onClose={() => setUndoing(null)} />}
    </section>
  );
}

/**
 * "How it works": Help › Excel import, inside the app. Where the card stands
 * without a router (DataSection.test.tsx), a plain link to the same page.
 */
function HowItWorks({ className }: { className: string }) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <a href={`/next${HELP_PATH}`} className={className}>
        {HOW_IT_WORKS}
      </a>
    );
  }
  return (
    <Link to={HELP_PATH} className={className}>
      {HOW_IT_WORKS}
    </Link>
  );
}

interface PreviewTableProps {
  preview: PasteChecked["preview"];
  /** What each column holds, as chosen. */
  columns: Column[];
  disabled: boolean;
  onColumn: (index: number, field: Column) => void;
}

/** A select per column over the header's cells and the first rows, as read. */
function PreviewTable({ preview, columns, disabled, onColumn }: PreviewTableProps) {
  const styles = useStyles();
  const rows = preview.rows;
  return (
    <div className={styles.scroll}>
      <table aria-label={PREVIEW_LABEL} className={mergeClasses(styles.table, styles.previewTable)}>
        <thead>
          <tr>
            {columns.map((field, index) => (
              <th key={index} scope="col" className={mergeClasses(styles.cell, styles.selectHead)}>
                <Select
                  size="small"
                  aria-label={`Column ${index + 1} is`}
                  value={field}
                  disabled={disabled}
                  onChange={(_, data) => {
                    const picked = FIELDS.find(([value]) => value === data.value);
                    if (picked) onColumn(index, picked[0]);
                  }}
                >
                  {FIELDS.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </th>
            ))}
          </tr>
          {preview.header_row && (
            <tr>
              {preview.header_row.map((cell, index) => (
                <th
                  key={index}
                  scope="col"
                  className={mergeClasses(
                    styles.cell,
                    styles.pastedHead,
                    rows.length === 0 && styles.lastRow,
                  )}
                >
                  {cell}
                </th>
              ))}
            </tr>
          )}
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r}>
              {row.map((cell, index) => (
                <td
                  key={index}
                  className={mergeClasses(
                    styles.cell,
                    styles.pasted,
                    r === rows.length - 1 && styles.lastRow,
                  )}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The paste's problems, as NiceGUI lists them: they block the import. */
function Problems({ checked }: { checked: PasteChecked }) {
  const styles = useStyles();
  const leadId = useId();
  const more = checked.problems_total - checked.problems.length;
  return (
    <div className={styles.problems}>
      <p id={leadId} className={styles.problemsLead}>
        {problemsLead(checked.problems_total)}
      </p>
      <ul aria-label="Problems" aria-describedby={leadId} className={styles.lines}>
        {checked.problems.map((problem, i) => (
          <li key={i}>
            <span aria-hidden="true">✖ </span>
            {problemText(problem)}
          </li>
        ))}
        {more > 0 && <li>… and {more.toLocaleString("en-US")} more</li>}
      </ul>
    </div>
  );
}

interface CustomersTableProps {
  customers: PasteCustomer[];
  unticked: ReadonlySet<string>;
  rates: Readonly<Record<string, string>>;
  activeOf: (customer: PasteCustomer) => boolean;
  disabled: boolean;
  onTick: (name: string, on: boolean) => void;
  onRate: (name: string, value: string) => void;
  onActive: (name: string, on: boolean) => void;
}

/** CUSTOMERS IN THE PASTE: a tick, numbers, and a new customer's rate and Active, each. */
function CustomersTable({
  customers,
  unticked,
  rates,
  activeOf,
  disabled,
  onTick,
  onRate,
  onActive,
}: CustomersTableProps) {
  const styles = useStyles();
  const headId = useId();
  const head = (...classes: (string | false)[]) =>
    mergeClasses(styles.cell, styles.tight, styles.columnHead, ...classes);
  return (
    <>
      <h4 id={headId} className={styles.subhead}>
        {CUSTOMERS_HEAD}
      </h4>
      <div className={styles.scroll}>
        <table
          aria-labelledby={headId}
          className={mergeClasses(styles.table, styles.customersTable)}
        >
          <thead>
            <tr>
              <th scope="col" className={head()}>
                Import
              </th>
              <th scope="col" className={head()}>
                Customer
              </th>
              <th scope="col" className={head(styles.number)}>
                Entries
              </th>
              <th scope="col" className={head(styles.number)}>
                Hours
              </th>
              <th scope="col" className={head()}>
                Period
              </th>
              <th scope="col" className={head()}>
                Projects
              </th>
              <th scope="col" className={head(styles.number, styles.wrapHead)}>
                Already here
              </th>
              <th scope="col" className={head(styles.wrapHead)}>
                Hourly rate
              </th>
              <th scope="col" className={head()}>
                Active
              </th>
            </tr>
          </thead>
          <tbody>
            {customers.map((customer, index) => {
              const on = !unticked.has(customer.name);
              const cell = mergeClasses(
                styles.cell,
                styles.tight,
                index === customers.length - 1 && styles.lastRow,
              );
              const typed = rates[customer.name] ?? "";
              const bad = rateValue(typed) === "bad";
              return (
                <tr key={customer.name}>
                  <td className={cell}>
                    <Checkbox
                      aria-label={`Import ${customer.name}`}
                      checked={on}
                      disabled={disabled}
                      onChange={(_, data) => onTick(customer.name, data.checked === true)}
                    />
                  </td>
                  <td className={mergeClasses(cell, styles.name)}>
                    <div className={styles.nameLine}>
                      <span>{customer.name}</span>
                      {customer.status === "here_disabled" && (
                        <span className={styles.badge}>{HERE_DISABLED}</span>
                      )}
                    </div>
                    <div className={styles.note}>{customerNote(customer)}</div>
                  </td>
                  <td className={mergeClasses(cell, styles.number)}>
                    {customer.entries.toLocaleString("en-US")}
                  </td>
                  <td className={mergeClasses(cell, styles.number)}>{hoursText(customer.hours)}</td>
                  <td className={cell}>
                    <Period first={customer.first} last={customer.last} />
                  </td>
                  <td className={mergeClasses(cell, styles.projects)}>
                    {customer.projects.map((project, i) => (
                      <span key={project.name}>
                        {i > 0 && ", "}
                        {project.name}
                        {project.new && <span className={styles.muted}> (new)</span>}
                      </span>
                    ))}
                  </td>
                  <td className={mergeClasses(cell, styles.number)}>
                    {customer.already_here ? customer.already_here.toLocaleString("en-US") : ""}
                  </td>
                  <td className={cell}>
                    {customer.needs_rate ? (
                      <Field
                        validationState={on && bad ? "error" : "none"}
                        validationMessage={on && bad ? BAD_RATE : undefined}
                      >
                        <Input
                          className={styles.rate}
                          size="small"
                          inputMode="numeric"
                          placeholder="0"
                          aria-label={`Hourly rate for ${customer.name}`}
                          contentAfter={CURRENCY}
                          value={typed}
                          disabled={disabled || !on}
                          onChange={(_, data) => onRate(customer.name, data.value)}
                        />
                      </Field>
                    ) : (
                      <span className={mergeClasses(styles.muted, styles.nowrap)}>{OWN_RATE}</span>
                    )}
                  </td>
                  <td className={cell}>
                    {customer.status === "new" && (
                      <Checkbox
                        aria-label={`Make ${customer.name} active`}
                        checked={activeOf(customer)}
                        disabled={disabled || !on}
                        onChange={(_, data) => onActive(customer.name, data.checked === true)}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </>
  );
}

/** A customer's period, broken only after its dash: "3 –" "27 Nov 2026". */
function Period({ first, last }: { first: string; last: string }) {
  const styles = useStyles();
  const [from, to] = periodText(first, last).split(" – ");
  if (to === undefined) return <span className={styles.nowrap}>{from}</span>;
  return (
    <>
      <span className={styles.nowrap}>{from} –</span> <span className={styles.nowrap}>{to}</span>
    </>
  );
}

/**
 * An earlier import's line after its time, as NiceGUI's names its days:
 * "· 16 entries · 2 – 27 Nov 2026 · 3 customers". The days are the import's
 * own (an undone one's too), in the customers grid's form.
 */
function ImportLine({ earlier }: { earlier: EarlierImport }) {
  return (
    <>
      · {counted(earlier.entries, "entry", "entries")} ·{" "}
      <Period first={earlier.first} last={earlier.last} /> ·{" "}
      {counted(earlier.customers, "customer", "customers")}
    </>
  );
}

interface EarlierImportsProps {
  imports: EarlierImport[] | undefined;
  loading: boolean;
  failure: Error | null;
  onUndo: (earlier: EarlierImport) => void;
}

/** EARLIER IMPORTS, newest first: each with Undo, or "Undone". */
function EarlierImports({ imports, loading, failure, onUndo }: EarlierImportsProps) {
  const styles = useStyles();
  const headId = useId();
  return (
    <>
      <h4 id={headId} className={mergeClasses(styles.subhead, styles.earlierHead)}>
        {EARLIER_HEAD}
      </h4>
      {loading && <Spinner size="tiny" label="Loading…" className={styles.spinner} />}
      {failure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(failure)}</MessageBarBody>
        </MessageBar>
      )}
      {imports && imports.length === 0 && <p className={styles.text}>{NONE_YET}</p>}
      {imports && imports.length > 0 && (
        <ul aria-labelledby={headId} className={styles.imports}>
          {imports.map((earlier) => {
            const when = importedWhen(earlier.imported);
            return (
              <li key={earlier.batch} className={styles.importRow}>
                <span className={mergeClasses(styles.importText, earlier.undone && styles.muted)}>
                  <time dateTime={earlier.imported} className={styles.when}>
                    {when}
                  </time>{" "}
                  <ImportLine earlier={earlier} />
                </span>
                {earlier.undone ? (
                  <span className={styles.undone}>{UNDONE}</span>
                ) : (
                  <Button
                    appearance="outline"
                    icon={<UndoIcon />}
                    aria-label={`Undo the import of ${when}`}
                    onClick={() => onUndo(earlier)}
                  >
                    {UNDO}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}

/** The mockup's undo arrow (shell/icons.tsx has none), decorative as the app's icons. */
function UndoIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-icon="undo"
    >
      <path d="M9 14L4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3" />
    </svg>
  );
}

interface UndoDialogProps {
  earlier: EarlierImport;
  /** The dialog closes: after the Undo, a refusal, or on Cancel. */
  onClose: () => void;
}

/** Undo's confirmation, in NiceGUI's words: Cancel and Undo import. */
function UndoDialog({ earlier, onClose }: UndoDialogProps) {
  const styles = useStyles();
  const textId = useId();
  const queryClient = useQueryClient();
  const when = importedWhen(earlier.imported);
  const [error, setError] = useState<string | null>(null);

  const undo = useMutation({
    mutationFn: () =>
      api.post("/api/data/paste/imports/{batch}/undo", { path: { batch: earlier.batch } }),
    onSuccess: (answer) => {
      queryClient.setQueryData<EarlierImport[]>(EARLIER_IMPORTS_KEY, (list) =>
        list?.map((m) => (m.batch === earlier.batch ? { ...m, entries: 0, undone: true } : m)),
      );
      notify(undoneText(answer.removed), "success");
      onClose();
      // The earlier imports, and the rest of the account's data: its entries are gone.
      void queryClient.invalidateQueries();
    },
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (failure instanceof SignedOutError) return;
      if (failure instanceof ApiError && (failure.status === 404 || failure.status === 409)) {
        // Not there, undone already, or another import or restore runs.
        notify(failure.message, "warning");
        onClose();
        void queryClient.invalidateQueries({ queryKey: EARLIER_IMPORTS_KEY });
        return;
      }
      setError(errorMessage(failure));
    },
  });
  const busy = undo.isPending;

  return (
    // Closes only with Cancel or Undo import: Escape asks to close, and is ignored.
    <Dialog modalType="alert" open onOpenChange={() => {}}>
      <DialogSurface className={styles.surface} aria-describedby={textId}>
        <DialogBody>
          <DialogTitle>{undoTitle(when)}</DialogTitle>
          <DialogContent className={styles.content}>
            <p id={textId} className={styles.dialogText}>
              {undoText(earlier.entries)}
            </p>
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
              disabled={busy}
              onClick={() => {
                setError(null);
                undo.mutate();
              }}
            >
              {busy ? UNDOING : UNDO_IMPORT}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
