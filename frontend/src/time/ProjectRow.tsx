/**
 * A project's row on its customer's card (the mockup's variant B): the box
 * that starts its timer, its name and its value, hours or with Bonus on its
 * bonus in the customer's currency. A value of zero is dimmed. The box is not
 * wired yet: ticket 06 makes ticking it start the timer.
 */
import { Checkbox, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import type { components } from "../api/schema";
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
  const zero = (showBonus ? project.bonus : project.hours) === 0;
  return (
    <li className={styles.row}>
      <Checkbox checked={false} disabled aria-label={`Start timer: ${project.name}`} />
      <span className={styles.name} title={project.name}>
        {project.name}
      </span>
      <span className={mergeClasses(styles.value, zero && styles.zero)}>
        {formatValue(project, showBonus, currency)}
      </span>
    </li>
  );
}
