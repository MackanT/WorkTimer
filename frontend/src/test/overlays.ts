import { screen, waitFor } from "@testing-library/react";

/**
 * An open Fluent dialog or drawer, found by its own name (aria-label, or the
 * text of its aria-labelledby title), also when Fluent's focus manager has
 * marked it aria-hidden.
 *
 * On a slow test worker in jsdom (a busy CI runner), Tabster sometimes left
 * the open modal's own surface aria-hidden: focus was already inside before it
 * had taken the modal in. A role query then never sees the dialog, however
 * long it waits, and its accessible name is empty. A browser shows the same
 * dialog accessible (checked with Playwright; e2e/shell.spec.ts opens the
 * update badge's dialog by role and name). Queries for the content inside
 * the returned element take `hidden: true`.
 */
export async function findOverlay(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = screen
      .queryAllByRole("dialog", { hidden: true })
      .find((dialog) => ownName(dialog) === name);
    if (!found) throw new Error(`No open dialog or drawer named "${name}"`);
    return found;
  });
}

/** Whether a dialog or drawer is open, aria-hidden or not. */
export function anyOverlay(): HTMLElement | null {
  return screen.queryByRole("dialog", { hidden: true });
}

function ownName(dialog: HTMLElement): string {
  const label = dialog.getAttribute("aria-label");
  if (label) return label.trim();
  const ids = (dialog.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
  return ids
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();
}
