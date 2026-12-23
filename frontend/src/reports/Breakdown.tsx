/**
 * The breakdown table under the tiles (spec next-ui-build-4 D6; decision 51
 * (h), 52 Q34 and Q35; the mockup): each customer with time, its dot in its
 * colour, then its projects, with their hours, amount in the customer's
 * currency and share of all hours, and a totals row with the hours, the
 * amounts per currency and 100 %.
 *
 * The Customer / Project, Hours and Share headers sort it (csv.ts's
 * breakdownRows, which the CSV writes in the same order); Amount does not, as
 * it mixes currencies. The sorted header carries `aria-sort` and an arrow; a
 * click turns it around. The sort is the page's, so the CSV downloads the
 * table as shown. Without time in the range the table keeps its header and
 * Total row (0.00 hours, an amount of 0, no share) with "No time in this
 * range." under them, as the mockup shows it. On a narrow window the table
 * scrolls sideways in its card.
 */
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useId } from "react";
import type { components } from "../api/schema";
import { slate } from "../theme";
import { breakdownRows, type BreakdownSort, type SortKey } from "./csv";
import { formatNumber, hoursText, moneyText } from "./format";

type Report = components["schemas"]["Report"];

export const NO_TIME_TEXT = "No time in this range.";

/** A customer's row: a shade lighter than the card (the mockup's). */
const CUSTOMER_ROW = "#243247";

const useStyles = makeStyles({
  card: {
    minWidth: 0,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  heading: {
    margin: 0,
    padding: "12px 14px 8px",
    fontSize: tokens.fontSizeBase400,
    lineHeight: "22px",
    fontWeight: tokens.fontWeightSemibold,
  },
  scroll: { overflowX: "auto" },
  table: {
    width: "100%",
    minWidth: "600px",
    borderCollapse: "separate",
    borderSpacing: 0,
  },
  cell: {
    height: "36px",
    padding: "0 14px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    fontVariantNumeric: "tabular-nums",
  },
  lastRow: { borderBottomStyle: "none" },
  footCell: {
    borderBottomStyle: "none",
    borderTop: `${tokens.strokeWidthThin} solid ${slate[500]}`,
    fontWeight: tokens.fontWeightSemibold,
  },
  head: {
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    whiteSpace: "nowrap",
  },
  sortButton: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: 0,
    border: "none",
    backgroundColor: "transparent",
    color: "inherit",
    fontFamily: "inherit",
    fontSize: "inherit",
    fontWeight: "inherit",
    letterSpacing: "inherit",
    textTransform: "inherit",
    cursor: "pointer",
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "1px",
    },
  },
  arrow: { color: tokens.colorBrandForeground1 },
  left: { textAlign: "left" },
  right: { textAlign: "right", whiteSpace: "nowrap" },
  nameCol: { width: "46%" },
  hoursCol: { width: "16%" },
  amountCol: { width: "24%" },
  shareCol: { width: "14%" },
  customer: {
    backgroundColor: CUSTOMER_ROW,
    color: tokens.colorNeutralForeground1,
    fontWeight: tokens.fontWeightSemibold,
  },
  project: {
    color: tokens.colorNeutralForeground2,
    fontWeight: tokens.fontWeightRegular,
  },
  name: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  indent: { paddingLeft: "18px" },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  empty: {
    padding: "16px",
    textAlign: "center",
    color: tokens.colorNeutralForeground3,
  },
});

export interface BreakdownProps {
  report: Report;
  sort: BreakdownSort;
  /** A sortable header was clicked. */
  onSort: (key: SortKey) => void;
}

export function Breakdown({ report, sort, onSort }: BreakdownProps) {
  const styles = useStyles();
  const headingId = useId();
  const rows = breakdownRows(report, sort);
  const { totals } = report;
  const empty = rows.length === 0;
  // The totals row's amounts per currency, "0" without any (the tiles' way).
  const amounts = totals.amounts.values.length
    ? totals.amounts.values.map(({ amount, currency }) => moneyText(amount, currency)).join(" · ")
    : "0";
  const head = (...classes: string[]) => mergeClasses(styles.cell, styles.head, ...classes);
  const foot = (align: string) => mergeClasses(styles.cell, styles.footCell, align);

  /** A sortable column's header. */
  const sortable = (key: SortKey, label: string, className: string) => {
    const sorted = sort.key === key;
    return (
      <th scope="col" aria-sort={sorted ? sort.direction : "none"} className={className}>
        <button type="button" className={styles.sortButton} onClick={() => onSort(key)}>
          {label}
          <span className={styles.arrow} aria-hidden="true">
            {sorted ? (sort.direction === "descending" ? "↓" : "↑") : ""}
          </span>
        </button>
      </th>
    );
  };

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h2 id={headingId} className={styles.heading}>
        Breakdown
      </h2>
      <div className={styles.scroll}>
        <table aria-labelledby={headingId} className={styles.table}>
          <thead>
            <tr>
              {sortable("name", "Customer / Project", head(styles.left, styles.nameCol))}
              {sortable("hours", "Hours", head(styles.right, styles.hoursCol))}
              <th scope="col" className={head(styles.right, styles.amountCol)}>
                Amount
              </th>
              {sortable("share", "Share", head(styles.right, styles.shareCol))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const cell = mergeClasses(
                styles.cell,
                index === rows.length - 1 && styles.lastRow,
                row.kind === "customer" ? styles.customer : styles.project,
              );
              return (
                <tr key={`${row.kind}:${row.id}`} data-kind={row.kind}>
                  <th scope="row" className={mergeClasses(cell, styles.left)}>
                    <div
                      className={mergeClasses(styles.name, row.kind === "project" && styles.indent)}
                    >
                      {row.kind === "customer" && (
                        <span
                          className={styles.dot}
                          style={{ backgroundColor: row.color ?? "transparent" }}
                          aria-hidden="true"
                          data-dot=""
                        />
                      )}
                      <span>{row.name}</span>
                    </div>
                  </th>
                  <td className={mergeClasses(cell, styles.right)}>{hoursText(row.hours)}</td>
                  <td className={mergeClasses(cell, styles.right)}>
                    {moneyText(row.amount, row.currency)}
                  </td>
                  <td className={mergeClasses(cell, styles.right)}>
                    {row.share === null ? "" : `${formatNumber(row.share, 0)} %`}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className={foot(styles.left)}>
                Total
              </th>
              <td className={foot(styles.right)}>{hoursText(totals.hours.value)}</td>
              <td className={foot(styles.right)}>{amounts}</td>
              <td className={foot(styles.right)}>{empty ? "" : "100 %"}</td>
            </tr>
          </tfoot>
        </table>
      </div>
      {empty && <div className={styles.empty}>{NO_TIME_TEXT}</div>}
    </section>
  );
}
