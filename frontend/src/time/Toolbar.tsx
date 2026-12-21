/**
 * The Time Tracker's toolbar (the mockup's variant B): the six time spans,
 * the date range of the one chosen, the Bonus switch and, at its end, "Edit
 * order". Choosing Custom keeps the range shown and opens the date fields;
 * picking a date there makes the range Custom. It wraps onto more lines on a
 * narrow window.
 *
 * Beside the Bonus switch a small button shows the current bonus, "10 %"
 * ("0 %" without one today) after the mockup's percent sign (ticket 16),
 * named "Bonus 10 %: change it": it opens the Bonus drawer (spec
 * next-ui-build-3, ticket 09; decision 42). The two wrap together.
 *
 * Edit order (spec next-ui-build-2, ticket 09; decision 35) turns the page's
 * edit mode on: the button becomes "Save order" (amber), with "Cancel"
 * beside it, both disabled while the order is being saved. Meanwhile the
 * bonus button opens nothing and says why, as the cards' menus do (build 2's
 * C18).
 */
import {
  Button,
  makeStyles,
  mergeClasses,
  Switch,
  Tab,
  TabList,
  tokens,
} from "@fluentui/react-components";
import { useState } from "react";
import type { components } from "../api/schema";
import { Icon } from "../shell/icons";
import { DateRange } from "./DateRange";
import { CANCEL_ORDER, EDIT_ORDER, NOT_WHILE_EDITING, SAVE_ORDER } from "./EditOrder";
import type { DayRange } from "./format";

/** The span a view shows; Custom has dates of its own. */
export type ViewSpan = components["schemas"]["TimeView"]["span"];

/** A span the server turns into dates. */
export type Span = Exclude<ViewSpan, "Custom">;

/** The toolbar's spans, in NiceGUI's order. */
const SPANS: readonly ViewSpan[] = ["Day", "Week", "Month", "Year", "All-Time", "Custom"];

/** The bonus button's tooltip. */
export const BONUS_HINT = "Your bonus rate";

/** The bonus button's text: "10 %", "12.5 %" (the API's 2 decimals at most), "%" while not known. */
function bonusText(percent: number | null | undefined): string {
  if (percent === undefined) return "%";
  return `${String(Math.round((percent ?? 0) * 100) / 100)} %`;
}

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
  // The Bonus switch and its button, kept together when the toolbar wraps.
  bonus: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  // At the toolbar's end, on its line's right when it wraps.
  order: {
    display: "flex",
    gap: "8px",
    marginLeft: "auto",
  },
  nowrap: { whiteSpace: "nowrap" },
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
  /** The bonus today in percent; null without one; undefined while not known. */
  bonus?: number | null;
  /** The bonus button: opens the Bonus drawer. */
  onOpenBonus: () => void;
  /** Edit order is on: Save order and Cancel instead of Edit order. */
  editing: boolean;
  /** The order is being saved. */
  saving?: boolean;
  /** Nothing to order yet (the cards have not loaded): Edit order is disabled. */
  orderDisabled?: boolean;
  onEditOrder: () => void;
  onSaveOrder: () => void;
  onCancelOrder: () => void;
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
  bonus,
  onOpenBonus,
  editing,
  saving = false,
  orderDisabled = false,
  onEditOrder,
  onSaveOrder,
  onCancelOrder,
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
      <div className={styles.bonus}>
        <Switch label="Bonus" checked={showBonus} onChange={(_, data) => onBonus(data.checked)} />
        <Button
          size="small"
          className={styles.nowrap}
          icon={<Icon name="percent" size={18} />}
          aria-label={
            bonus === undefined ? "Bonus: change it" : `Bonus ${bonusText(bonus)}: change it`
          }
          title={editing ? NOT_WHILE_EDITING : BONUS_HINT}
          disabledFocusable={editing}
          onClick={onOpenBonus}
        >
          {bonusText(bonus)}
        </Button>
      </div>
      <div className={styles.order}>
        {editing ? (
          <>
            <Button className={styles.nowrap} disabled={saving} onClick={onCancelOrder}>
              {CANCEL_ORDER}
            </Button>
            <Button
              appearance="primary"
              className={styles.nowrap}
              icon={<Icon name="check" size={18} />}
              disabled={saving}
              onClick={onSaveOrder}
            >
              {SAVE_ORDER}
            </Button>
          </>
        ) : (
          <Button
            className={styles.nowrap}
            icon={<Icon name="edit" size={18} />}
            disabled={orderDisabled}
            onClick={onEditOrder}
          >
            {EDIT_ORDER}
          </Button>
        )}
      </div>
    </div>
  );
}
