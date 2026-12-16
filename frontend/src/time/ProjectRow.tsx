/**
 * A project's row on its customer's card (the mockup's variant B): the box
 * that starts its timer, its name, the running timer's ticking time, and its
 * value, hours or with Bonus its bonus in the customer's currency. A value of
 * zero is dimmed.
 *
 * Ticking the box starts the timer, with a request id made for that click
 * (ticket 06); the box stays ticked while the timer runs. Unticking it opens
 * the stop dialog (ticket 07): the box stays ticked until Save or Delete
 * succeeds, and Cancel leaves the timer running.
 */
import { Checkbox, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useState } from "react";
import type { components } from "../api/schema";
import { ElapsedChip } from "../timers/RunningTimers";
import { StopDialog } from "../timers/StopDialog";
import {
  newRequestId,
  useProjectTimer,
  useStartTimer,
  type RunningTimer,
} from "../timers/useTimers";
import { formatValue } from "./format";

export type TimeProject = components["schemas"]["TimeProject"];

const useStyles = makeStyles({
  row: {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    minHeight: "40px",
    padding: "0 16px 0 6px",
  },
  name: {
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  chip: { display: "flex", flexShrink: 0, marginRight: "8px" },
  value: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    fontVariantNumeric: "tabular-nums",
    color: tokens.colorNeutralForeground1,
  },
  zero: { color: tokens.colorNeutralForeground3 },
});

export interface ProjectRowProps {
  project: TimeProject;
  showBonus: boolean;
  /** The customer's currency: the bonus is in it. */
  currency: string;
}

export function ProjectRow({ project, showBonus, currency }: ProjectRowProps) {
  const styles = useStyles();
  const timer = useProjectTimer(project.id);
  const start = useStartTimer();
  // The timer as the box found it: the dialog stays open if it ends elsewhere meanwhile.
  const [stopping, setStopping] = useState<RunningTimer | null>(null);
  const running = project.running || timer !== undefined;
  const zero = (showBonus ? project.bonus : project.hours) === 0;

  const onChange = (checked: boolean) => {
    if (start.isPending) return; // one start per click: a click while it is on its way
    if (checked) {
      if (!running) start.mutate({ projectId: project.id, requestId: newRequestId() });
    } else if (timer) {
      // The box stays ticked (it shows `running`) until the dialog stops the timer.
      setStopping(timer);
    }
  };

  return (
    <li className={styles.row}>
      <Checkbox
        checked={running || start.isPending}
        onChange={(_, data) => onChange(data.checked === true)}
        aria-label={running ? `Timer running: ${project.name}` : `Start timer: ${project.name}`}
      />
      <span className={styles.name} title={project.name}>
        {project.name}
      </span>
      {timer && (
        <span className={styles.chip}>
          <ElapsedChip timer={timer} />
        </span>
      )}
      <span className={mergeClasses(styles.value, zero && styles.zero)}>
        {formatValue(project, showBonus, currency)}
      </span>
      {stopping && (
        <StopDialog key={stopping.id} timer={stopping} onClose={() => setStopping(null)} />
      )}
    </li>
  );
}
