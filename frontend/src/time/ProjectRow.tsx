/**
 * A project's row on its customer's card (the mockup's variant B): the box
 * that starts its timer, its name, the running timer's ticking time, and its
 * value, hours or with Bonus its bonus in the customer's currency. A value of
 * zero is dimmed.
 *
 * Ticking the box starts the timer, with a request id made for that click
 * (ticket 06); the box stays ticked while the timer runs. Unticking it stops
 * nothing yet: the stop dialog comes with ticket 07.
 */
import { Checkbox, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { components } from "../api/schema";
import { ElapsedChip } from "../timers/RunningTimers";
import { newRequestId, useProjectTimer, useStartTimer } from "../timers/useTimers";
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
  const running = project.running || timer !== undefined;
  const zero = (showBonus ? project.bonus : project.hours) === 0;

  const onChange = (checked: boolean) => {
    // One start per click; a click while it is on its way, or on a running
    // timer's box, does nothing (yet: ticket 07 stops it).
    if (!checked || running || start.isPending) return;
    start.mutate({ projectId: project.id, requestId: newRequestId() });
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
    </li>
  );
}
