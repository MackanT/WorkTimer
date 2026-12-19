/**
 * The Time Tracker's toolbar (the mockup's variant B): the six time spans,
 * the date range of the one chosen, and the Bonus switch. Choosing Custom
 * keeps the range shown and opens the date fields; picking a date there makes
 * the range Custom. It wraps onto more lines on a narrow window. Edit order
 * comes in build 2.
 */
import {
  makeStyles,
  mergeClasses,
  Switch,
  Tab,
  TabList,
  tokens,
} from "@fluentui/react-components";
import { useState } from "react";
import type { components } from "../api/schema";
import { DateRange } from "./DateRange";
import type { DayRange } from "./format";

/** The span a view shows; Custom has dates of its own. */
export type ViewSpan = components["schemas"]["TimeView"]["span"];

/** A span the server turns into dates. */
export type Span = Exclude<ViewSpan, "Custom">;

/** The toolbar's spans, in NiceGUI's order. */
const SPANS: readonly ViewSpan[] = ["Day", "Week", "Month", "Year", "All-Time", "Custom"];

const useStyles = makeStyles({
  toolbar: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 20px",
    padding: "8px 12px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  phone: { gap: "8px 12px" },
  spans: { flexWrap: "wrap" },
  divider: {
    alignSelf: "center",
    width: tokens.strokeWidthThin,
    height: "24px",
    backgroundColor: tokens.colorNeutralStroke2,
  },
});

export interface ToolbarProps {
  span: ViewSpan;
  /** The range shown: the span's, or the custom dates. */
  range: DayRange | undefined;
  showBonus: boolean;
  /** A span other than Custom was chosen. */
  onSpan: (span: Span) => void;
  /** A custom range: Custom chosen (with the range shown), or dates picked. */
  onCustom: (range: DayRange) => void;
  onBonus: (showBonus: boolean) => void;
  /** A narrow window: no dividers between the wrapped parts. */
  phone?: boolean;
}

export function Toolbar({
  span,
  range,
  showBonus,
  onSpan,
  onCustom,
  onBonus,
  phone = false,
}: ToolbarProps) {
  const styles = useStyles();
  const [datesOpen, setDatesOpen] = useState(false);

  const choose = (value: ViewSpan) => {
    if (value !== "Custom") {
      onSpan(value);
      return;
    }
    if (range) onCustom(range);
    setDatesOpen(true);
  };

  const divider = phone ? null : <span className={styles.divider} aria-hidden="true" />;
  return (
    <div className={mergeClasses(styles.toolbar, phone && styles.phone)}>
      <TabList
        className={styles.spans}
        size="small"
        selectedValue={span}
        onTabSelect={(_, data) => choose(data.value as ViewSpan)}
        aria-label="Time span"
      >
        {SPANS.map((value) => (
          <Tab key={value} value={value}>
            {value}
          </Tab>
        ))}
      </TabList>
      {divider}
      <DateRange range={range} open={datesOpen} onOpenChange={setDatesOpen} onPick={onCustom} />
      {divider}
      <Switch label="Bonus" checked={showBonus} onChange={(_, data) => onBonus(data.checked)} />
    </div>
  );
}
