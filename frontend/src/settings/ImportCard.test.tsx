import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import { BACKUPS_KEY } from "./dataKeys";
import {
  CANCEL,
  CHECKING,
  CHOOSE,
  CHOOSE_INPUT,
  DIFFERS,
  EXPIRED,
  EXPIRY_MS,
  FILE_HEAD,
  FIX_IN_5X,
  IMPORT,
  IMPORTING,
  ImportCard,
  INTRO,
  MATCHED,
  MAX_BYTES,
  NO_PROBLEMS,
  NOTHING_WRITTEN,
  NOW_HEAD,
  REPLACE,
  REPLACE_HELP,
  SAVED_FIRST,
  STAYS_TEXT,
  TITLE,
  TOO_LARGE,
} from "./ImportCard";

type AccountImported = components["schemas"]["AccountImported"];
type Backup = components["schemas"]["Backup"];
type DataCounts = components["schemas"]["DataCounts"];
type ImportPreview = components["schemas"]["ImportPreview"];

// The mockup's numbers: a 5.x zip of 6 customers into an account of 5.
const FILE_COUNTS: DataCounts = {
  customers: 6,
  projects: 17,
  time_entries: 1204,
  trackers: 2,
  saved_queries: 4,
};
const NOW_COUNTS: DataCounts = {
  customers: 5,
  projects: 14,
  time_entries: 193,
  trackers: 2,
  saved_queries: 3,
};
const ZIP_PREVIEW: ImportPreview = {
  kind: "5.x data folder (zip)",
  file: FILE_COUNTS,
  now: NOW_COUNTS,
  note_files: 8,
  settings_files: 3,
  notes: ["Tracker tokens that couldn't be read here — re-enter them in Settings: Acme Jira"],
  problems: [],
  account_empty: false,
  expires: "2026-12-23T16:12:00+01:00",
};
/** A WorkTimer backup: no notes or settings files. */
const BACKUP_PREVIEW: ImportPreview = {
  ...ZIP_PREVIEW,
  kind: "v6 export",
  file: NOW_COUNTS,
  note_files: 0,
  settings_files: 0,
  notes: [],
};
const EMPTY_ACCOUNT: ImportPreview = {
  ...BACKUP_PREVIEW,
  now: { customers: 0, projects: 0, time_entries: 0, trackers: 0, saved_queries: 0 },
  account_empty: true,
};
const PROBLEMS = [
  "Time entry 412 has no start time",
  "Bonus period 3 ends (2024-01-01) before it starts (2024-02-01) — fix it in 5.x",
];

/** What the before-import backup is listed as. */
const BEFORE: Backup = {
  name: "worktimer_2026-12-23_154210_before-import.json.gz",
  created: "2026-12-23T15:42:10+01:00",
  tag: "before-import",
  size: 428_032,
};
const OLD: Backup = {
  name: "worktimer_2026-12-23_153112.json.gz",
  created: "2026-12-23T15:31:12+01:00",
  tag: null,
  size: 411_648,
};
const IMPORTED: AccountImported = {
  customers: [
    {
      customer: "Granvik Logistik",
      entries_before: 1004,
      entries_after: 1004,
      hours_before: 3012.5,
      hours_after: 3012.5,
      cost_before: 3012500,
      cost_after: 3012500,
      match: true,
    },
    {
      customer: "Nordvik Konsult",
      entries_before: 200,
      entries_after: 200,
      hours_before: 46.25,
      hours_after: 46.25,
      cost_before: 46250.5,
      cost_after: 46250.5,
      match: true,
    },
  ],
  matched: true,
  counts: FILE_COUNTS,
  note_files: 8,
  settings_files: 3,
  before_import: BEFORE,
  warning: null,
};

const IMPORTED_TEXT = "Imported 6 customers, 17 projects and 1,204 time entries.";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The made-up server: what it answers, and what it was asked. */
interface Server {
  /** POST /api/data/import's answer for the file it got. */
  upload: (file: File) => Response | Promise<Response>;
  /** POST /api/data/import/confirm's answer. */
  confirm: (body: { replace: boolean }) => Response | Promise<Response>;
  /** DELETE /api/data/import's answer. */
  cancel: () => Response | Promise<Response>;
  asked: { method: string; path: string; body?: unknown }[];
  /** The files uploaded, as the multipart field `file` held them. */
  files: File[];
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockServer(changes: Partial<Omit<Server, "asked" | "files">> = {}) {
  server = {
    upload: () => json(ZIP_PREVIEW),
    confirm: () => json(IMPORTED),
    cancel: () => new Response(null, { status: 204 }),
    asked: [],
    files: [],
    ...changes,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      if (path === "/api/data/import" && method === "POST") {
        const body = init?.body;
        if (!(body instanceof FormData)) return json({ detail: "Not multipart" }, 400);
        const file = body.get("file");
        if (!(file instanceof File) || [...body.keys()].length !== 1) {
          return json({ detail: "Send one file as multipart/form-data, in the field file" }, 400);
        }
        server.asked.push({ method, path });
        server.files.push(file);
        return server.upload(file);
      }
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      server.asked.push({ method, path, body });
      if (path === "/api/data/import" && method === "DELETE") return server.cancel();
      if (path === "/api/data/import/confirm" && method === "POST") return server.confirm(body);
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function asked(method: string, path: string) {
  return server.asked.filter((call) => call.method === method && call.path === path);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
});

function renderCard() {
  const queryClient = createQueryClient();
  queryClient.setQueryData<Backup[]>(BACKUPS_KEY, [OLD]);
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={theme}>
        <ImportCard />
      </FluentProvider>
    </QueryClientProvider>,
  );
  const card = screen.getByRole("region", { name: TITLE });
  return { card, queryClient, invalidated };
}

/** A file to choose, `size` bytes as the browser says. */
function aFile(name = "worktimer_5x.zip", size?: number): File {
  const file = new File(["made-up"], name);
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  return file;
}

/** Chooses `file` in the card, and waits for its preview. */
async function choose(card: HTMLElement, file = aFile("worktimer_5x.zip", 2_516_582)) {
  const user = userEvent.setup();
  await user.upload(within(card).getByLabelText(CHOOSE_INPUT), file);
  await within(card).findByText(new RegExp(NOTHING_WRITTEN));
  const q = within(card);
  return {
    user,
    button: (name: string) => q.getByRole("button", { name }),
    counts: () =>
      within(q.getByRole("table", { name: "In the file and in your account now" }))
        .getAllByRole("row")
        .map((row) => [...row.children].map((cell) => cell.textContent ?? "")),
  };
}

/** The preview's first line: the file's kind, name and size, and that nothing is written yet. */
function firstLine(card: HTMLElement): string {
  return within(card).getByText(new RegExp(NOTHING_WRITTEN)).textContent ?? "";
}

/** The result's customer rows, each as its cells' texts. */
function resultRows(card: HTMLElement): string[][] {
  const table = within(card).getByRole("table", {
    name: "Each customer in the file and in your account now",
  });
  return within(table)
    .getAllByRole("row")
    .slice(2)
    .map((row) => [...row.children].map((cell) => cell.textContent ?? ""));
}

describe("the card", () => {
  it("is its region with the mockup's text and Choose a file…, asking nothing", () => {
    mockServer();

    const { card } = renderCard();

    expect(within(card).getByRole("heading", { level: 3, name: TITLE })).toBeInTheDocument();
    expect(card).toHaveTextContent(INTRO);
    expect(card).toHaveTextContent("Up to 95 MB.");
    expect(card).toHaveTextContent(
      "From a WorkTimer backup (.json.gz), an older WorkTimer's database (.db), or a zip of a " +
        "5.x install with its notes and settings.",
    );
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("opens the browser's file picker from Choose a file…", async () => {
    mockServer();
    const user = userEvent.setup();
    const { card } = renderCard();
    const input = within(card).getByLabelText<HTMLInputElement>(CHOOSE_INPUT);
    const click = vi.spyOn(input, "click");

    await user.click(within(card).getByRole("button", { name: CHOOSE }));

    expect(click).toHaveBeenCalledOnce();
    expect(input).toHaveAttribute("type", "file");
    expect(input).toHaveAttribute("accept", ".gz,.db,.zip");
    expect(input).not.toBeVisible();
  });
});

describe("choosing a file", () => {
  it("uploads it as multipart and shows its preview against the account now", async () => {
    mockServer();
    const { card } = renderCard();

    const { counts, button } = await choose(card);

    expect(server.files.map((file) => file.name)).toEqual(["worktimer_5x.zip"]);
    expect(asked("POST", "/api/data/import")).toHaveLength(1);
    expect(firstLine(card)).toBe(
      `WorkTimer 5.x data folder (zip) · worktimer_5x.zip · 2.4 MB · ${NOTHING_WRITTEN}`,
    );
    expect(counts()).toEqual([
      ["", FILE_HEAD, NOW_HEAD],
      ["Customers", "6", "5"],
      ["Projects", "17", "14"],
      ["Time entries", "1,204", "193"],
      ["Trackers", "2", "2"],
      ["Saved queries", "4", "3"],
    ]);
    expect(card).toHaveTextContent(`Its 8 notes and 3 settings files come along. ${NO_PROBLEMS}`);
    const notes = within(card).getByRole("list", { name: "Notes" });
    expect(within(notes).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "• Tracker tokens that couldn't be read here — re-enter them in Settings: Acme Jira",
    ]);
    expect(within(card).queryByRole("list", { name: "Problems" })).toBeNull();
    // Choose a file… gives way to the preview's Cancel and Import.
    expect(within(card).queryByRole("button", { name: CHOOSE })).toBeNull();
    expect(button(CANCEL)).toBeEnabled();
    expect(asked("POST", "/api/data/import/confirm")).toEqual([]);
  });

  it("writes the file's size as the backups list does", async () => {
    mockServer({ upload: () => json(BACKUP_PREVIEW) });
    const { card } = renderCard();

    await choose(card, aFile("worktimer_2026-12-23_153112.json.gz", 428_032));

    expect(firstLine(card)).toBe(
      `WorkTimer backup · worktimer_2026-12-23_153112.json.gz · 418 KB · ${NOTHING_WRITTEN}`,
    );
  });

  // As NiceGUI's preview, which starts with the kind ("v6 export: customers 5, …").
  it.each([
    ["v6 export", "WorkTimer backup", "worktimer_2026-12-23_153112.json.gz"],
    ["5.x database", "WorkTimer 5.x database", "worktimer.db"],
    ["5.x data folder (zip)", "WorkTimer 5.x data folder (zip)", "worktimer_5x.zip"],
  ] as const)("names a %s as %j first", async (kind, label, name) => {
    mockServer({ upload: () => json({ ...ZIP_PREVIEW, kind }) });
    const { card } = renderCard();

    await choose(card, aFile(name, 2048));

    expect(firstLine(card)).toBe(`${label} · ${name} · 2 KB · ${NOTHING_WRITTEN}`);
  });

  it("says a file without notes or settings leaves yours as they are", async () => {
    mockServer({ upload: () => json(BACKUP_PREVIEW) });
    const { card } = renderCard();

    await choose(card);

    expect(card).toHaveTextContent(`${STAYS_TEXT} ${NO_PROBLEMS}`);
    expect(within(card).queryByRole("list", { name: "Notes" })).toBeNull();
  });

  it("counts one note or one settings file as one", async () => {
    mockServer({ upload: () => json({ ...ZIP_PREVIEW, note_files: 1, settings_files: 0 }) });
    const { card } = renderCard();

    await choose(card);

    expect(card).toHaveTextContent(`Its 1 note comes along. ${NO_PROBLEMS}`);
  });

  it('says "Checking the file…" while it is checked, Choose a file… disabled', async () => {
    let answer: (response: Response) => void = () => {};
    mockServer({ upload: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.upload(within(card).getByLabelText(CHOOSE_INPUT), aFile());

    expect(await within(card).findByText(CHECKING)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeDisabled();
    answer(json(ZIP_PREVIEW));
    await within(card).findByText(new RegExp(NOTHING_WRITTEN));
    expect(within(card).queryByText(CHECKING)).toBeNull();
  });

  it("refuses a file over 95 MB without sending it, with the server's text", async () => {
    mockServer();
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.upload(within(card).getByLabelText(CHOOSE_INPUT), aFile("big.zip", MAX_BYTES + 1));

    expect(await within(card).findByText(TOO_LARGE)).toBeInTheDocument();
    expect(TOO_LARGE).toBe("The file is over 95 MB — leave out data\\backups");
    expect(fetch).not.toHaveBeenCalled();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
  });

  it("sends a file of exactly 95 MB", async () => {
    mockServer();
    const { card } = renderCard();

    await choose(card, aFile("worktimer_5x.zip", MAX_BYTES));

    expect(server.files).toHaveLength(1);
  });

  it("shows a 413's text, and no preview", async () => {
    mockServer({ upload: () => json({ detail: TOO_LARGE }, 413) });
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.upload(within(card).getByLabelText(CHOOSE_INPUT), aFile());

    expect(await within(card).findByText(TOO_LARGE)).toBeInTheDocument();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
  });

  it("shows why a file can't be read, and no preview", async () => {
    const unreadable =
      "This file can't be read: Not a WorkTimer 5.x database, a zip of its data folder, or a " +
      "v6 export";
    mockServer({ upload: () => json({ detail: unreadable }, 409) });
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.upload(within(card).getByLabelText(CHOOSE_INPUT), aFile("notes.zip"));

    expect(await within(card).findByText(unreadable)).toBeInTheDocument();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(within(card).queryByRole("button", { name: IMPORT })).toBeNull();
  });

  it("marks the tab signed out when the session has ended", async () => {
    mockServer({ upload: () => json({ detail: "Not signed in" }, 401) });
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.upload(within(card).getByLabelText(CHOOSE_INPUT), aFile());

    await waitFor(() => expect(isSignedOut()).toBe(true));
    // The banner says so: the card shows no error of its own.
    expect(within(card).queryByRole("table")).toBeNull();
    expect(within(card).queryByText("Not signed in")).toBeNull();
  });
});

describe("problems and Replace everything", () => {
  it("lists the problems, which disable Import, with no Replace everything", async () => {
    mockServer({ upload: () => json({ ...ZIP_PREVIEW, problems: PROBLEMS }) });
    const { card } = renderCard();

    const { button } = await choose(card);

    const problems = within(card).getByRole("list", { name: "Problems" });
    expect(within(problems).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      `✖ ${PROBLEMS[0]}`,
      `✖ ${PROBLEMS[1]}`,
      FIX_IN_5X,
    ]);
    expect(card).not.toHaveTextContent(NO_PROBLEMS);
    expect(card).toHaveTextContent("Its 8 notes and 3 settings files come along.");
    // On an account with data, as NiceGUI: the file can't be imported, so nothing to tick.
    expect(ZIP_PREVIEW.account_empty).toBe(false);
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(card).not.toHaveTextContent(REPLACE);
    expect(card).not.toHaveTextContent(REPLACE_HELP);
    expect(button(IMPORT)).toBeDisabled();
    expect(button(CANCEL)).toBeEnabled();
  });

  it("on an empty account with problems, disables Import too", async () => {
    mockServer({ upload: () => json({ ...EMPTY_ACCOUNT, problems: PROBLEMS }) });
    const { card } = renderCard();

    const { button } = await choose(card);

    expect(within(card).getByRole("list", { name: "Problems" })).toBeInTheDocument();
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(button(IMPORT)).toBeDisabled();
  });

  it("on an account with data, disables Import until Replace everything is ticked", async () => {
    mockServer();
    const { card } = renderCard();

    const { user, button } = await choose(card);

    const replace = within(card).getByRole("checkbox", { name: REPLACE });
    expect(replace).not.toBeChecked();
    expect(replace).toHaveAccessibleDescription(REPLACE_HELP);
    expect(card).toHaveTextContent(REPLACE_HELP);
    expect(button(IMPORT)).toBeDisabled();

    await user.click(replace);
    expect(button(IMPORT)).toBeEnabled();
    await user.click(replace);
    expect(button(IMPORT)).toBeDisabled();
    expect(asked("POST", "/api/data/import/confirm")).toEqual([]);
  });

  it("on an empty account, shows no checkbox and Import is enabled", async () => {
    mockServer({ upload: () => json(EMPTY_ACCOUNT) });
    const { card } = renderCard();

    const { button } = await choose(card);

    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(card).not.toHaveTextContent(REPLACE_HELP);
    expect(button(IMPORT)).toBeEnabled();
  });
});

describe("Cancel", () => {
  it("empties the slot, and the card starts over", async () => {
    mockServer();
    const { card } = renderCard();
    const { user, button } = await choose(card);

    await user.click(button(CANCEL));

    expect(await within(card).findByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(asked("DELETE", "/api/data/import")).toHaveLength(1);
    expect(within(card).queryByRole("table")).toBeNull();
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(card).not.toHaveTextContent(NOTHING_WRITTEN);
    expect(asked("POST", "/api/data/import/confirm")).toEqual([]);
  });

  it("starts over with the next file's own preview and an unticked checkbox", async () => {
    mockServer();
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));
    await user.click(button(CANCEL));
    await within(card).findByRole("button", { name: CHOOSE });

    await choose(card, aFile("other.db", 2048));

    expect(card).toHaveTextContent(`other.db · 2 KB · ${NOTHING_WRITTEN}`);
    expect(within(card).getByRole("checkbox", { name: REPLACE })).not.toBeChecked();
  });

  it("keeps the preview and says so when the slot could not be emptied", async () => {
    mockServer({ cancel: () => json({ detail: "WorkTimer had a problem" }, 500) });
    const { card } = renderCard();
    const { user, button } = await choose(card);

    await user.click(button(CANCEL));

    expect(await within(card).findByText("WorkTimer had a problem")).toBeInTheDocument();
    expect(card).toHaveTextContent(NOTHING_WRITTEN);
    expect(button(CANCEL)).toBeEnabled();
  });
});

describe("Import", () => {
  it("replaces the account, then shows each customer before and after", async () => {
    mockServer();
    const { card, queryClient, invalidated } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));

    await user.click(button(IMPORT));

    const table = await within(card).findByRole("table", {
      name: "Each customer in the file and in your account now",
    });
    expect(asked("POST", "/api/data/import/confirm").map((call) => call.body)).toEqual([
      { replace: true },
    ]);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual([
      "Customer",
      FILE_HEAD,
      NOW_HEAD,
      "Match",
      "Entries",
      "Hours",
      "Cost",
      "Entries",
      "Hours",
      "Cost",
    ]);
    const granvik = ["1,004", "3,012.50", "3,012,500.00"];
    const nordvik = ["200", "46.25", "46,250.50"];
    expect(resultRows(card)).toEqual([
      ["Granvik Logistik", ...granvik, ...granvik, "Yes"],
      ["Nordvik Konsult", ...nordvik, ...nordvik, "Yes"],
    ]);
    expect(card).toHaveTextContent(MATCHED);
    expect(card).toHaveTextContent(
      "Its 8 notes and 3 settings files are written; any you had are kept aside.",
    );
    // The toast, as the mockup's: the backup taken first is named.
    expect(notifications).toEqual([
      { text: `${IMPORTED_TEXT} ${SAVED_FIRST}`, intent: "success", sticky: false },
    ]);
    expect(SAVED_FIRST).toBe("What you had is saved as a backup first.");
    // The before-import backup heads the list, and everything loads again.
    expect(queryClient.getQueryData(BACKUPS_KEY)).toEqual([BEFORE, OLD]);
    expect(invalidated).toHaveBeenCalledWith();
    // The preview is gone: the card offers the next file.
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(card).not.toHaveTextContent(NOTHING_WRITTEN);
    expect(within(card).queryByRole("button", { name: IMPORT })).toBeNull();
  });

  it('says "Importing…" and disables the buttons while it runs', async () => {
    let answer: (response: Response) => void = () => {};
    mockServer({ confirm: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));

    await user.click(button(IMPORT));

    expect(await within(card).findByRole("button", { name: IMPORTING })).toBeDisabled();
    expect(button(CANCEL)).toBeDisabled();
    expect(within(card).getByRole("checkbox", { name: REPLACE })).toBeDisabled();
    answer(json(IMPORTED));
    await within(card).findByText(MATCHED);
  });

  it("into an empty account sends no replace, and no backup is named", async () => {
    mockServer({
      upload: () => json(EMPTY_ACCOUNT),
      confirm: () => json({ ...IMPORTED, before_import: null, note_files: 0, settings_files: 0 }),
    });
    const { card, queryClient } = renderCard();
    const { user, button } = await choose(card);

    await user.click(button(IMPORT));

    await within(card).findByText(MATCHED);
    expect(asked("POST", "/api/data/import/confirm").map((call) => call.body)).toEqual([
      { replace: false },
    ]);
    expect(notifications).toEqual([{ text: IMPORTED_TEXT, intent: "success", sticky: false }]);
    expect(queryClient.getQueryData(BACKUPS_KEY)).toEqual([OLD]);
    expect(card).not.toHaveTextContent("are written");
  });

  it("counts one of each in the singular", async () => {
    mockServer({
      upload: () => json(EMPTY_ACCOUNT),
      confirm: () =>
        json({
          ...IMPORTED,
          counts: { customers: 1, projects: 1, time_entries: 1, trackers: 0, saved_queries: 0 },
          before_import: null,
        }),
    });
    const { card } = renderCard();
    const { user, button } = await choose(card);

    await user.click(button(IMPORT));

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toEqual([
        "Imported 1 customer, 1 project and 1 time entry.",
      ]),
    );
  });

  it("marks the customers whose numbers differ", async () => {
    const differs: AccountImported = {
      ...IMPORTED,
      matched: false,
      customers: [
        IMPORTED.customers[0],
        {
          customer: null,
          entries_before: 3,
          entries_after: 0,
          hours_before: 1.5,
          hours_after: 0,
          cost_before: 0,
          cost_after: 0,
          match: false,
        },
      ],
    };
    mockServer({ confirm: () => json(differs) });
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));

    await user.click(button(IMPORT));

    expect(await within(card).findByText(DIFFERS)).toBeInTheDocument();
    expect(card).not.toHaveTextContent(MATCHED);
    expect(resultRows(card)[1]).toEqual([
      "No customer",
      "3",
      "1.50",
      "0.00",
      "0",
      "0.00",
      "0.00",
      "No",
    ]);
    expect(notifications).toEqual([
      { text: `${IMPORTED_TEXT} ${SAVED_FIRST}`, intent: "warning", sticky: false },
    ]);
  });

  it("warns when the notes and settings failed after the data was imported", async () => {
    const warning = "The data is imported, but its notes and settings failed: disk full";
    mockServer({ confirm: () => json({ ...IMPORTED, note_files: 0, settings_files: 0, warning }) });
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));

    await user.click(button(IMPORT));

    await within(card).findByText(MATCHED);
    expect(notifications).toEqual([
      { text: `${IMPORTED_TEXT} ${SAVED_FIRST}`, intent: "success", sticky: false },
      { text: warning, intent: "warning", sticky: false },
    ]);
  });

  it("clears the last result when the next file is chosen", async () => {
    mockServer();
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(within(card).getByRole("checkbox", { name: REPLACE }));
    await user.click(button(IMPORT));
    await within(card).findByText(MATCHED);

    await choose(card);

    expect(within(card).queryByText(MATCHED)).toBeNull();
    expect(within(card).getAllByRole("table")).toHaveLength(1);
  });
});

describe("a failed import", () => {
  /** Chooses the zip, ticks Replace everything, and clicks Import. */
  async function importIt(card: HTMLElement) {
    const chosen = await choose(card);
    await chosen.user.click(within(card).getByRole("checkbox", { name: REPLACE }));
    await chosen.user.click(chosen.button(IMPORT));
    return chosen;
  }

  it("starts over on a 410, with its text", async () => {
    mockServer({ confirm: () => json({ detail: EXPIRED }, 410) });
    const { card } = renderCard();

    await importIt(card);

    expect(await within(card).findByText(EXPIRED)).toBeInTheDocument();
    expect(EXPIRED).toBe("The file has expired: choose it again.");
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(notifications).toEqual([]);
  });

  it("starts over on a 404 too, with its text", async () => {
    const noFile = "No file is waiting: choose one first";
    mockServer({ confirm: () => json({ detail: noFile }, 404) });
    const { card } = renderCard();

    await importIt(card);

    expect(await within(card).findByText(noFile)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(within(card).queryByRole("table")).toBeNull();
  });

  it("shows the problems a 409 names, without Replace everything: Import disabled", async () => {
    mockServer({
      confirm: () =>
        json(
          { detail: `This file can't be imported: ${PROBLEMS.join("; ")}`, problems: PROBLEMS },
          409,
        ),
    });
    const { card } = renderCard();

    const { button } = await importIt(card);

    const problems = await within(card).findByRole("list", { name: "Problems" });
    expect(within(problems).getAllByRole("listitem")).toHaveLength(3);
    // It was ticked before the Import: the file read again can't be imported, so it goes.
    expect(within(card).queryByRole("checkbox")).toBeNull();
    expect(card).not.toHaveTextContent(REPLACE_HELP);
    expect(button(IMPORT)).toBeDisabled();
    expect(card).not.toHaveTextContent(NO_PROBLEMS);
    expect(asked("POST", "/api/data/import/confirm")).toHaveLength(1);
  });

  it("starts over when a 409 says the file can no longer be read", async () => {
    const unreadable = "This file can't be read: file is not a database";
    mockServer({ confirm: () => json({ detail: unreadable }, 409) });
    const { card } = renderCard();

    await importIt(card);

    expect(await within(card).findByText(unreadable)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(within(card).queryByRole("table")).toBeNull();
  });

  it("shows the checkbox when the account has data by now", async () => {
    const hasData =
      "This account already has data — import into an empty account, or choose to replace " +
      "everything";
    mockServer({
      upload: () => json(EMPTY_ACCOUNT),
      confirm: () => json({ detail: hasData }, 409),
    });
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(button(IMPORT));

    expect(await within(card).findByText(hasData)).toBeInTheDocument();
    const replace = within(card).getByRole("checkbox", { name: REPLACE });
    expect(replace).not.toBeChecked();
    expect(button(IMPORT)).toBeDisabled();
    await user.click(replace);
    expect(button(IMPORT)).toBeEnabled();
  });

  it("notifies another import or restore running, and keeps the preview", async () => {
    const running = "An import or restore is already running";
    mockServer({ confirm: () => json({ detail: running }, 409) });
    const { card } = renderCard();

    const { button } = await importIt(card);

    await waitFor(() =>
      expect(notifications).toEqual([{ text: running, intent: "warning", sticky: false }]),
    );
    expect(card).toHaveTextContent(NOTHING_WRITTEN);
    expect(button(IMPORT)).toBeEnabled();
  });

  it("keeps the preview after a 500, and Import can be tried again", async () => {
    let tries = 0;
    mockServer({
      confirm: () =>
        ++tries === 1 ? json({ detail: "Backup failed: disk full" }, 500) : json(IMPORTED),
    });
    const { card } = renderCard();

    const { user, button } = await importIt(card);

    expect(await within(card).findByText("Backup failed: disk full")).toBeInTheDocument();
    expect(card).toHaveTextContent(NOTHING_WRITTEN);
    expect(within(card).getByRole("checkbox", { name: REPLACE })).toBeChecked();
    expect(button(IMPORT)).toBeEnabled();

    await user.click(button(IMPORT));

    expect(await within(card).findByText(MATCHED)).toBeInTheDocument();
    expect(within(card).queryByText("Backup failed: disk full")).toBeNull();
    expect(asked("POST", "/api/data/import/confirm")).toHaveLength(2);
  });
});

describe("the expiry", () => {
  it("starts the card over 30 minutes after the preview came", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockServer();
    const { card } = renderCard();
    await choose(card);

    act(() => vi.advanceTimersByTime(EXPIRY_MS - 1000));
    expect(card).toHaveTextContent(NOTHING_WRITTEN);
    act(() => vi.advanceTimersByTime(1000));

    expect(within(card).getByText(EXPIRED)).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: CHOOSE })).toBeEnabled();
    expect(within(card).queryByRole("table")).toBeNull();
    // The server drops the file itself: nothing is asked.
    expect(asked("DELETE", "/api/data/import")).toEqual([]);
    expect(EXPIRY_MS).toBe(30 * 60 * 1000);
  });

  it("is not counted after Cancel", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockServer();
    const { card } = renderCard();
    const { user, button } = await choose(card);
    await user.click(button(CANCEL));
    await within(card).findByRole("button", { name: CHOOSE });

    act(() => vi.advanceTimersByTime(EXPIRY_MS));

    expect(within(card).queryByText(EXPIRED)).toBeNull();
  });
});
