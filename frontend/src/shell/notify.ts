/**
 * Notifications for the pages (spec next-ui-build-1, decision 24):
 * `notify("Timer stopped", "success")` from anywhere, a hook or not. The
 * shell's one Fluent Toaster shows them (Shell.tsx registers it here); one sent
 * before it is up waits for it. A sticky one stays until dismissed, as the
 * NiceGUI shell's warnings for timers left running.
 */

export type NotifyIntent = "info" | "success" | "warning" | "error";

export interface NotifyOptions {
  /** Stays until its Dismiss is clicked (else it goes after a few seconds). */
  sticky?: boolean;
}

export interface Notification {
  text: string;
  intent: NotifyIntent;
  sticky: boolean;
}

export type Notifier = (notification: Notification) => void;

/** The shell's Toaster. */
export const TOASTER_ID = "worktimer-notifications";

let notifier: Notifier | null = null;
let waiting: Notification[] = [];

/** Show `text` as a notification. */
export function notify(text: string, intent: NotifyIntent = "info", options: NotifyOptions = {}): void {
  const notification = { text, intent, sticky: options.sticky ?? false };
  if (notifier) notifier(notification);
  else waiting.push(notification);
}

/** The shell's Toaster shows them from now on (and those waiting). Returns its removal. */
export function setNotifier(show: Notifier): () => void {
  notifier = show;
  const pending = waiting;
  waiting = [];
  for (const notification of pending) show(notification);
  return () => {
    if (notifier === show) notifier = null;
  };
}
