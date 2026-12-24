import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  BAD_RATE,
  CANCEL,
  CUSTOMERS_HEAD,
  EARLIER_HEAD,
  ExcelImportCard,
  HEADER,
  HOW_IT_WORKS,
  IMPORTING,
  NO_PROBLEMS,
  NONE_YET,
  PASTE_LABEL,
  PASTE_PLACEHOLDER,
  PREVIEW_LABEL,
  RATE_NOTE,
  START_OVER,
  TICK_A_CUSTOMER,
  TITLE,
  UNDO_IMPORT,
  UNDOING,
  UNDONE,
} from "./ExcelImportCard";

type CheckPaste = components["schemas"]["CheckPaste"];
type EarlierImport = components["schemas"]["EarlierImport"];
type ImportPaste = components["schemas"]["ImportPaste"];
type PasteChecked = components["schemas"]["PasteChecked"];
type PasteCustomer = components["schemas"]["PasteCustomer"];
type PasteImported = components["schemas"]["PasteImported"];
type Column = PasteChecked["columns"][number];

const FIELD_LABELS = [
  "Date",
  "Customer",
  "Project",
  "Hours",
  "Start",
  "End",
  "Comment",
  "— ignore —",
];

// The mockup's paste: a Swedish header and its rows (the rest of the 20 left out).
const HEADER_ROW = ["Date", "Kund", "Projekt", "Timmar", "Kommentar"];
const ROWS = [
  ["2026-11-02", "Granvik Logistik", "Route planning", "6.5", "Planning workshop"],
  ["2026-11-03", "Nordvik Konsult", "Audit", "4", "Kick-off"],
  ["2026-11-05", "Granvik Logistik", "Support", "2", "Ticket triage"],
  ["2026-10-30", "Norrby Media", "Video edits", "1.25", "Trailer cut"],
  ["2025-12-01", "Ekdal Bygg", "", "1", "Site visit"],
];
const TEXT = [HEADER_ROW, ...ROWS].map((row) => row.join("\t")).join("\n");
const COLUMNS: Column[] = ["date", "customer", "project", "hours", "comment"];

const GRANVIK: PasteCustomer = {
  name: "Granvik Logistik",
  status: "here",
  entries: 12,
  hours: 46.5,
  first: "2026-11-02",
  last: "2026-11-27",
  projects: [
    { name: "Route planning", new: false },
    { name: "Support", new: true },
  ],
  already_here: 2,
  needs_rate: false,
  active: true,
};
const NORDVIK: PasteCustomer = {
  name: "Nordvik Konsult",
  status: "new",
  entries: 4,
  hours: 14,
  first: "2026-11-03",
  last: "2026-11-24",
  projects: [{ name: "Audit", new: true }],
  already_here: 0,
  needs_rate: true,
  active: true,
};
const NORRBY: PasteCustomer = {
  name: "Norrby Media",
  status: "here_disabled",
  entries: 1,
  hours: 1.25,
  first: "2026-10-30",
  last: "2026-10-30",
  projects: [{ name: "Video edits", new: false }],
  already_here: 0,
  needs_rate: false,
  active: false,
};
/** New, its time over 90 days ago: it starts not Active. */
const EKDAL: PasteCustomer = {
  name: "Ekdal Bygg",
  status: "new",
  entries: 2,
  hours: 3,
  first: "2025-12-01",
  last: "2026-01-12",
  projects: [{ name: "General", new: true }],
  already_here: 0,
  needs_rate: true,
  active: false,
};

/** What POST /api/data/paste/check answers for TEXT, its header and columns guessed. */
const CHECKED: PasteChecked = {
  header: true,
  columns: COLUMNS,
  preview: { header_row: HEADER_ROW, rows: ROWS, more: 14 },
  problems: [],
  problems_total: 0,
  customers: [GRANVIK, NORDVIK, NORRBY, EKDAL],
  to_import: 17,
  already_here: 2,
  without_time: 1,
};

// The earlier imports, as GET /api/data/paste/imports answers them: times in
// the user's zone (Stockholm), newest first.
const DEC_23: EarlierImport = {
  batch: "6f1c2a52-0d55-4d55-9d3e-1f6a3b0c7e11",
  imported: "2026-12-23T15:42:10.123456+01:00",
  entries: 16,
  first: "2026-11-02",
  last: "2026-11-27",
  customers: 3,
  undone: false,
};
const NOV_2: EarlierImport = {
  batch: "0b9e7f3a-58a1-4c1e-a8a9-3c2d8e6f4b20",
  imported: "2026-11-02T10:31:00+01:00",
  entries: 48,
  first: "2026-10-01",
  last: "2026-10-30",
  customers: 1,
  undone: false,
};
const OCT_20: EarlierImport = {
  batch: "9a8b7c6d-1111-4222-8333-444455556666",
  imported: "2026-10-20T08:00:00+02:00",
  entries: 7,
  first: "2026-10-05",
  last: "2026-10-16",
  customers: 2,
  undone: false,
};
const OCT_1: EarlierImport = {
  batch: "c3d4e5f6-0000-4000-8000-000000000001",
  imported: "2026-10-01T09:05:00+02:00",
  entries: 0,
  first: "2026-09-01",
  last: "2026-09-30",
  customers: 2,
  undone: true,
};

const NOV_2_TEXT =
  "Its 48 time entries are removed. Customers and projects it created stay — disable them if " +
  "you don't need them.";
const RUNNING = "An import or restore is already running";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

type Answer = Response | Promise<Response>;

/** The made-up server: what it holds now, and what it was asked. */
interface Server {
  imports: EarlierImport[];
  /** GET /api/data/paste/imports's answer in place of the list. */
  list?: () => Answer;
  /** POST .../check's answer; by default CHECKED with the header and columns asked. */
  check?: (body: CheckPaste) => Answer;
  /** POST .../import's answer; by default the ticked customers' entries not here yet. */
  import?: (body: ImportPaste) => Answer;
  /** POST .../undo's answer; by default the import's entries, and it is undone. */
  undo?: (batch: string) => Answer;
  asked: { method: string; path: string; body?: unknown }[];
}

let server: Server;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** CHECKED read with `header` and `columns` (null: as guessed). */
function checkedAs(body: CheckPaste): PasteChecked {
  const header = body.header ?? CHECKED.header;
  const columns = body.columns ?? CHECKED.columns;
  if (header) return { ...CHECKED, columns };
  return {
    ...CHECKED,
    header,
    columns,
    preview: { header_row: null, rows: [HEADER_ROW, ...ROWS.slice(0, 4)], more: 15 },
  };
}

function mockServer(changes: Partial<Server> = {}) {
  server = { imports: [NOV_2], asked: [], ...changes };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = decodeURIComponent(new URL(String(input), "http://localhost").pathname);
      const method = init?.method ?? "GET";
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      server.asked.push({ method, path, body });
      if (path === "/api/data/paste/imports" && method === "GET") {
        return server.list?.() ?? json(server.imports);
      }
      if (path === "/api/data/paste/check" && method === "POST") {
        const asked = body as CheckPaste;
        return server.check?.(asked) ?? json(checkedAs(asked));
      }
      if (path === "/api/data/paste/import" && method === "POST") {
        const asked = body as ImportPaste;
        if (server.import) return server.import(asked);
        const ticked = CHECKED.customers.filter((c) => asked.customers.includes(c.name));
        const answer: PasteImported = {
          batch: DEC_23.batch,
          imported: ticked.reduce((sum, c) => sum + c.entries - c.already_here, 0),
          already_here: ticked.reduce((sum, c) => sum + c.already_here, 0),
          without_time: CHECKED.without_time,
          customers: ticked.filter((c) => c.status === "new").map((c) => c.name),
        };
        server.imports = [DEC_23, ...server.imports];
        return json(answer);
      }
      const undo = /^\/api\/data\/paste\/imports\/([^/]+)\/undo$/.exec(path);
      if (undo && method === "POST") {
        if (server.undo) return server.undo(undo[1]);
        const earlier = server.imports.find((m) => m.batch === undo[1])!;
        server.imports = server.imports.map((m) =>
          m === earlier ? { ...m, entries: 0, undone: true } : m,
        );
        return json({ removed: earlier.entries });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function asked(method: string, path: string) {
  return server.asked.filter((call) => call.method === method && call.path === path);
}

/** The checks asked, by their bodies. */
function checks(): CheckPaste[] {
  return asked("POST", "/api/data/paste/check").map((call) => call.body as CheckPaste);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

function renderCard({ router = true } = {}) {
  window.history.pushState({}, "", "/next/settings/data");
  const queryClient = createQueryClient();
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <QueryClientProvider client={queryClient}>
      <FluentProvider theme={theme}>
        {router ? (
          <BrowserRouter basename="/next">
            <ExcelImportCard />
          </BrowserRouter>
        ) : (
          <ExcelImportCard />
        )}
      </FluentProvider>
    </QueryClientProvider>,
  );
  const card = screen.getByRole("region", { name: TITLE });
  return { card, invalidated, queryClient };
}

/** Pastes `text` into the paste box and waits for the check's columns. */
async function paste(card: HTMLElement, text = TEXT) {
  const user = userEvent.setup();
  await user.click(within(card).getByRole("textbox", { name: PASTE_LABEL }));
  await user.paste(text);
  await within(card).findByRole("checkbox", { name: HEADER });
  return user;
}

/** The preview's rows under the selects, each as its cells' texts. */
function previewRows(card: HTMLElement): string[][] {
  const table = within(card).getByRole("table", { name: PREVIEW_LABEL });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => [...row.children].map((cell) => cell.textContent ?? ""));
}

/** The column selects' values. */
function columnValues(card: HTMLElement): string[] {
  return within(card)
    .getAllByRole("combobox")
    .map((select) => (select as HTMLSelectElement).value);
}

function customersTable(card: HTMLElement): HTMLElement {
  return within(card).getByRole("table", { name: CUSTOMERS_HEAD });
}

/** The customers grid's rows, each as its cells' texts. */
function customerRows(card: HTMLElement): string[][] {
  return within(customersTable(card))
    .getAllByRole("row")
    .slice(1)
    .map((row) => [...row.children].map((cell) => cell.textContent ?? ""));
}

/** The Import button, by whatever it says now. */
function importButton(card: HTMLElement): HTMLElement {
  const actions = within(card).getByRole("button", { name: START_OVER }).parentElement!;
  const buttons = within(actions).getAllByRole("button");
  return buttons[buttons.length - 1];
}

/**
 * The earlier imports' rows, each as its text. Found also while the page is
 * aria-hidden: Fluent's focus manager can leave it so after the Undo dialog
 * closes, under load and for long (ticket 21 saw 12 s), so waiting would not
 * help. The e2e spec checks the list is reachable in a real browser.
 */
function earlierRows(card: HTMLElement): string[] {
  const list = within(card).getByRole("list", { name: EARLIER_HEAD, hidden: true });
  return within(list)
    .getAllByRole("listitem", { hidden: true })
    .map((item) => item.textContent ?? "");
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

/** Opens the Undo dialog of the import of `when`. */
async function openUndo(card: HTMLElement, when: string) {
  const user = userEvent.setup();
  await user.click(await within(card).findByRole("button", { name: `Undo the import of ${when}` }));
  const dialog = await findAlert(`Undo the import of ${when}?`);
  const q = within(dialog);
  return {
    user,
    dialog,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    buttons: () => q.queryAllByRole("button", { hidden: true }).map((button) => button.textContent),
  };
}

describe("the card", () => {
  it("is its region, with the title, How it works and the paste box, while the list loads", () => {
    mockServer({ list: () => new Promise<Response>(() => {}) });

    const { card } = renderCard();

    expect(within(card).getByRole("heading", { level: 3, name: TITLE })).toBeInTheDocument();
    expect(within(card).getByRole("link", { name: HOW_IT_WORKS })).toHaveAttribute(
      "href",
      "/next/settings/help/excel_import",
    );
    const box = within(card).getByRole("textbox", { name: PASTE_LABEL });
    expect(box).toHaveAttribute("placeholder", PASTE_PLACEHOLDER);
    expect(box).toHaveValue("");
    expect(within(card).getByRole("heading", { level: 4, name: EARLIER_HEAD })).toBeInTheDocument();
    expect(within(card).getByText("Loading…")).toBeInTheDocument();
    // Nothing is checked before there is a paste.
    expect(checks()).toEqual([]);
  });

  it("keeps its region and says why when /api/data answers 404", async () => {
    mockServer({ list: () => json({ detail: "Not found" }, 404) });

    const { card } = renderCard();

    expect(await within(card).findByText("Not found")).toBeInTheDocument();
    expect(within(card).getByRole("heading", { level: 3, name: TITLE })).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: PASTE_LABEL })).toBeInTheDocument();
  });

  it("stands without a router too, its link a plain one to the same page", () => {
    mockServer();

    const { card } = renderCard({ router: false });

    expect(within(card).getByRole("link", { name: HOW_IT_WORKS })).toHaveAttribute(
      "href",
      "/next/settings/help/excel_import",
    );
  });

  it("opens Help › Excel import inside the app from How it works", async () => {
    mockServer();
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.click(within(card).getByRole("link", { name: HOW_IT_WORKS }));

    expect(window.location.pathname).toBe("/next/settings/help/excel_import");
  });
});

describe("a paste", () => {
  it("is checked once the pasting pauses, its header and columns guessed", async () => {
    mockServer();
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.click(within(card).getByRole("textbox", { name: PASTE_LABEL }));
    await user.paste(TEXT.slice(0, 30));
    await user.paste(TEXT.slice(30));

    const header = await within(card).findByRole("checkbox", { name: HEADER });
    expect(checks()).toEqual([{ text: TEXT, header: null, columns: null }]);
    expect(header).toBeChecked();
    // The box gives way to the paste's columns, and the focus to the header's checkbox.
    expect(within(card).queryByRole("textbox", { name: PASTE_LABEL })).toBeNull();
    expect(header).toHaveFocus();
    expect(columnValues(card)).toEqual(COLUMNS);
    for (const [i, select] of within(card).getAllByRole("combobox").entries()) {
      expect(select).toHaveAccessibleName(`Column ${i + 1} is`);
      expect([...(select as HTMLSelectElement).options].map((o) => o.text)).toEqual(FIELD_LABELS);
    }
    expect(previewRows(card)).toEqual([HEADER_ROW, ...ROWS]);
    expect(card).toHaveTextContent("… and 14 more rows");
  });

  it("is read again as its header changes", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);

    await user.click(within(card).getByRole("checkbox", { name: HEADER }));

    // The choice shows at once; the preview once the paste is read again.
    expect(within(card).getByRole("checkbox", { name: HEADER })).not.toBeChecked();
    await waitFor(() => expect(card).toHaveTextContent("… and 15 more rows"));
    expect(checks()[1]).toEqual({ text: TEXT, header: false, columns: COLUMNS });
    expect(previewRows(card)).toEqual([HEADER_ROW, ...ROWS.slice(0, 4)]);
  });

  it("is read again with a column's field, the column that had it ignored", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);

    await user.selectOptions(
      within(card).getByRole("combobox", { name: "Column 3 is" }),
      "Customer",
    );

    const asked: Column[] = ["date", "ignore", "customer", "hours", "comment"];
    expect(columnValues(card)).toEqual(asked);
    await waitFor(() => expect(checks()).toHaveLength(2));
    expect(checks()[1]).toEqual({ text: TEXT, header: true, columns: asked });
  });

  it("can ignore a column and leave the rest as they are", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);

    await user.selectOptions(
      within(card).getByRole("combobox", { name: "Column 5 is" }),
      "— ignore —",
    );

    await waitFor(() => expect(checks()).toHaveLength(2));
    expect(checks()[1].columns).toEqual(["date", "customer", "project", "hours", "ignore"]);
  });

  it("that cannot be read says why, and the box stays", async () => {
    const tooMany = "More than 20 000 rows — import them in parts";
    mockServer({ check: () => json({ detail: tooMany }, 422) });
    const user = userEvent.setup();
    const { card } = renderCard();

    await user.click(within(card).getByRole("textbox", { name: PASTE_LABEL }));
    await user.paste(TEXT);

    expect(await within(card).findByText(tooMany)).toBeInTheDocument();
    expect(within(card).getByRole("textbox", { name: PASTE_LABEL })).toHaveValue(TEXT);
    expect(within(card).queryByRole("checkbox", { name: HEADER })).toBeNull();
  });
});

describe("the problems", () => {
  it("show the first 15 with … and N more, and block the import", async () => {
    const problems = Array.from({ length: 15 }, (_, i) => ({
      row: i + 2,
      message: `“32/${i + 13}” is not a date`,
    }));
    mockServer({ check: () => json({ ...CHECKED, problems, problems_total: 17 }) });
    const { card } = renderCard();

    await paste(card);

    expect(card).toHaveTextContent(
      "17 rows to fix in Excel before importing — then copy and paste again:",
    );
    const list = within(card).getByRole("list", { name: "Problems" });
    const items = within(list)
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(items).toHaveLength(16);
    expect(items[0]).toBe("✖ Row 2: “32/13” is not a date");
    expect(items[14]).toBe("✖ Row 16: “32/27” is not a date");
    expect(items[15]).toBe("… and 2 more");
    expect(importButton(card)).toHaveTextContent("Import 17 entries");
    expect(importButton(card)).toBeDisabled();
    expect(card).not.toHaveTextContent(NO_PROBLEMS);
  });

  it("show a problem with the whole paste as its message alone", async () => {
    mockServer({
      check: () =>
        json({
          ...CHECKED,
          problems: [{ row: 0, message: "No column chosen for: customer" }],
          problems_total: 1,
          customers: [],
          to_import: 0,
          already_here: 0,
        }),
    });
    const { card } = renderCard();

    await paste(card);

    expect(card).toHaveTextContent(
      "1 row to fix in Excel before importing — then copy and paste again:",
    );
    expect(within(card).getByRole("list", { name: "Problems" })).toHaveTextContent(
      /^✖ No column chosen for: customer$/,
    );
    expect(within(card).queryByRole("table", { name: CUSTOMERS_HEAD })).toBeNull();
    expect(importButton(card)).toBeDisabled();
  });
});

describe("the customers", () => {
  it("are a grid of their numbers, rates for the new ones and Active", async () => {
    mockServer();
    const { card } = renderCard();

    await paste(card);

    const table = customersTable(card);
    expect(
      within(table)
        .getAllByRole("columnheader")
        .map((th) => th.textContent),
    ).toEqual([
      "Import",
      "Customer",
      "Entries",
      "Hours",
      "Period",
      "Projects",
      "Already here",
      "Hourly rate",
      "Active",
    ]);
    expect(customerRows(card)).toEqual([
      [
        "",
        "Granvik LogistikAlready here · 2 projects",
        "12",
        "46.5",
        "2 – 27 Nov 2026",
        "Route planning, Support (new)",
        "2",
        "Its own rate",
        "",
      ],
      [
        "",
        "Nordvik KonsultNew customer · 1 project",
        "4",
        "14",
        "3 – 24 Nov 2026",
        "Audit (new)",
        "",
        "SEK",
        "",
      ],
      [
        "",
        "Norrby Mediahere, disabledAlready here · 1 project",
        "1",
        "1.25",
        "30 Oct 2026",
        "Video edits",
        "",
        "Its own rate",
        "",
      ],
      [
        "",
        "Ekdal ByggNew customer · 1 project",
        "2",
        "3",
        "1 Dec 2025 – 12 Jan 2026",
        "General (new)",
        "",
        "SEK",
        "",
      ],
    ]);
    // A tick each, on by default.
    for (const customer of CHECKED.customers) {
      expect(
        within(table).getByRole("checkbox", { name: `Import ${customer.name}` }),
      ).toBeChecked();
    }
    // A rate and Active for the new customers only, Active as it starts.
    expect(
      within(table)
        .getAllByRole("textbox")
        .map((input) => input.getAttribute("aria-label")),
    ).toEqual(["Hourly rate for Nordvik Konsult", "Hourly rate for Ekdal Bygg"]);
    expect(
      within(table).getByRole("textbox", { name: "Hourly rate for Nordvik Konsult" }),
    ).toHaveValue("");
    expect(
      within(table)
        .getAllByRole("checkbox")
        .map((box) => box.getAttribute("aria-label"))
        .filter((name) => name?.startsWith("Make")),
    ).toEqual(["Make Nordvik Konsult active", "Make Ekdal Bygg active"]);
    expect(
      within(table).getByRole("checkbox", { name: "Make Nordvik Konsult active" }),
    ).toBeChecked();
    expect(
      within(table).getByRole("checkbox", { name: "Make Ekdal Bygg active" }),
    ).not.toBeChecked();
  });

  it("are followed by what the import skips, the note on rates and Active, and no problems", async () => {
    mockServer();
    const { card } = renderCard();

    await paste(card);

    expect(card).toHaveTextContent(
      "17 entries to import · 2 already here (skipped) · 1 row without time (skipped)",
    );
    expect(card).toHaveTextContent(RATE_NOTE);
    expect(card).toHaveTextContent(NO_PROBLEMS);
    expect(importButton(card)).toHaveTextContent("Import 17 entries");
    expect(importButton(card)).toBeEnabled();
  });

  it("leave the note out when none is new", async () => {
    mockServer({
      check: () =>
        json({ ...CHECKED, customers: [GRANVIK], to_import: 10, already_here: 2, without_time: 0 }),
    });
    const { card } = renderCard();

    await paste(card);

    expect(card).toHaveTextContent("10 entries to import · 2 already here (skipped)");
    expect(card).not.toHaveTextContent("without time");
    expect(card).not.toHaveTextContent(RATE_NOTE);
  });

  it("count in Import N entries when ticked, and ask to tick one when none is", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);
    const table = customersTable(card);

    await user.click(within(table).getByRole("checkbox", { name: "Import Granvik Logistik" }));

    expect(importButton(card)).toHaveTextContent("Import 7 entries");
    expect(card).toHaveTextContent("7 entries to import · 1 row without time (skipped)");
    // An unticked new customer's rate and Active do not apply.
    await user.click(within(table).getByRole("checkbox", { name: "Import Nordvik Konsult" }));
    expect(
      within(table).getByRole("textbox", { name: "Hourly rate for Nordvik Konsult" }),
    ).toBeDisabled();
    expect(
      within(table).getByRole("checkbox", { name: "Make Nordvik Konsult active" }),
    ).toBeDisabled();
    expect(importButton(card)).toHaveTextContent("Import 3 entries");

    for (const name of ["Norrby Media", "Ekdal Bygg"]) {
      await user.click(within(table).getByRole("checkbox", { name: `Import ${name}` }));
    }

    expect(importButton(card)).toHaveTextContent(TICK_A_CUSTOMER);
    expect(importButton(card)).toBeDisabled();
  });

  it("block the import with a rate that is not a whole number", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);
    const rate = within(customersTable(card)).getByRole("textbox", {
      name: "Hourly rate for Nordvik Konsult",
    });

    await user.type(rate, "12.5");

    expect(within(card).getByText(BAD_RATE)).toBeInTheDocument();
    expect(rate).toHaveAttribute("aria-invalid", "true");
    expect(importButton(card)).toBeDisabled();

    await user.clear(rate);
    await user.type(rate, "1100");

    expect(within(card).queryByText(BAD_RATE)).toBeNull();
    expect(importButton(card)).toBeEnabled();
  });
});

describe("Import", () => {
  it("imports the ticked customers with their rates and Active, and empties the card", async () => {
    let answer: (response: Response) => void = () => {};
    mockServer({
      import: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const { card, queryClient } = renderCard();
    // The Time Tracker's day, as the cache holds it: the import changes it.
    queryClient.setQueryData(["time", "Day"], { customers: [] });
    const user = await paste(card);
    const table = customersTable(card);
    await user.click(within(table).getByRole("checkbox", { name: "Import Norrby Media" }));
    await user.type(
      within(table).getByRole("textbox", { name: "Hourly rate for Nordvik Konsult" }),
      "1100",
    );
    await user.click(within(table).getByRole("checkbox", { name: "Make Nordvik Konsult active" }));
    expect(importButton(card)).toHaveTextContent("Import 16 entries");

    await user.click(importButton(card));

    // While it runs: neither button.
    await waitFor(() => expect(importButton(card)).toHaveTextContent(IMPORTING));
    expect(importButton(card)).toBeDisabled();
    expect(within(card).getByRole("button", { name: START_OVER })).toBeDisabled();
    expect(asked("POST", "/api/data/paste/import").map((call) => call.body)).toEqual([
      {
        text: TEXT,
        header: true,
        columns: COLUMNS,
        customers: ["Granvik Logistik", "Nordvik Konsult", "Ekdal Bygg"],
        rates: { "Nordvik Konsult": 1100 },
        inactive: ["Nordvik Konsult", "Ekdal Bygg"],
      },
    ]);
    server.imports = [DEC_23, ...server.imports];
    answer(
      json({
        batch: DEC_23.batch,
        imported: 16,
        already_here: 2,
        without_time: 1,
        customers: ["Nordvik Konsult", "Ekdal Bygg"],
      } satisfies PasteImported),
    );

    const box = await within(card).findByRole("textbox", { name: PASTE_LABEL });
    expect(box).toHaveValue("");
    expect(box).toHaveFocus();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(notifications).toEqual([
      {
        text: "Imported 16 entries. Undo is under Earlier imports.",
        intent: "success",
        sticky: false,
      },
    ]);
    // The earlier imports, and the rest of the account's data.
    expect(queryClient.getQueryState(["time", "Day"])?.isInvalidated).toBe(true);
    await waitFor(() =>
      expect(earlierRows(card)).toEqual([
        "23 Dec 2026, 15:42 · 16 entries · 2 – 27 Nov 2026 · 3 customersUndo",
        "2 Nov 2026, 10:31 · 48 entries · 1 – 30 Oct 2026 · 1 customerUndo",
      ]),
    );
    expect(asked("GET", "/api/data/paste/imports")).toHaveLength(2);
    // Nothing is checked again: the card is empty.
    expect(checks()).toHaveLength(1);
  });

  it("says 1 entry for one", async () => {
    mockServer({
      import: () =>
        json({ batch: DEC_23.batch, imported: 1, already_here: 0, without_time: 0, customers: [] }),
    });
    const { card } = renderCard();
    const user = await paste(card);

    await user.click(importButton(card));

    await waitFor(() =>
      expect(notifications).toEqual([
        {
          text: "Imported 1 entry. Undo is under Earlier imports.",
          intent: "success",
          sticky: false,
        },
      ]),
    );
  });

  it("shows a refusal (409) as a warning, and checks the paste again", async () => {
    mockServer({ import: () => json({ detail: RUNNING }, 409) });
    const { card } = renderCard();
    const user = await paste(card);

    await user.click(importButton(card));

    await waitFor(() =>
      expect(notifications).toEqual([{ text: RUNNING, intent: "warning", sticky: false }]),
    );
    await waitFor(() => expect(checks()).toHaveLength(2));
    expect(checks()[1]).toEqual(checks()[0]);
    expect(customersTable(card)).toBeInTheDocument();
    await waitFor(() => expect(importButton(card)).toBeEnabled());
  });

  it("keeps the card with any other failure's message", async () => {
    mockServer({ import: () => json({ detail: "Import failed: the database went away" }, 500) });
    const { card } = renderCard();
    const user = await paste(card);

    await user.click(importButton(card));

    expect(await within(card).findByText("Import failed: the database went away")).toBeVisible();
    expect(notifications).toEqual([]);
    expect(customersTable(card)).toBeInTheDocument();
    expect(importButton(card)).toBeEnabled();
  });
});

describe("Start over", () => {
  it("empties the card: the paste box comes back, empty and focused", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);

    await user.click(within(card).getByRole("button", { name: START_OVER }));

    const box = within(card).getByRole("textbox", { name: PASTE_LABEL });
    expect(box).toHaveValue("");
    expect(box).toHaveFocus();
    expect(within(card).queryByRole("table")).toBeNull();
    expect(within(card).queryByRole("checkbox", { name: HEADER })).toBeNull();
    expect(asked("POST", "/api/data/paste/import")).toEqual([]);
  });

  it("lets a new paste be read anew, its columns guessed again", async () => {
    mockServer();
    const { card } = renderCard();
    const user = await paste(card);
    await user.click(within(card).getByRole("checkbox", { name: HEADER }));
    await waitFor(() => expect(checks()).toHaveLength(2));
    await user.click(within(card).getByRole("button", { name: START_OVER }));

    await paste(card);

    expect(checks()[2]).toEqual({ text: TEXT, header: null, columns: null });
    expect(within(card).getByRole("checkbox", { name: HEADER })).toBeChecked();
  });
});

describe("the earlier imports", () => {
  it('say "None yet." without one', async () => {
    mockServer({ imports: [] });

    const { card } = renderCard();

    expect(await within(card).findByText(NONE_YET)).toBeInTheDocument();
    expect(within(card).queryByRole("list", { name: EARLIER_HEAD })).toBeNull();
  });

  it("show each with its time in the user's zone, entries, days, customers and Undo", async () => {
    mockServer({ imports: [DEC_23, NOV_2, OCT_1] });

    const { card } = renderCard();

    await within(card).findByRole("list", { name: EARLIER_HEAD });
    expect(earlierRows(card)).toEqual([
      "23 Dec 2026, 15:42 · 16 entries · 2 – 27 Nov 2026 · 3 customersUndo",
      "2 Nov 2026, 10:31 · 48 entries · 1 – 30 Oct 2026 · 1 customerUndo",
      `1 Oct 2026, 09:05 · 0 entries · 1 – 30 Sep 2026 · 2 customers${UNDONE}`,
    ]);
    // The time as the API gives it, in the user's zone, not the browser's.
    const time = within(card).getByText("2 Nov 2026, 10:31");
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("dateTime", NOV_2.imported);
    // An undone import has no Undo.
    expect(
      within(card)
        .getAllByRole("button", { name: /^Undo the import of/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Undo the import of 23 Dec 2026, 15:42", "Undo the import of 2 Nov 2026, 10:31"]);
    expect(within(card).queryByText(NONE_YET)).toBeNull();
  });

  it("name their days: in one month, across months and years, one day, also undone", async () => {
    mockServer({
      imports: [
        { ...DEC_23, first: "2026-10-28", last: "2026-11-27" },
        { ...NOV_2, first: "2026-10-30", last: "2026-10-30" },
        OCT_20,
        { ...OCT_1, first: "2025-12-01", last: "2026-01-12" },
        {
          ...OCT_1,
          batch: "c3d4e5f6-0000-4000-8000-000000000002",
          first: "2026-09-14",
          last: "2026-09-14",
        },
      ],
    });

    const { card } = renderCard();

    await within(card).findByRole("list", { name: EARLIER_HEAD });
    expect(earlierRows(card)).toEqual([
      "23 Dec 2026, 15:42 · 16 entries · 28 Oct – 27 Nov 2026 · 3 customersUndo",
      "2 Nov 2026, 10:31 · 48 entries · 30 Oct 2026 · 1 customerUndo",
      "20 Oct 2026, 08:00 · 7 entries · 5 – 16 Oct 2026 · 2 customersUndo",
      `1 Oct 2026, 09:05 · 0 entries · 1 Dec 2025 – 12 Jan 2026 · 2 customers${UNDONE}`,
      `1 Oct 2026, 09:05 · 0 entries · 14 Sep 2026 · 2 customers${UNDONE}`,
    ]);
    // A range breaks only after its dash, as in the customers grid.
    const list = within(card).getByRole("list", { name: EARLIER_HEAD });
    expect(within(list).getByText("28 Oct –")).toBeInTheDocument();
    expect(within(list).getByText("1 Dec 2025 –")).toBeInTheDocument();
  });
});

describe("the Undo dialog", () => {
  it("asks in NiceGUI's words, and closes only with Cancel", async () => {
    mockServer();
    const { card } = renderCard();

    const { user, dialog, button, buttons } = await openUndo(card, "2 Nov 2026, 10:31");

    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent(NOV_2_TEXT);
    expect(document.getElementById(dialog.getAttribute("aria-describedby")!)).toHaveTextContent(
      NOV_2_TEXT,
    );
    expect(buttons()).toEqual([CANCEL, UNDO_IMPORT]);

    await user.keyboard("{Escape}");
    expect(dialog).toBeInTheDocument();
    expect(anyAlert()).not.toBeNull();

    await user.click(button(CANCEL));
    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(server.asked.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("says 1 time entry for one", async () => {
    mockServer({ imports: [{ ...NOV_2, entries: 1 }] });
    const { card } = renderCard();

    const { dialog } = await openUndo(card, "2 Nov 2026, 10:31");

    expect(dialog).toHaveTextContent("Its 1 time entry is removed. Customers and projects");
  });

  it("undoes the import, toasts, and its row shows Undone", async () => {
    let answer: (response: Response) => void = () => {};
    mockServer({
      undo: () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    });
    const { card, invalidated } = renderCard();
    const { user, button } = await openUndo(card, "2 Nov 2026, 10:31");

    await user.click(button(UNDO_IMPORT));

    await waitFor(() => expect(button(UNDOING)).toBeDisabled());
    expect(button(CANCEL)).toBeDisabled();
    server.imports = [{ ...NOV_2, entries: 0, undone: true }];
    answer(json({ removed: 48 }));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(notifications).toEqual([
      { text: "Import undone: 48 entries removed.", intent: "success", sticky: false },
    ]);
    expect(earlierRows(card)).toEqual([
      `2 Nov 2026, 10:31 · 0 entries · 1 – 30 Oct 2026 · 1 customer${UNDONE}`,
    ]);
    expect(
      within(card).queryByRole("button", { name: /^Undo the import of/, hidden: true }),
    ).toBeNull();
    expect(asked("POST", `/api/data/paste/imports/${NOV_2.batch}/undo`)).toHaveLength(1);
    // The earlier imports, and the rest of the account's data.
    expect(invalidated).toHaveBeenCalledWith();
    await waitFor(() => expect(asked("GET", "/api/data/paste/imports")).toHaveLength(2));
  });

  it("shows a refusal (409) as a warning, closes, and loads the list again", async () => {
    mockServer({
      undo: () => {
        server.imports = [{ ...NOV_2, entries: 0, undone: true }];
        return json({ detail: "This import is already undone" }, 409);
      },
    });
    const { card } = renderCard();
    const { user, button } = await openUndo(card, "2 Nov 2026, 10:31");

    await user.click(button(UNDO_IMPORT));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(notifications).toEqual([
      { text: "This import is already undone", intent: "warning", sticky: false },
    ]);
    await waitFor(() =>
      expect(earlierRows(card)).toEqual([
        `2 Nov 2026, 10:31 · 0 entries · 1 – 30 Oct 2026 · 1 customer${UNDONE}`,
      ]),
    );
  });

  it("keeps the dialog open with any other failure's message", async () => {
    mockServer({ undo: () => json({ detail: "Undo failed: the database went away" }, 500) });
    const { card } = renderCard();
    const { user, dialog, button } = await openUndo(card, "2 Nov 2026, 10:31");

    await user.click(button(UNDO_IMPORT));

    await waitFor(() => expect(dialog).toHaveTextContent("Undo failed: the database went away"));
    expect(anyAlert()).not.toBeNull();
    expect(notifications).toEqual([]);
    expect(button(UNDO_IMPORT)).toBeEnabled();
  });
});
