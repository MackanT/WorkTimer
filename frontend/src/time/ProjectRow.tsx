/**
 * A project's row on its customer's card (the mockup's variant B): the box
 * that starts its timer, its name, the running timer's ticking time, and its
 * value, hours or with Bonus its bonus in the customer's currency. A value of
 * zero is dimmed.
 *
 * Ticking the box starts the timer, with the row's request id (ticket 06;
 * the same id again after a start lost to a network error); the box stays
 * ticked while the timer runs. Unticking it opens the stop dialog (ticket
 * 07): the box stays ticked until Save or Delete succeeds, and Cancel leaves
 * the timer running. A running project whose timer the running timers do not
 * list (not loaded yet, or the request failed) loads them again and opens the
 * dialog from the answer; when that fails too, a notification says so and the
 * box stays ticked.
 *
 * At its end the row's ⋮ menu (menus.tsx, spec next-ui-build-2 C10).
 *
 * In Edit order (ticket 09, decision 35) the box starts no timer and stops
 * none (a running one stays ticked and keeps running), ↑ / ↓ before the menu
 * move the row within its card, and on desktop the row drags (EditOrder.tsx's
 * SortableRow hands it `drag`), its grip at its start. The menu is disabled
 * meanwhile (C18).
 */
import { Checkbox, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import type { OpenForm } from "../forms/FormHost";
import { notify } from "../shell/notify";
import { ElapsedChip } from "../timers/RunningTimers";
import { StopDialog } from "../timers/StopDialog";
import {
  fetchRunningTimers,
  useProjectTimer,
  useStartTimer,
  type RunningTimer,
} from "../timers/useTimers";
import { DragHandle, ProjectMoves, type RowDrag, type RowEdit } from "./EditOrder";
import { formatValue } from "./format";
import { ProjectMenu } from "./menus";

type TimeCustomer = components["schemas"]["TimeCustomer"];
export type TimeProject = components["schemas"]["TimeProject"];

/** Unticking found no running timer to stop: the timers did not load. */
export const TIMER_NOT_LOADED = "The running timer could not be loaded: try again";

/** Unticking found the project's timer already stopped (elsewhere). */
function notRunningText(project: string): string {
  return `No timer is running on ${project} any more`;
}

const useStyles = makeStyles({
  row: {
    display: "flex",
    alignItems: "center",
    gap: "4px",
    minHeight: "40px",
    padding: "0 6px 0 6px",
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
    marginRight: "2px",
    whiteSpace: "nowrap",
    fontVariantNumeric: "tabular-nums",
    color: tokens.colorNeutralForeground1,
  },
  zero: { color: tokens.colorNeutralForeground3 },
  dragging: {
    backgroundColor: tokens.colorNeutralBackground1Hover,
    borderRadius: tokens.borderRadiusMedium,
    boxShadow: tokens.shadow8,
  },
});

export interface ProjectRowProps {
  /** The project's customer: the bonus is in its currency; its forms show it. */
  customer: TimeCustomer;
  project: TimeProject;
  showBonus: boolean;
  /** Opens a form (the page's FormHost): the row's menu uses it. */
  onOpenForm: OpenForm;
  /** Edit order: the row's arrows; its box starts no timer meanwhile. */
  edit?: RowEdit;
  /** Edit order on desktop: the row drags (SortableRow's parts). */
  drag?: RowDrag;
}

export function ProjectRow({
  customer,
  project,
  showBonus,
  onOpenForm,
  edit,
  drag,
}: ProjectRowProps) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const timer = useProjectTimer(project.id);
  const start = useStartTimer();
  // The timer as the box found it: the dialog stays open if it ends elsewhere meanwhile.
  const [stopping, setStopping] = useState<RunningTimer | null>(null);
  // Loading the running timers for an untick that found none.
  const [finding, setFinding] = useState(false);
  const running = project.running || timer !== undefined;
  const zero = (showBonus ? project.bonus : project.hours) === 0;

  /** The running timers loaded again, then this project's dialog; the box stays ticked meanwhile. */
  const findTimer = async () => {
    setFinding(true);
    try {
      const found = (await fetchRunningTimers(queryClient)).find(
        (t) => t.project_id === project.id,
      );
      if (found) {
        setStopping(found);
      } else {
        // Stopped elsewhere: the Time Tracker loads again and the box unticks.
        notify(notRunningText(project.name), "info");
        await queryClient.invalidateQueries({ queryKey: ["time"] });
      }
    } catch (error) {
      // A signed-out tab says so in its banner.
      if (!(error instanceof SignedOutError)) notify(TIMER_NOT_LOADED, "error");
    } finally {
      setFinding(false);
    }
  };

  const onChange = (checked: boolean) => {
    // One start per click (a click while it is on its way), one lookup per untick;
    // none in Edit order.
    if (edit || start.isPending || finding) return;
    if (checked) {
      if (!running) start.mutate(project.id);
    } else if (timer) {
      // The box stays ticked (it shows `running`) until the dialog stops the timer.
      setStopping(timer);
    } else if (running) {
      void findTimer();
    }
  };

  return (
    <li
      ref={drag?.ref}
      style={drag?.style}
      onPointerDown={drag?.onPointerDown}
      className={mergeClasses(styles.row, drag?.dragging && styles.dragging)}
    >
      {drag && <DragHandle name={project.name} drag={drag} />}
      <Checkbox
        checked={running || start.isPending}
        disabled={edit !== undefined}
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
        {formatValue(project, showBonus, customer.currency)}
      </span>
      {edit && (
        <ProjectMoves
          name={project.name}
          first={edit.first}
          last={edit.last}
          disabled={edit.busy}
          onMove={edit.onMove}
        />
      )}
      <ProjectMenu
        customer={customer}
        project={project}
        onOpenForm={onOpenForm}
        disabled={edit !== undefined}
      />
      {stopping && (
        <StopDialog key={stopping.id} timer={stopping} onClose={() => setStopping(null)} />
      )}
    </li>
  );
}
