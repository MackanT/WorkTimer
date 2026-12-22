/**
 * The Export drawer (spec next-ui-build-4 D11; decision 51 (b), (m); the
 * mockup's), 440 px, the screen's width on a phone: the Reports page's Export
 * opens it through FormHost. NiceGUI's Export (6.4.0, src/exports.py) in a
 * drawer: a month's customers and projects to tick, and their Excel workbook
 * and PDFs.
 *
 * The Month select offers GET /api/exports/tree's months, the current month
 * back to the first entry's, newest first. The tree answers any month, also
 * one before the first entry, which the page may be showing: the select then
 * offers that month too, in its place. It keeps its months while another
 * month loads.
 *
 * Under CUSTOMERS AND PROJECTS the month's customers with finished time in
 * it, in the user's order, each with its colour's dot (GET /api/customers;
 * none without one), a box that ticks all of its projects (mixed while only
 * some are) and its hours, or "2 of 3 projects" while only some are ticked;
 * under it each of its projects with a box and its hours. "No time in this
 * month." for a month without time. Then the mockup's note on what each file
 * holds.
 *
 * It starts as the page stands (D11):
 * - the page shows a month (the current or a past one): that month, with the
 *   projects of the page's customers ticked, all of them when none is
 *   selected;
 * - otherwise last month on the user's calendar (the tree's answer without a
 *   month), all ticked;
 * - another month picked ticks all of its projects.
 *
 * The footer says what is ticked ("41.5 h · 2 customers"; the tree has no
 * entry counts, which the mockup shows), then Excel and PDF (POST
 * /api/exports/excel and /api/exports/pdf with the month and the ticked
 * projects). Both are disabled with nothing ticked and while a file is being
 * built. The file downloads under the name the API gives it
 * (Content-Disposition), and the drawer stays open. A refusal (422) or a
 * failure (500) shows the API's message above the buttons, and nothing
 * downloads; the next change or try takes it away.
 *
 * The drawer writes nothing, so closing it just closes it, whatever was
 * ticked; it stays open while a file is being built.
 */
import {
  Button,
  Checkbox,
  Field,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";
import { api, errorMessage, saveFile } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { formatNumber, type ReportRange } from "../reports/format";
import { Icon } from "../shell/icons";
import { FormDrawer } from "./FormDrawer";

type ExportCustomer = components["schemas"]["ExportCustomer"];
type ExportFile = components["schemas"]["ExportFile"];
type ExportMonthOption = components["schemas"]["ExportMonthOption"];

export const TITLE = "Export a month";
export const HEADING = "Customers and projects";
export const NO_TIME = "No time in this month.";
export const NOTE =
  "Excel: every ticked entry, with totals per customer and project and your bonus. " +
  "PDF: one per customer to send them, without your bonus; several arrive as one zip.";
export const TICK_ONE = "Tick at least one project";

/** The files the drawer builds, and where. */
type FileKind = "excel" | "pdf";
const FILE_PATHS = { excel: "/api/exports/excel", pdf: "/api/exports/pdf" } as const;

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** "2026-11" → "November 2026", as exports.month_label names it. */
function monthLabel(month: string): string {
  const [year, number] = month.split("-").map(Number);
  return `${MONTH_NAMES[number - 1]} ${year}`;
}

/** The months to pick, newest first, with `month` among them. */
function monthOptions(
  months: readonly ExportMonthOption[],
  month: string | undefined,
): ExportMonthOption[] {
  if (!month || months.some((option) => option.value === month)) return [...months];
  const options = [...months, { value: month, label: monthLabel(month) }];
  return options.sort((a, b) => (a.value < b.value ? 1 : a.value > b.value ? -1 : 0));
}

/** Hours as the drawer shows them: "12.5 h". */
function hoursLabel(hours: number): string {
  return `${formatNumber(hours, 1)} h`;
}

/** The month and the ticks the drawer shows. */
interface Picked {
  /** The month asked for; none: the API's, last month. */
  month?: string;
  /** Whose projects start ticked: these customers' (the page's), or all of them (null). */
  follow: readonly number[] | null;
  /** The ticked projects once a box changed; null: as `follow` says. */
  ticked: readonly number[] | null;
}

/** Where the drawer starts, from the range the page shows and its customers (D11). */
function startOf(range: ReportRange | undefined, customers: readonly number[]): Picked {
  if (range?.label.period !== "month") return { follow: null, ticked: null };
  return {
    month: range.start.slice(0, 7),
    follow: customers.length ? customers : null,
    ticked: null,
  };
}

const useStyles = makeStyles({
  month: { width: "200px", maxWidth: "100%" },
  tree: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  // A section heading, as the other drawers' ("HISTORY", "USED BY").
  heading: {
    paddingBottom: "4px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minHeight: "32px",
    paddingRight: "8px",
    borderRadius: tokens.borderRadiusMedium,
    ":hover": { backgroundColor: "rgba(148, 163, 184, 0.14)" },
  },
  customerRow: {
    minHeight: "36px",
    fontWeight: tokens.fontWeightSemibold,
  },
  projectRow: { paddingLeft: "28px" },
  box: { flexGrow: 1, minWidth: 0 },
  label: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    flexGrow: 1,
    minWidth: 0,
    overflowWrap: "anywhere",
  },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  hours: {
    flexShrink: 0,
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  none: {
    padding: "8px",
    color: tokens.colorNeutralForeground3,
  },
  note: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: "18px",
    color: tokens.colorNeutralForeground3,
  },
  // Above the footer's buttons, the whole width.
  error: { flexBasis: "100%" },
  count: {
    flexGrow: 1,
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground3,
    fontVariantNumeric: "tabular-nums",
  },
});

export interface ExportFormProps {
  /** The range the Reports page shows; none before its first report. */
  range?: ReportRange;
  /** The customers the page shows (none: all). */
  customers?: readonly number[];
  onClose: () => void;
}

export function ExportForm({ range, customers = [], onClose }: ExportFormProps) {
  const styles = useStyles();
  const headingId = useId();
  const [picked, setPicked] = useState<Picked>(() => startOf(range, customers));
  const [error, setError] = useState<string | null>(null);

  const tree = useQuery({
    queryKey: ["exports-tree", picked.month ?? null],
    queryFn: ({ signal }) =>
      api.get("/api/exports/tree", { query: { month: picked.month }, signal }),
  });
  // The customers' colours, the disabled ones' too: the dots.
  const listed = useQuery({
    queryKey: ["customers"],
    queryFn: ({ signal }) => api.get("/api/customers", { signal }),
  });
  const colors = useMemo(
    () => new Map(listed.data?.customers.map((customer) => [customer.id, customer.color])),
    [listed.data],
  );

  // The asked month's tree, once it is in.
  const answer = tree.data;
  // The months of the last answer: the select stays while another month loads or fails.
  const [months, setMonths] = useState<readonly ExportMonthOption[]>([]);
  if (answer && answer.months !== months) setMonths(answer.months);
  const selected = picked.month ?? answer?.month;
  const options = monthOptions(months, selected);

  // Every project of the month, in the tree's order; the ticked ones among them.
  const all = answer?.customers.flatMap((customer) => customer.projects) ?? [];
  const startTicked = (answer?.customers ?? [])
    .filter((customer) => picked.follow === null || picked.follow.includes(customer.id))
    .flatMap((customer) => customer.projects.map((project) => project.id));
  const ticks = new Set(picked.ticked ?? startTicked);
  const ticked = all.filter((project) => ticks.has(project.id));
  const tickedCustomers = (answer?.customers ?? []).filter((customer) =>
    customer.projects.some((project) => ticks.has(project.id)),
  ).length;

  const build = useMutation({
    mutationFn: ({ kind, file }: { kind: FileKind; file: ExportFile }) =>
      api.file.post(FILE_PATHS[kind], { body: file }),
  });
  const building = build.isPending ? build.variables.kind : null;
  const canBuild = answer !== undefined && ticked.length > 0 && !build.isPending;

  const download = (kind: FileKind) => {
    if (!answer || !canBuild) return;
    setError(null);
    build.mutate(
      { kind, file: { month: answer.month, project_ids: ticked.map((project) => project.id) } },
      {
        onSuccess: (file) => saveFile(file),
        // A signed-out tab says so in its banner.
        onError: (failure) =>
          setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
      },
    );
  };

  const pickMonth = (month: string) => {
    setError(null);
    setPicked({ month, follow: null, ticked: null });
  };
  /** `ids` ticked (`on`) or not, the rest as they are. */
  const tick = (ids: readonly number[], on: boolean) => {
    setError(null);
    const next = new Set(ticks);
    for (const id of ids) {
      if (on) next.add(id);
      else next.delete(id);
    }
    setPicked({ ...picked, ticked: all.map((project) => project.id).filter((id) => next.has(id)) });
  };

  const loadFailure =
    tree.isError && !(tree.error instanceof SignedOutError) ? errorMessage(tree.error) : null;
  const count = !answer
    ? ""
    : ticked.length
      ? `${hoursLabel(ticked.reduce((sum, project) => sum + project.hours, 0))} · ${
          tickedCustomers === 1 ? "1 customer" : `${tickedCustomers} customers`
        }`
      : TICK_ONE;
  const fileIcon = (kind: FileKind) =>
    building === kind ? (
      <Spinner size="extra-tiny" />
    ) : (
      <Icon name={kind === "excel" ? "sheet" : "pdf"} size={16} />
    );

  return (
    <FormDrawer
      title={TITLE}
      dirty={false}
      busy={build.isPending}
      onClose={onClose}
      footer={
        <>
          {error && (
            <MessageBar intent="error" className={styles.error}>
              <MessageBarBody>{error}</MessageBarBody>
            </MessageBar>
          )}
          <span className={styles.count}>{count}</span>
          <Button icon={fileIcon("excel")} disabled={!canBuild} onClick={() => download("excel")}>
            Excel
          </Button>
          <Button icon={fileIcon("pdf")} disabled={!canBuild} onClick={() => download("pdf")}>
            PDF
          </Button>
        </>
      }
    >
      {selected && options.length > 0 && (
        <Field label="Month" className={styles.month}>
          <Select value={selected} onChange={(_, data) => pickMonth(data.value)}>
            {options.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <div className={styles.tree} role="group" aria-labelledby={headingId}>
        <span id={headingId} className={styles.heading}>
          {HEADING}
        </span>
        {answer ? (
          answer.customers.length ? (
            answer.customers.map((customer) => (
              <CustomerRows
                key={customer.id}
                customer={customer}
                color={colors.get(customer.id) ?? null}
                ticks={ticks}
                onTick={tick}
              />
            ))
          ) : (
            <div className={styles.none}>{NO_TIME}</div>
          )
        ) : loadFailure ? (
          <MessageBar intent="error">
            <MessageBarBody>{loadFailure}</MessageBarBody>
          </MessageBar>
        ) : (
          tree.isPending && <Spinner size="tiny" label="Loading…" />
        )}
      </div>
      <p className={styles.note}>{NOTE}</p>
    </FormDrawer>
  );
}

/** A customer's box, which ticks all of its projects, then each project's. */
function CustomerRows({
  customer,
  color,
  ticks,
  onTick,
}: {
  customer: ExportCustomer;
  color: string | null;
  ticks: ReadonlySet<number>;
  onTick: (ids: readonly number[], on: boolean) => void;
}) {
  const styles = useStyles();
  const noteId = useId();
  const { projects } = customer;
  const on = projects.filter((project) => ticks.has(project.id)).length;
  const whole = on === projects.length;
  const note =
    whole || on === 0
      ? hoursLabel(projects.reduce((sum, project) => sum + project.hours, 0))
      : `${on} of ${projects.length} projects`;
  return (
    <div>
      <div className={mergeClasses(styles.row, styles.customerRow)}>
        <Checkbox
          className={styles.box}
          checked={whole ? true : on ? "mixed" : false}
          // All ticked: none; else (none or some): all.
          onChange={() =>
            onTick(
              projects.map((project) => project.id),
              !whole,
            )
          }
          aria-describedby={noteId}
          label={{
            className: styles.label,
            children: (
              <>
                <span
                  className={styles.dot}
                  style={{ backgroundColor: color ?? "transparent" }}
                  aria-hidden="true"
                  data-dot=""
                />
                {customer.name}
              </>
            ),
          }}
        />
        <span id={noteId} className={styles.hours}>
          {note}
        </span>
      </div>
      {projects.map((project) => (
        <ProjectRow
          key={project.id}
          name={project.name}
          hours={project.hours}
          ticked={ticks.has(project.id)}
          onTick={(on) => onTick([project.id], on)}
        />
      ))}
    </div>
  );
}

function ProjectRow({
  name,
  hours,
  ticked,
  onTick,
}: {
  name: string;
  hours: number;
  ticked: boolean;
  onTick: (on: boolean) => void;
}) {
  const styles = useStyles();
  const hoursId = useId();
  return (
    <div className={mergeClasses(styles.row, styles.projectRow)}>
      <Checkbox
        className={styles.box}
        checked={ticked}
        onChange={(_, data) => onTick(data.checked === true)}
        aria-describedby={hoursId}
        label={{ className: styles.label, children: name }}
      />
      <span id={hoursId} className={styles.hours}>
        {hoursLabel(hours)}
      </span>
    </div>
  );
}
