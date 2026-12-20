/**
 * The Disable confirmations (spec next-ui-build-2, ticket 03; decisions 30 and
 * 33; the mockup's Disable dialog): a small centred Fluent alert dialog, not a
 * drawer, opened by "Disable project" in a row's ⋮ menu and "Disable customer"
 * in a card's.
 *
 * "Disable <name>?" says what happens — "It disappears from the Time Tracker.
 * Add project can enable it again." (a customer's: "Add customer can enable it
 * again. Your tracker connection restarts."; spec next-ui-build-3, ticket 04,
 * decision 43) — over Cancel and Disable. While a timer runs
 * on the project, or on any of the customer's projects (the running timers,
 * or the card's own rows), it says so instead and offers only Close: the
 * timer is stopped first. The server checks again, and its refusal (a timer
 * started elsewhere meanwhile) shows its message, with only Close.
 *
 * Disable posts with a request id (C2): a retry after a network error sends
 * the lost request's. Success notifies "<name> disabled" (a customer's adds
 * "· your tracker connection restarts"), closes the dialog, and the cards
 * load again without it; any other failure keeps the dialog open with its
 * message. Escape and Cancel close it while nothing is being sent.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  makeStyles,
  MessageBar,
  MessageBarBody,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import {
  TIMERS_KEY,
  useRequestId,
  useRunningTimers,
  type RunningTimer,
} from "../timers/useTimers";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

/** What to disable: one of a customer's projects, or the customer. */
export type DisableTarget =
  | { kind: "project"; customer: TimeCustomer; project: TimeProject }
  | { kind: "customer"; customer: TimeCustomer };

export const DISABLE_PROJECT_TEXT =
  "It disappears from the Time Tracker. Add project can enable it again.";
export const DISABLE_CUSTOMER_TEXT =
  "It disappears from the Time Tracker. Add customer can enable it again.";
export const RESTART_TEXT = "Your tracker connection restarts.";
export const STOP_PROJECT_TEXT = "Stop its timer first, then disable the project.";

/** The dialog's title before disabling `name`. */
function disableTitle(name: string): string {
  return `Disable ${name}?`;
}

/** The notification after `target` was disabled. */
function disabledText(target: DisableTarget): string {
  return target.kind === "project"
    ? `${target.project.name} disabled`
    : `${target.customer.name} disabled · your tracker connection restarts`;
}

/** The title and text while a timer runs on `project`. */
function runningTexts(target: DisableTarget, project: string): [string, string] {
  if (target.kind === "project") return [`${project}'s timer is running`, STOP_PROJECT_TEXT];
  return [
    `A timer runs on ${target.customer.name}`,
    `${project}'s timer is running. Stop it first, then disable the customer.`,
  ];
}

/**
 * The project a timer runs on, of those `target` covers: the project itself,
 * or the first of the customer's (disabled ones too, from the running
 * timers); undefined when none runs.
 */
function runningProject(
  target: DisableTarget,
  timers: RunningTimer[] | undefined,
): string | undefined {
  if (target.kind === "project") {
    const { project } = target;
    const runs = project.running || (timers ?? []).some((t) => t.project_id === project.id);
    return runs ? project.name : undefined;
  }
  const { customer } = target;
  return (
    (timers ?? []).find((t) => t.customer_id === customer.id)?.project_name ??
    customer.projects.find((p) => p.running)?.name
  );
}

const useStyles = makeStyles({
  surface: { maxWidth: "min(420px, calc(100vw - 32px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground2 },
  danger: {
    backgroundColor: tokens.colorStatusDangerBackground3,
    color: tokens.colorNeutralForegroundStaticInverted,
    border: `${tokens.strokeWidthThin} solid transparent`,
    ":hover": {
      backgroundColor: tokens.colorStatusDangerBackground3Hover,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":hover:active": {
      backgroundColor: tokens.colorStatusDangerBackground3Pressed,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":disabled": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
    ":disabled:hover": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
  },
});

export interface DisableDialogProps {
  target: DisableTarget;
  /** The dialog closes: after a disable, or on Cancel, Close or Escape. */
  onClose: () => void;
}

export function DisableDialog({ target, onClose }: DisableDialogProps) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  const timers = useRunningTimers();
  // The server's refusal: a timer runs that this page did not know of.
  const [refused, setRefused] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The callbacks are the mutation's own, not mutate()'s: a disabled project's
  // row, and with it this dialog, is gone once the cards have loaded again.
  const disable = useMutation({
    mutationFn: () => {
      return target.kind === "project"
        ? api.post("/api/projects/{project_id}/disable", {
            path: { project_id: target.project.id },
            body: requestId.stamp(`POST /api/projects/${target.project.id}/disable`, {}),
          })
        : api.post("/api/customers/{customer_id}/disable", {
            path: { customer_id: target.customer.id },
            body: requestId.stamp(`POST /api/customers/${target.customer.id}/disable`, {}),
          });
    },
    onSuccess: () => {
      notify(disabledText(target), "success");
      onClose();
    },
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (failure instanceof SignedOutError) return;
      if (failure instanceof ApiError && failure.status === 409) setRefused(failure.message);
      else setError(errorMessage(failure));
    },
    onSettled: (_, failure) => {
      requestId.settle(failure);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["time"] }),
        queryClient.invalidateQueries({ queryKey: ["customer-projects"] }),
        queryClient.invalidateQueries({ queryKey: TIMERS_KEY }),
      ]);
    },
  });
  const busy = disable.isPending;

  const name = target.kind === "project" ? target.project.name : target.customer.name;
  const running = refused === null ? runningProject(target, timers.data) : undefined;
  const blocked = refused !== null || running !== undefined;
  const [title, text] =
    running !== undefined
      ? runningTexts(target, running)
      : [
          disableTitle(name),
          target.kind === "project"
            ? DISABLE_PROJECT_TEXT
            : `${DISABLE_CUSTOMER_TEXT} ${RESTART_TEXT}`,
        ];

  return (
    <Dialog
      modalType="alert"
      open
      onOpenChange={(_, data) => {
        if (!data.open && !busy) onClose();
      }}
    >
      <DialogSurface className={styles.surface}>
        <DialogBody>
          <DialogTitle>{title}</DialogTitle>
          <DialogContent className={styles.content}>
            {refused !== null ? (
              <MessageBar intent="error">
                <MessageBarBody>{refused}</MessageBarBody>
              </MessageBar>
            ) : (
              <p className={styles.text}>{text}</p>
            )}
            {error && !blocked && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            {blocked ? (
              <Button appearance="primary" onClick={onClose}>
                Close
              </Button>
            ) : (
              <>
                <Button disabled={busy} onClick={onClose}>
                  Cancel
                </Button>
                <Button
                  className={styles.danger}
                  disabled={busy}
                  onClick={() => {
                    setError(null);
                    disable.mutate();
                  }}
                >
                  Disable
                </Button>
              </>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
