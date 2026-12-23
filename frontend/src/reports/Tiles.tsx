/**
 * The Reports page's six tiles (spec next-ui-build-4 D2 and D4; decision 51
 * (a), (i), (j); the mockup): Total hours, Amount and Bonus per currency
 * (never summed across currencies), Entries, Active days and Of target.
 *
 * Each figure with a delta (D2) says how it changed against the comparison
 * range, "▲ 12 % vs prev"; an amount's or a bonus's only when both ranges
 * have the same single currency, which the API decides. Of target is the
 * hours as a percent of the target, with "N h ahead" or "N h behind" and
 * "Target N h"; a target of 0 hours reads "No target" alone (spec
 * next-ui-build-5 D4). A range or a choice without time shows zeros. The
 * tiles fill the row on a wide window and sit two by two on a phone.
 */
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { components } from "../api/schema";
import { deltaText, formatNumber, NO_TARGET, paceText, targetPercent } from "./format";

type Report = components["schemas"]["Report"];
type ReportMoney = components["schemas"]["ReportMoney"];

const useStyles = makeStyles({
  tiles: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))",
    gap: "12px",
  },
  phone: { gridTemplateColumns: "repeat(2, minmax(0, 1fr))" },
  tile: {
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    padding: "12px 14px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  label: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  value: {
    display: "flex",
    alignItems: "baseline",
    gap: "5px",
    minWidth: 0,
  },
  number: {
    fontSize: "24px",
    lineHeight: "30px",
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  },
  // Several currencies: one line each, a size smaller.
  numberSmall: { fontSize: "18px", lineHeight: "24px" },
  unit: {
    color: tokens.colorNeutralForeground3,
    whiteSpace: "nowrap",
  },
  sub: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
});

/** A figure on a tile: its number and unit. */
interface Value {
  number: string;
  unit: string;
}

interface Tile {
  label: string;
  values: Value[];
  /** The lines under it: its delta, or Of target's pace and target. */
  subs: string[];
}

/** Money per currency, "12,500" "SEK" each; "0" without any. */
function moneyValues(money: ReportMoney): Value[] {
  if (!money.values.length) return [{ number: "0", unit: "" }];
  return money.values.map(({ amount, currency }) => ({
    number: formatNumber(amount, 0),
    unit: currency,
  }));
}

/** The delta's line, when there is one. */
function deltaLines(delta: number | null): string[] {
  const text = deltaText(delta);
  return text === null ? [] : [text];
}

/** The six tiles' figures, in the mockup's order. */
function tilesOf(report: Report): Tile[] {
  const { totals, target } = report;
  const hours = totals.hours.value;
  const count = (value: number): Value[] => [{ number: formatNumber(value, 0), unit: "" }];
  return [
    {
      label: "Total hours",
      values: [{ number: formatNumber(hours, 1), unit: "h" }],
      subs: deltaLines(totals.hours.delta),
    },
    {
      label: "Amount",
      values: moneyValues(totals.amounts),
      subs: deltaLines(totals.amounts.delta),
    },
    { label: "Bonus", values: moneyValues(totals.bonus), subs: deltaLines(totals.bonus.delta) },
    {
      label: "Entries",
      values: count(totals.entries.value),
      subs: deltaLines(totals.entries.delta),
    },
    {
      label: "Active days",
      values: count(totals.active_days.value),
      subs: deltaLines(totals.active_days.delta),
    },
    ofTarget(hours, target.hours),
  ];
}

/**
 * Of target: the percent, the pace and the target; "No target" alone when
 * the target is 0 hours (next-ui-build-5 D4).
 */
function ofTarget(hours: number, targetHours: number): Tile {
  const percent = targetPercent(hours, targetHours);
  if (percent === null) {
    return { label: "Of target", values: [{ number: NO_TARGET, unit: "" }], subs: [] };
  }
  return {
    label: "Of target",
    values: [{ number: formatNumber(percent, 0), unit: "%" }],
    subs: [paceText(hours, targetHours), `Target ${formatNumber(targetHours, 0)} h`],
  };
}

export function Tiles({ report, phone = false }: { report: Report; phone?: boolean }) {
  const styles = useStyles();
  return (
    <div className={mergeClasses(styles.tiles, phone && styles.phone)}>
      {tilesOf(report).map((tile) => (
        <div key={tile.label} role="group" aria-label={tile.label} className={styles.tile}>
          <div className={styles.label}>{tile.label}</div>
          {tile.values.map((value) => (
            <div key={value.unit || value.number} className={styles.value}>
              <span
                className={mergeClasses(
                  styles.number,
                  tile.values.length > 1 && styles.numberSmall,
                )}
              >
                {value.number}
              </span>
              {value.unit && <span className={styles.unit}>{value.unit}</span>}
            </div>
          ))}
          {tile.subs.map((sub) => (
            <div key={sub} className={styles.sub}>
              {sub}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
