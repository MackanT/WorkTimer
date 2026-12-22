/**
 * The Reports page's toolbar (spec next-ui-build-4 D8; decision 51 (a), (g);
 * the mockup), wrapping onto more lines on a narrow window:
 *
 * - the customers: a button naming the choice ("All customers", one or two
 *   names, "3 customers") that opens a list to tick, each with its dot; "All
 *   customers" clears the choice, "Done" closes the list. A tick shows the
 *   page for the new choice at once, and the page remembers it (useReport.ts);
 * - the period: Day, Week, Month, Year and Custom. A period starts at the
 *   current one;
 * - ‹ the range › : ‹ and › step one period (a custom range by its own
 *   length). › is disabled at the current period, and its tooltip says why;
 *   ‹ once the range before would start before 1900. The range is named as
 *   the mockup words it ("December 2026 · to date", "Week 52 · 21 Dec –
 *   today"); Custom shows its two dates instead, From and To, never past
 *   today. Choosing Custom keeps the range shown; picking a date past the
 *   other end moves that end along, and a day after today is not taken;
 * - CSV, which downloads the breakdown as the table shows it, with the
 *   mockup's download arrow;
 * - Export, with its export arrow, which opens the Export drawer (ticket 07:
 *   the page's `onExport`); disabled without it.
 *
 * CSV and Export are disabled while the page still shows the report before
 * and loads the new one (`loading`): the CSV's rows and name then always come
 * from one answer, and Export never opens on the range before.
 */
import {
  Button,
  Checkbox,
  Input,
  makeStyles,
  mergeClasses,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  Tab,
  TabList,
  tokens,
  Tooltip,
  type InputOnChangeData,
} from "@fluentui/react-components";
import { useState, type ChangeEvent } from "react";
import { Icon } from "../shell/icons";
import { isPickedDay, pickDay, type DayRange, type IsoDay } from "../time/format";
import { periodName, rangeLabel, type PeriodKind, type ReportRange } from "./format";
import {
  canStepBack,
  canStepForward,
  FIRST_DAY,
  stepped,
  type ReportCustomer,
  type Selection,
} from "./useReport";

export const ALL_CUSTOMERS = "All customers";

const PERIODS: readonly { value: PeriodKind; label: string }[] = [
  { value: "day", label: "Day" },
  { value: "week", label: "Week" },
  { value: "month", label: "Month" },
  { value: "year", label: "Year" },
  { value: "custom", label: "Custom" },
];

const useStyles = makeStyles({
  toolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 16px",
    padding: "8px 12px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  customers: {
    minWidth: "210px",
    maxWidth: "280px",
    justifyContent: "space-between",
    fontWeight: tokens.fontWeightRegular,
  },
  // On a phone the customers and the stepper take a line each.
  fullLine: { flexGrow: 1, flexBasis: "100%", maxWidth: "none" },
  customersText: {
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  down: { transform: "rotate(90deg)" },
  list: {
    display: "flex",
    flexDirection: "column",
    width: "250px",
    maxWidth: "calc(100vw - 64px)",
  },
  option: { minHeight: "36px" },
  optionLabel: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  listFooter: {
    display: "flex",
    justifyContent: "space-between",
    gap: "8px",
    marginTop: "4px",
    paddingTop: "8px",
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  periods: { flexWrap: "wrap" },
  stepper: {
    display: "flex",
    alignItems: "center",
    gap: "4px",
  },
  back: { transform: "scaleX(-1)" },
  range: {
    flexGrow: 1,
    minWidth: "210px",
    padding: "0 4px",
    textAlign: "center",
    fontWeight: tokens.fontWeightSemibold,
    whiteSpace: "nowrap",
  },
  dates: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    flexGrow: 1,
  },
  dateField: { flexGrow: 1, minWidth: 0, maxWidth: "160px" },
  // The browser's own calendar and its icon, dark as the page.
  date: { colorScheme: "dark" },
  dash: { color: tokens.colorNeutralForeground3 },
  spacer: { flexGrow: 1 },
  actions: {
    display: "flex",
    gap: "8px",
  },
});

export interface ReportToolbarProps {
  selection: Selection;
  /** The range shown; none before the first report. */
  range: ReportRange | undefined;
  /** The customers the list offers; none before the first report. */
  customers: ReportCustomer[] | undefined;
  /** The customers shown, in the list's order (none: all). */
  selected: number[];
  onCustomers: (ids: number[]) => void;
  onSelection: (selection: Selection) => void;
  /** Downloads the breakdown as CSV; disabled without it. */
  onCsv?: () => void;
  /** Opens the Export drawer; disabled without it. */
  onExport?: () => void;
  /** The report shown is the one before, and the new one is loading: no CSV or Export yet. */
  loading?: boolean;
  /** A narrow window: the customers and the stepper take a line each. */
  phone?: boolean;
}

export function ReportToolbar({
  selection,
  range,
  customers,
  selected,
  onCustomers,
  onSelection,
  onCsv,
  onExport,
  loading = false,
  phone = false,
}: ReportToolbarProps) {
  const styles = useStyles();
  const today = range?.today;

  const choose = (value: PeriodKind) => {
    if (value !== "custom") onSelection({ period: value, offset: 0 });
    // Custom starts on the range shown, once there is one.
    else if (range) onSelection({ period: "custom", start: range.start, end: range.end });
  };

  const name = periodName(selection.period);
  const back = canStepBack(selection, today);
  const forward = canStepForward(selection, today);
  const step = (direction: -1 | 1) => {
    if (direction < 0 ? !back : !forward) return;
    // ‹ before the first report: only a period's offset moves, no today needed.
    onSelection(stepped(selection, direction, today ?? ""));
  };
  const backLabel = back ? `Previous ${name}` : `No earlier ${name}: reports start in 1900`;
  const forwardLabel = forward ? `Next ${name}` : `No later ${name}: this one runs to today`;

  return (
    <div className={styles.toolbar}>
      <CustomersPicker
        customers={customers}
        selected={selected}
        onChange={onCustomers}
        fullLine={phone}
      />
      <TabList
        className={styles.periods}
        size="small"
        selectedValue={selection.period}
        onTabSelect={(_, data) => choose(data.value as PeriodKind)}
        aria-label="Period"
      >
        {PERIODS.map(({ value, label }) => (
          <Tab key={value} value={value} disabled={value === "custom" && !range}>
            {label}
          </Tab>
        ))}
      </TabList>
      <div className={mergeClasses(styles.stepper, phone && styles.fullLine)}>
        <Tooltip content={backLabel} relationship="label">
          <Button
            appearance="subtle"
            icon={<Icon name="chevron" size={18} strokeWidth={2} className={styles.back} />}
            disabledFocusable={!back}
            onClick={() => step(-1)}
          />
        </Tooltip>
        {selection.period === "custom" ? (
          <CustomDates
            range={selection}
            today={today ?? selection.end}
            onPick={(picked) => onSelection({ period: "custom", ...picked })}
          />
        ) : (
          <span className={styles.range} aria-live="polite">
            {range ? rangeLabel(range) : "…"}
          </span>
        )}
        <Tooltip content={forwardLabel} relationship="label">
          <Button
            appearance="subtle"
            icon={<Icon name="chevron" size={18} strokeWidth={2} />}
            disabledFocusable={!forward}
            onClick={() => step(1)}
          />
        </Tooltip>
      </div>
      <span className={styles.spacer} />
      <div className={styles.actions}>
        <Button
          icon={<Icon name="download" size={16} />}
          disabled={!onCsv || loading}
          onClick={onCsv}
        >
          CSV
        </Button>
        <Button
          appearance="primary"
          icon={<Icon name="export" size={16} strokeWidth={2} />}
          disabled={!onExport || loading}
          onClick={onExport}
        >
          Export
        </Button>
      </div>
    </div>
  );
}

/** The button's text for a choice: all, one or two names, or how many. */
function customersText(
  customers: readonly ReportCustomer[] | undefined,
  selected: readonly number[],
): string {
  if (!selected.length) return ALL_CUSTOMERS;
  const names = new Map(customers?.map((customer) => [customer.id, customer.name]));
  if (selected.length <= 2 && selected.every((id) => names.has(id))) {
    return selected.map((id) => names.get(id)).join(", ");
  }
  return selected.length === 1 ? "1 customer" : `${selected.length} customers`;
}

function CustomersPicker({
  customers,
  selected,
  onChange,
  fullLine,
}: {
  customers: ReportCustomer[] | undefined;
  selected: number[];
  onChange: (ids: number[]) => void;
  fullLine: boolean;
}) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const text = customersText(customers, selected);

  /** The choice with `id` ticked or not, in the list's order. */
  const toggle = (id: number, on: boolean) =>
    onChange(
      (customers ?? [])
        .map((customer) => customer.id)
        .filter((other) => (other === id ? on : selected.includes(other))),
    );

  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning="below-start"
      trapFocus
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="outline"
          className={mergeClasses(styles.customers, fullLine && styles.fullLine)}
          icon={<Icon name="chevron" size={16} className={styles.down} />}
          iconPosition="after"
          aria-label={`Customers: ${text}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={!customers}
        >
          <span className={styles.customersText}>{text}</span>
        </Button>
      </PopoverTrigger>
      <PopoverSurface aria-label="Customers">
        <div className={styles.list} role="group" aria-label="Customers">
          {(customers ?? []).map((customer) => (
            <Checkbox
              key={customer.id}
              className={styles.option}
              checked={selected.includes(customer.id)}
              onChange={(_, data) => toggle(customer.id, data.checked === true)}
              label={
                <span className={styles.optionLabel}>
                  <span
                    className={styles.dot}
                    style={{ backgroundColor: customer.color ?? "transparent" }}
                    aria-hidden="true"
                  />
                  {customer.name}
                </span>
              }
            />
          ))}
          <div className={styles.listFooter}>
            <Button
              size="small"
              onClick={() => {
                onChange([]);
                setOpen(false);
              }}
            >
              {ALL_CUSTOMERS}
            </Button>
            <Button size="small" appearance="primary" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        </div>
      </PopoverSurface>
    </Popover>
  );
}

/**
 * Custom's From and To. Each keeps what is typed until it is a day up to
 * today, then picks it (the other end following when the pick passes it);
 * stepping shows the new range.
 */
function CustomDates({
  range,
  today,
  onPick,
}: {
  range: DayRange;
  today: IsoDay;
  onPick: (range: DayRange) => void;
}) {
  const styles = useStyles();
  const [shown, setShown] = useState<DayRange>({ start: range.start, end: range.end });
  const [draft, setDraft] = useState<DayRange>(shown);
  if (shown.start !== range.start || shown.end !== range.end) {
    const now = { start: range.start, end: range.end };
    setShown(now);
    setDraft(now);
  }

  const change =
    (end: "start" | "end") => (_: ChangeEvent<HTMLInputElement>, data: InputOnChangeData) => {
      if (isPickedDay(data.value) && data.value <= today) {
        const picked = pickDay(range, end, data.value);
        setDraft(picked);
        if (picked.start !== range.start || picked.end !== range.end) onPick(picked);
      } else {
        setDraft({ ...draft, [end]: data.value });
      }
    };

  const field = (end: "start" | "end", label: string) => (
    <Input
      type="date"
      className={styles.dateField}
      aria-label={label}
      value={draft[end]}
      min={FIRST_DAY}
      max={today}
      onChange={change(end)}
      input={{ className: styles.date }}
    />
  );
  return (
    <div className={styles.dates}>
      {field("start", "From")}
      <span className={styles.dash} aria-hidden="true">
        –
      </span>
      {field("end", "To")}
    </div>
  );
}
