import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  BACK_UP_NOW,
  BACKED_UP,
  BACKUP_HEAD,
  BackupsCard,
  CANCEL,
  INTRO,
  NO_BACKUPS,
  NOW_HEAD,
  RESTORE,
  RESTORE_TEXT,
  RESTORING,
  STAYS_TEXT,
  TITLE,
} from "./BackupsCard";

type Backup = components["schemas"]["Backup"];
type DataCounts = components["schemas"]["DataCounts"];
type RestorePreview = components["schemas"]["RestorePreview"];
type Restored = components["schemas"]["Restored"];

// The mockup's backups, as GET /api/data/backups answers them: times in the
// user's zone (Stockholm, +01:00), newest first.
const DEC_23: Backup = {
  name: "worktimer_2026-12-23_153112.json.gz",
  created: "2026-12-23T15:31:12.481516+01:00",
  tag: null,
  size: 428_032,
};
const DEC_18: Backup = {
  name: "worktimer_2026-12-18_174005_before-import.json.gz",
  created: "2026-12-18T17:40:05+01:00",
  tag: "before-import",
  size: 411_648,
};
const NOV_30: Backup = {
  name: "worktimer_2026-11-30_160501_before-restore.json.gz",
  created: "2026-11-30T16:05:01+01:00",
  tag: "before-restore",
  size: 12_998_000,
};
/** What Back up now writes. */
const NEW: Backup = {
  name: "worktimer_2026-12-23_154210.json.gz",
  created: "2026-12-23T15:42:10.000001+01:00",
  tag: null,
  size: 430_000,
};
/** What a restore saves first. */
const BEFORE: Backup = {
  name: "worktimer_2026-12-23_154330_before-restore.json.gz",
  created: "2026-12-23T15:43:30+01:00",
  tag: "before-restore",
  size: 431_000,
};

const NOW_COUNTS: DataCounts = {
  customers: 5,
  projects: 14,
  time_entries: 1204,
  trackers: 2,
  saved_queries: 3,
};
const BACKUP_COUNTS: DataCounts = {
  customers: 5,
  projects: 13,
  time_entries: 1192,
  trackers: 2,
  saved_queries: 2,
};
const PREVIEW: RestorePreview = {
  now: NOW_COUNTS,
  backup: BACKUP_COUNTS,
  running: 0,
  notes: [],
  problems: [],
};

const DEC_23_TITLE = "Restore the backup of 23 Dec 2026, 15:31?";
const RESTORED_DEC_23 =
  "Restored the backup of 23 Dec 2026, 15:31. What you had is saved first, tagged Before restore.";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The made-up server: what it holds now, and what it was asked. */
interface Server {
  backups: Backup[];
  /** GET /api/data/backups's answer in place of the list. */
  list?: () => Response | Promise<Response>;
  /** POST /api/data/backups's answer; by default NEW, put at the top. */
  backUp?: () => Response | Promise<Response>;
  /** What GET .../restore answers for every backup. */
  preview: RestorePreview;
  /** GET .../restore's answer in place of the preview. */
  previewAnswer?: () => Response | Promise<Response>;
  /** POST .../restore's answer; by default BEFORE put at the top, and the backup's counts. */
  restore?: () => Response | Promise<Response>;
  asked: { method: string; path: string }[];
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockServer(changes: Partial<Server> = {}) {
  server = { backups: [DEC_23, DEC_18, NOV_30], preview: PREVIEW, asked: [], ...changes };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = decodeURIComponent(new URL(String(input), "http://localhost").pathname);
      const method = init?.method ?? "GET";
      server.asked.push({ method, path });
      if (path === "/api/data/backups") {
        if (method === "GET") return server.list?.() ?? json(server.backups);
        if (server.backUp) return server.backUp();
        server.backups = [NEW, ...server.backups];
        return json(NEW, 201);
      }
      const restore = /^\/api\/data\/backups\/([^/]+)\/restore$/.exec(path);
      if (restore && method === "GET") return server.previewAnswer?.() ?? json(server.preview);
      if (restore && method === "POST") {
        if (server.restore) return server.restore();
        server.backups = [BEFORE, ...server.backups];
        const answer: Restored = { counts: server.preview.backup, before_restore: BEFORE };
        return json(answer);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function asked(method: string, path: string): number {
  return server.asked.filter((call) => call.method === method && call.path === path).length;
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

function renderCard() {
  const queryClient = createQueryClient();
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={theme}>
        <BackupsCard />
      </FluentProvider>
    </QueryClientProvider>,
  );
  const card = screen.getByRole("region", { name: TITLE });
  return { card, invalidated };
}

const LIST_NAME = "Your backups, newest first";

/**
 * The list's rows, each as its cells' texts: the list's content, also while
 * the Restore dialog is open or has just closed. Fluent's focus manager marks
 * the rest of the page aria-hidden while an alert is open, a moment late, and
 * in jsdom on a busy machine it sometimes leaves that on after the dialog has
 * gone (seen 3 times in 16 loaded runs, still there 12 s later), so a role
 * query without `hidden: true` misses the table then, however long it waits.
 * That the list is reachable after a restore is e2e's to check, in a browser
 * (e2e/settings-data-backups.spec.ts).
 */
function rows(card: HTMLElement): string[][] {
  const table = within(card).getByRole("table", { name: LIST_NAME, hidden: true });
  return within(table)
    .getAllByRole("row", { hidden: true })
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell", { hidden: true })
        .map((cell) => cell.textContent ?? ""),
    );
}

/**
 * The open alert dialog named `name`, also when Fluent's focus manager has
 * marked it aria-hidden in jsdom (as src/test/overlays.ts finds a dialog).
 */
async function findAlert(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = screen.queryAllByRole("alertdialog", { hidden: true }).find((dialog) => {
      const ids = (dialog.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
      const label = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      return label.trim() === name;
    });
    if (!found) throw new Error(`No open alert dialog named "${name}"`);
    return found;
  });
}

function anyAlert(): HTMLElement | null {
  return screen.queryByRole("alertdialog", { hidden: true });
}

/** Opens the Restore dialog of the backup of `when`, its preview loaded. */
async function openRestore(card: HTMLElement, when: string, title: string) {
  const user = userEvent.setup();
  await user.click(
    await within(card).findByRole("button", { name: `Restore the backup of ${when}` }),
  );
  const dialog = await findAlert(title);
  const q = within(dialog);
  return {
    user,
    dialog,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    buttons: () => q.queryAllByRole("button", { hidden: true }).map((button) => button.textContent),
    counts: () =>
      within(q.getByRole("table", { name: "Your account now and in the backup", hidden: true }))
        .getAllByRole("row", { hidden: true })
        .map((row) => [...row.children].map((cell) => cell.textContent ?? "")),
  };
}

describe("the card", () => {
  it("is its region, with the title, text and Back up now, while the list loads", () => {
    mockServer({ list: () => new Promise<Response>(() => {}) });

    const { card } = renderCard();

    expect(within(card).getByRole("heading", { level: 3, name: TITLE })).toBeInTheDocument();
    expect(card).toHaveTextContent(INTRO);
    expect(within(card).getByRole("button", { name: BACK_UP_NOW })).toBeEnabled();
    expect(within(card).getByText("Loading…")).toBeInTheDocument();
  });

  it("keeps its region and says why when the list cannot be had", async () => {
    mockServer({ list: () => json({ detail: "Not found" }, 404) });

    const { card } = renderCard();

    expect(await within(card).findByText("Not found")).toBeInTheDocument();
    expect(within(card).getByRole("heading", { level: 3, name: TITLE })).toBeInTheDocument();
    expect(within(card).queryByRole("table")).toBeNull();
  });

  it('says "No backups yet." without one', async () => {
    mockServer({ backups: [] });

    const { card } = renderCard();

    expect(await within(card).findByText(NO_BACKUPS)).toBeInTheDocument();
    expect(within(card).queryByRole("table")).toBeNull();
  });
});

describe("the list", () => {
  it("shows each backup's date in the user's zone, its tag, file name and size", async () => {
    mockServer();

    const { card } = renderCard();

    await within(card).findByRole("table", { name: LIST_NAME });
    expect(rows(card)).toEqual([
      ["23 Dec 2026, 15:31" + DEC_23.name, "418 KB", RESTORE],
      ["18 Dec 2026, 17:40Before import" + DEC_18.name, "402 KB", RESTORE],
      ["30 Nov 2026, 16:05Before restore" + NOV_30.name, "12.4 MB", RESTORE],
    ]);
    // The time as the API gives it, in the user's zone, not the browser's.
    const time = within(card).getByText("23 Dec 2026, 15:31");
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("dateTime", DEC_23.created);
    expect(
      within(card)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual(["Backup", "Size", "Actions"]);
  });

  it("downloads each backup by a link that names it", async () => {
    mockServer();

    const { card } = renderCard();

    const link = await within(card).findByRole("link", {
      name: "Download the backup of 18 Dec 2026, 17:40",
    });
    expect(link).toHaveAttribute("href", `/api/data/backups/${DEC_18.name}`);
    expect(link).toHaveAttribute("download", DEC_18.name);
    expect(within(card).getAllByRole("link")).toHaveLength(3);
  });
});

describe("Back up now", () => {
  it('takes a backup, notifies "Backup saved", and the list shows it at the top', async () => {
    mockServer();
    const user = userEvent.setup();
    const { card } = renderCard();
    await within(card).findByRole("table");

    await user.click(within(card).getByRole("button", { name: BACK_UP_NOW }));

    await waitFor(() => expect(rows(card)[0][0]).toBe("23 Dec 2026, 15:42" + NEW.name));
    expect(rows(card)).toHaveLength(4);
    expect(notifications).toEqual([{ text: BACKED_UP, intent: "success", sticky: false }]);
    expect(asked("POST", "/api/data/backups")).toBe(1);
    // And the list loads again: the oldest may have been pruned.
    await waitFor(() => expect(asked("GET", "/api/data/backups")).toBe(2));
  });

  it("puts the first backup in place of the empty state", async () => {
    mockServer({ backups: [] });
    const user = userEvent.setup();
    const { card } = renderCard();
    await within(card).findByText(NO_BACKUPS);

    await user.click(within(card).getByRole("button", { name: BACK_UP_NOW }));

    await waitFor(() =>
      expect(rows(card)).toEqual([["23 Dec 2026, 15:42" + NEW.name, "420 KB", RESTORE]]),
    );
    expect(within(card).queryByText(NO_BACKUPS)).toBeNull();
  });

  it("notifies a backup that failed", async () => {
    mockServer({ backUp: () => json({ detail: "Backup failed: disk full" }, 500) });
    const user = userEvent.setup();
    const { card } = renderCard();
    await within(card).findByRole("table");

    await user.click(within(card).getByRole("button", { name: BACK_UP_NOW }));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "Backup failed: disk full", intent: "error", sticky: false },
      ]),
    );
    expect(rows(card)).toHaveLength(3);
  });
});

describe("the Restore dialog", () => {
  it("asks in the mockup's words, the account now beside the backup", async () => {
    mockServer();
    const { card } = renderCard();

    const { dialog, buttons, counts } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);

    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent(RESTORE_TEXT);
    // The mockup's words: the account is replaced, and a backup of it is saved first.
    expect(dialog).toHaveTextContent("Everything in your account is replaced by this backup.");
    expect(dialog).toHaveTextContent("A backup of what you have now is saved first");
    expect(dialog).toHaveTextContent(STAYS_TEXT);
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)).toHaveTextContent(
      RESTORE_TEXT,
    );
    await waitFor(() =>
      expect(counts()).toEqual([
        ["", NOW_HEAD, BACKUP_HEAD],
        ["Customers", "5", "5"],
        ["Projects", "14", "13"],
        ["Time entries", "1,204", "1,192"],
        ["Trackers", "2", "2"],
        ["Saved queries", "3", "2"],
      ]),
    );
    expect(dialog).not.toHaveTextContent("running in this backup");
    expect(buttons()).toEqual([CANCEL, RESTORE]);
    expect(asked("GET", `/api/data/backups/${DEC_23.name}/restore`)).toBe(1);
    expect(asked("POST", `/api/data/backups/${DEC_23.name}/restore`)).toBe(0);
  });

  it("closes only with Cancel: Escape leaves it open, and nothing is restored", async () => {
    mockServer();
    const { card } = renderCard();
    const { user, dialog, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());

    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
    expect(anyAlert()).not.toBeNull();

    await user.click(button(CANCEL));
    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(server.asked.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("names the backup by its date in the title, a tagged one too", async () => {
    mockServer();
    const { card } = renderCard();

    await openRestore(card, "30 Nov 2026, 16:05", "Restore the backup of 30 Nov 2026, 16:05?");

    expect(asked("GET", `/api/data/backups/${NOV_30.name}/restore`)).toBe(1);
  });

  it("says a timer running in the backup runs again from its start", async () => {
    mockServer({ preview: { ...PREVIEW, running: 1 } });
    const { card } = renderCard();

    const { dialog } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "1 timer was running in this backup; it runs again from its start.",
      ),
    );
  });

  it("says so of several timers too", async () => {
    mockServer({ preview: { ...PREVIEW, running: 3 } });
    const { card } = renderCard();

    const { dialog } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);

    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "3 timers were running in this backup; they run again from their start.",
      ),
    );
  });

  it("shows the notes, and the problems, which disable Restore", async () => {
    mockServer({
      preview: {
        ...PREVIEW,
        notes: ["Its tracker tokens can't be read by this server: enter them again"],
        problems: ["A time entry names a project that isn't in the file"],
      },
    });
    const { card } = renderCard();

    const { dialog, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);

    const problems = await waitFor(() =>
      within(dialog).getByRole("list", { name: "Problems", hidden: true }),
    );
    expect(problems).toHaveTextContent("✖ A time entry names a project that isn't in the file");
    expect(within(dialog).getByRole("list", { name: "Notes", hidden: true })).toHaveTextContent(
      "• Its tracker tokens can't be read by this server: enter them again",
    );
    expect(button(RESTORE)).toBeDisabled();
    expect(button(CANCEL)).toBeEnabled();
  });

  it("keeps Restore disabled until the preview is there, and says why it is not", async () => {
    mockServer({
      previewAnswer: () => json({ detail: "This backup can't be read: bad gzip" }, 409),
    });
    const { card } = renderCard();

    const { dialog, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);

    expect(button(RESTORE)).toBeDisabled();
    await waitFor(() => expect(dialog).toHaveTextContent("This backup can't be read: bad gzip"));
    expect(button(RESTORE)).toBeDisabled();
    expect(within(dialog).queryByRole("table", { hidden: true })).toBeNull();
  });
});

describe("Restore", () => {
  it("restores, notifies, closes, lists the new backup and loads every query again", async () => {
    let answer: (response: Response) => void = () => {};
    mockServer({
      restore: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const { card, invalidated } = renderCard();
    const { user, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());

    await user.click(button(RESTORE));

    // While it runs: neither button, and no preview asked again.
    await waitFor(() => expect(button(RESTORING)).toBeDisabled());
    expect(button(CANCEL)).toBeDisabled();
    server.backups = [BEFORE, ...server.backups];
    answer(json({ counts: BACKUP_COUNTS, before_restore: BEFORE } satisfies Restored));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(notifications).toEqual([{ text: RESTORED_DEC_23, intent: "success", sticky: false }]);
    expect(rows(card)[0][0]).toBe("23 Dec 2026, 15:43Before restore" + BEFORE.name);
    expect(rows(card)).toHaveLength(4);
    expect(asked("POST", `/api/data/backups/${DEC_23.name}/restore`)).toBe(1);
    // Everything: the account changed.
    expect(invalidated).toHaveBeenCalledWith();
    await waitFor(() => expect(asked("GET", "/api/data/backups")).toBe(2));
    expect(asked("GET", `/api/data/backups/${DEC_23.name}/restore`)).toBe(1);
  });

  it("shows a refusal (409) as a warning with its text, and loads the preview again", async () => {
    const refusal = "This backup can't be restored: a time entry names a missing project";
    mockServer({
      restore: () => {
        server.preview = { ...PREVIEW, problems: ["a time entry names a missing project"] };
        return json({ detail: refusal, problems: server.preview.problems }, 409);
      },
    });
    const { card } = renderCard();
    const { user, dialog, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());

    await user.click(button(RESTORE));

    await waitFor(() =>
      expect(notifications).toEqual([{ text: refusal, intent: "warning", sticky: false }]),
    );
    await waitFor(() => expect(dialog).toHaveTextContent("✖ a time entry names a missing project"));
    expect(button(RESTORE)).toBeDisabled();
    expect(asked("GET", `/api/data/backups/${DEC_23.name}/restore`)).toBe(2);
    expect(rows(card)).toHaveLength(3);
  });

  it("shows another restore running as a warning too", async () => {
    mockServer({
      restore: () => json({ detail: "An import or restore is already running" }, 409),
    });
    const { card } = renderCard();
    const { user, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());

    await user.click(button(RESTORE));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "An import or restore is already running", intent: "warning", sticky: false },
      ]),
    );
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());
  });

  it("keeps the dialog open with any other failure's message", async () => {
    mockServer({
      restore: () => json({ detail: "Restore failed: the database went away" }, 500),
    });
    const { card } = renderCard();
    const { user, dialog, button } = await openRestore(card, "23 Dec 2026, 15:31", DEC_23_TITLE);
    await waitFor(() => expect(button(RESTORE)).toBeEnabled());

    await user.click(button(RESTORE));

    await waitFor(() => expect(dialog).toHaveTextContent("Restore failed: the database went away"));
    expect(anyAlert()).not.toBeNull();
    expect(notifications).toEqual([]);
    expect(button(RESTORE)).toBeEnabled();
  });
});
