/**
 * The toolbar's date range: a button showing the range of the span ("23 Feb –
 * 1 Mar 2026") that opens two date fields, From and To. Picking a day makes
 * the range Custom at once, as NiceGUI's range picker does; when a pick passes
 * the other end, that end follows. A date field reports a day while its year
 * is being typed ("0002-03-01"); only a day in a sensible year counts.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  Popover,
  PopoverSurface,
  PopoverTrigger,
  tokens,
  type InputOnChangeData,
} from "@fluentui/react-components";
import { useState, type ChangeEvent } from "react";
import { Icon } from "../shell/icons";
import { isPickedDay, pickDay, rangeLabel, type DayRange } from "./format";

const useStyles = makeStyles({
  button: {
    minWidth: "210px",
    justifyContent: "flex-start",
    fontWeight: tokens.fontWeightRegular,
    fontVariantNumeric: "tabular-nums",
  },
  fields: {
    display: "flex",
    flexWrap: "wrap",
    gap: "12px",
  },
  // The browser's own calendar and its icon, dark as the page.
  date: { colorScheme: "dark" },
});

export interface DateRangeProps {
  /** The range shown; none before the first answer. */
  range: DayRange | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** A range picked here: the page shows it as Custom. */
  onPick: (range: DayRange) => void;
}

export function DateRange({ range, open, onOpenChange, onPick }: DateRangeProps) {
  const styles = useStyles();
  const label = range ? rangeLabel(range) : "…";
  return (
    <Popover
      open={open}
      onOpenChange={(_, data) => onOpenChange(data.open)}
      positioning="below-start"
      trapFocus
    >
      <PopoverTrigger disableButtonEnhancement>
        <Button
          appearance="outline"
          className={styles.button}
          icon={<Icon name="calendar" size={16} />}
          aria-label={`Date range: ${label}`}
        >
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverSurface aria-label="Pick the dates">
        <RangeFields range={range} onPick={onPick} />
      </PopoverSurface>
    </Popover>
  );
}

/** From and To. Each keeps what is typed until it is a day, then picks it. */
function RangeFields({ range, onPick }: Pick<DateRangeProps, "range" | "onPick">) {
  const styles = useStyles();
  const [draft, setDraft] = useState({ start: range?.start ?? "", end: range?.end ?? "" });

  const change =
    (end: "start" | "end") => (_: ChangeEvent<HTMLInputElement>, data: InputOnChangeData) => {
      if (isPickedDay(data.value)) {
        const picked = pickDay(range, end, data.value);
        setDraft(picked);
        onPick(picked);
      } else {
        setDraft({ ...draft, [end]: data.value });
      }
    };

  return (
    <div className={styles.fields}>
      <Field label="From">
        <Input
          type="date"
          value={draft.start}
          onChange={change("start")}
          input={{ className: styles.date }}
        />
      </Field>
      <Field label="To">
        <Input
          type="date"
          value={draft.end}
          onChange={change("end")}
          input={{ className: styles.date }}
        />
      </Field>
    </div>
  );
}
