import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import type { DayRange } from "../time/format";
import { ENTRIES_TITLE, NO_COMMENT_TEXT, NO_ENTRIES_TEXT } from "./EntriesList";
import { ADD_TITLE, EDIT_TITLE } from "./EntryForm";
import { BACK_TO_ENTRIES, FormHost, FormOpener } from "./FormHost";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeEntry = components["schemas"]["TimeEntry"];
type ViewSpan = components["schemas"]["TimeView"]["span"];

/** Tuesday 3 March 2026, 13:00 in Stockholm. */
const NOW = new Date("2026-03-03T12:00:00Z");

const CHECKOUT = { id: 11, name: "Checkout", hours: 4.25, bonus: 100, running: false };
const SHOP: TimeCustomer = {
  id: 1,
  name: "Shop AB",
  currency: "SEK",
  color: "#a3e635",
  projects: [CHECKOUT],
};

/** Checkout's finished entries, newest first, as the server lists them. */
const ENTRIES: TimeEntry[] = [
  {
    id: 3,
    project_id: 11,
    start_local: "2026-03-02 22:30:00",
    end_local: "2026-03-03 00:45:00",
    hours: 2.25,
    comment: null,
    work_item_id: null,
  },
  {
    id: 2,
    project_id: 11,
    start_local: "2026-03-02 13:00:30",
    end_local: "2026-03-02 14:30:30",
    hours: 1.5,
    comment: "Built the summary",
    work_item_id: 103,
  },
  {
    id: 1,
    project_id: 11,
    start_local: "2025-12-30 09:00:00",
    end_local: "2025-12-30 09:30:00",
    hours: 0.5,
    comment: "Planned the release",
    work_item_id: null,
  },
];

const ALL_TIME: DayRange = { start: "2025-06-01", end: "2026-03-03" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Server {
  entries?: TimeEntry[];
  /** POST /api/entries/{id}/delete's answer; by default the entry goes. */
  remove?: (id: number) => Response;
}

/** The requests the list and its forms made: method, path and JSON body. */
let requests: { method: string; path: string; query: string; body: Record<string, unknown> }[] =
  [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(server: Server = {}) {
  requests = [];
  let entries = [...(server.entries ?? ENTRIES)];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ method, path: url.pathname, query: url.search, body });
      if (url.pathname === "/api/me") {
        return json({
          user_key: 1,
          is_owner: true,
          timezone: "Europe/Stockholm",
          long_timer_hours: 9,
          version: "6.6.0",
        });
      }
      if (url.pathname === "/api/projects/11/entries") return json({ entries });
      if (url.pathname === "/api/tracker/options") {
        return json({
          available: false,
          syncing: false,
          projects: [],
          project: null,
          items: [],
          selected_id: null,
          default_id: null,
        });
      }
      const deleting = /^\/api\/entries\/(\d+)\/delete$/.exec(url.pathname);
      if (deleting && method === "POST") {
        const id = Number(deleting[1]);
        if (server.remove) return server.remove(id);
        entries = entries.filter((entry) => entry.id !== id);
        return json({ id, project_id: 11 });
      }
      const editing = /^\/api\/entries\/(\d+)$/.exec(url.pathname);
      if (editing && method === "PUT") {
        const id = Number(editing[1]);
        const old = entries.find((entry) => entry.id === id)!;
        const saved = { ...old, comment: body.comment, end_local: "2026-03-02 15:00:00", hours: 2 };
        entries = entries.map((entry) => (entry.id === id ? saved : entry));
        return json(saved);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
});

function setup() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

/** The shell's FormHost, with Checkout's Manage entries opened from the page's "menu". */
async function renderList(span: ViewSpan = "All-Time", range: DayRange = ALL_TIME) {
  const queryClient = createQueryClient();
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={queryClient}>
        <FormHost>
          <FormOpener span={span} range={range}>
            {(openForm) => (
              <button
                type="button"
                onClick={() => openForm({ kind: "entries", customer: SHOP, project: CHECKOUT })}
              >
                Manage entries
              </button>
            )}
          </FormOpener>
        </FormHost>
      </QueryClientProvider>
    </FluentProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Manage entries" }));
  const drawer = await findOverlay(ENTRIES_TITLE);
  return { drawer, invalidated };
}

/** The list's rows, once loaded. */
async function rows(drawer: HTMLElement): Promise<HTMLElement[]> {
  return within(drawer).findAllByRole("listitem", { hidden: true });
}

function rowOf(drawer: HTMLElement, text: string): HTMLElement {
  return within(drawer)
    .getAllByRole("listitem", { hidden: true })
    .find((row) => row.textContent?.includes(text))!;
}

/** The second row's Edit and Delete. */
const EDIT_SECOND = "Edit the entry of Mon 2 Mar, 13:00";
const DELETE_SECOND = "Delete the entry of Mon 2 Mar, 13:00";

function button(inside: HTMLElement, name: string): HTMLElement {
  return within(inside).getByRole("button", { name, hidden: true });
}

/** The row's question, once its Delete was clicked. */
function question(row: HTMLElement): HTMLElement {
  return within(row).getByRole("alertdialog", { hidden: true });
}

/** The footer's text: the count and hours, beside Add time entry. */
function footer(drawer: HTMLElement): string {
  return drawer.querySelector(".fui-DrawerFooter")?.textContent ?? "";
}

describe("Manage entries", () => {
  it("lists the entries in the range, newest first: day, times, hours and comment", async () => {
    mockApi();
    const { drawer } = await renderList();

    const listed = await rows(drawer);
    expect(listed.map((row) => row.textContent)).toEqual([
      `Mon 2 Mar22:30 → Tue 3 Mar 00:45${NO_COMMENT_TEXT}2.25 h`,
      "Mon 2 Mar13:00 → 14:30Built the summary1.50 h",
      // Another year than today's: with its year.
      "Tue 30 Dec 202509:00 → 09:30Planned the release0.50 h",
    ]);
    expect(requests.find((r) => r.path === "/api/projects/11/entries")?.query).toBe(
      "?start=2025-06-01&end=2026-03-03",
    );
    expect(footer(drawer)).toBe("3 entries · 4.25 hAdd time entry");
    expect(button(listed[1], EDIT_SECOND)).toHaveAttribute("title", "Edit");
    expect(button(listed[1], DELETE_SECOND)).toHaveAttribute("title", "Delete");
  });

  it("names the project, its customer and the span in its header, with the dot", async () => {
    mockApi();
    const { drawer } = await renderList("Week", { start: "2026-03-02", end: "2026-03-08" });

    expect(drawer).toHaveTextContent("Checkout – Shop AB · this week");
    expect(drawer.querySelectorAll("[data-dot]")).toHaveLength(1);
  });

  it("names a custom range by its dates", async () => {
    mockApi();
    const { drawer } = await renderList("Custom", { start: "2026-02-23", end: "2026-03-01" });

    expect(drawer).toHaveTextContent("Checkout – Shop AB · 23 Feb – 1 Mar 2026");
    expect(requests.find((r) => r.path === "/api/projects/11/entries")?.query).toBe(
      "?start=2026-02-23&end=2026-03-01",
    );
  });

  it("says when the range has none", async () => {
    mockApi({ entries: [] });
    const { drawer } = await renderList();

    expect(await within(drawer).findByText(NO_ENTRIES_TEXT)).toBeInTheDocument();
    expect(NO_ENTRIES_TEXT).toBe("No finished entries in this range.");
    expect(footer(drawer)).toBe("Add time entry");
  });

  it("asks in the row before a delete, and Cancel keeps the entry", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    const row = (await rows(drawer))[1];

    await user.click(button(row, DELETE_SECOND));

    expect(question(row)).toHaveAccessibleName("Delete this entry? 1.50 h on Mon 2 Mar");
    expect(question(row)).toHaveTextContent("Delete this entry? 1.50 h on Mon 2 MarCancelDelete");
    expect(within(drawer).getAllByRole("alertdialog", { hidden: true })).toHaveLength(1);
    await user.click(button(question(row), "Cancel"));

    expect(within(row).queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(row).toHaveTextContent("Built the summary");
    expect(requests.filter((r) => r.method === "POST")).toEqual([]);
  });

  it("deletes in the row, and the list and the cards load again", async () => {
    const user = setup();
    mockApi();
    const { drawer, invalidated } = await renderList();
    const row = (await rows(drawer))[1];

    await user.click(button(row, DELETE_SECOND));
    await user.click(button(question(row), "Delete"));

    await waitFor(() =>
      expect(within(drawer).getAllByRole("listitem", { hidden: true })).toHaveLength(2),
    );
    expect(within(drawer).queryByText("Built the summary")).toBeNull();
    expect(footer(drawer)).toBe("2 entries · 2.75 hAdd time entry");
    expect(requests.filter((r) => r.method === "POST")).toEqual([
      {
        method: "POST",
        path: "/api/entries/2/delete",
        query: "",
        body: { request_id: expect.any(String) },
      },
    ]);
    expect(notifications).toEqual([{ text: "Entry deleted", intent: "success", sticky: false }]);
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["time"] });
    expect(invalidated).toHaveBeenCalledWith({ queryKey: ["entries"] });
  });

  it("says why a delete was refused, and keeps asking", async () => {
    const user = setup();
    mockApi({ remove: () => json({ detail: "No such entry" }, 404) });
    const { drawer } = await renderList();
    const row = (await rows(drawer))[1];

    await user.click(button(row, DELETE_SECOND));
    await user.click(button(question(row), "Delete"));

    expect(await within(drawer).findByText("No such entry")).toBeInTheDocument();
    expect(question(row)).toBeInTheDocument();
    expect(notifications).toEqual([]);
  });

  it("Edit opens the entry form filled in, with a back arrow to the list", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    const row = (await rows(drawer))[1];

    await user.click(button(row, EDIT_SECOND));

    const form = await findOverlay(EDIT_TITLE);
    const field = (label: string) => within(form).getByLabelText(label) as HTMLInputElement;
    expect(["Start date", "Start time", "End date", "End time"].map((l) => field(l).value)).toEqual(
      ["2026-03-02", "13:00", "2026-03-02", "14:30"],
    );
    expect(within(form).getByRole("textbox", { name: "Comment", hidden: true })).toHaveValue(
      "Built the summary",
    );
    expect(form).toHaveTextContent("Checkout – Shop AB");
    await user.click(within(form).getByRole("button", { name: BACK_TO_ENTRIES, hidden: true }));

    const list = await findOverlay(ENTRIES_TITLE);
    expect(await rows(list)).toHaveLength(3);
    expect(anyOverlay()).toBe(list);
  });

  it("the back arrow asks first when the edit has changes", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    const row = (await rows(drawer))[1];
    await user.click(button(row, EDIT_SECOND));
    const form = await findOverlay(EDIT_TITLE);

    await user.type(within(form).getByRole("textbox", { name: "Comment", hidden: true }), "!");
    await user.click(within(form).getByRole("button", { name: BACK_TO_ENTRIES, hidden: true }));
    expect(within(form).getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard your changes?",
    );
    await user.click(within(form).getByRole("button", { name: "Discard", hidden: true }));

    expect(await rows(await findOverlay(ENTRIES_TITLE))).toHaveLength(3);
  });

  it("saving an edit returns to the list, which loads again", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    const row = (await rows(drawer))[1];
    await user.click(button(row, EDIT_SECOND));
    const form = await findOverlay(EDIT_TITLE);
    const save = within(form).getByRole("button", { name: "Save", hidden: true });
    await waitFor(() => expect(save).toBeEnabled());

    fireEvent.change(within(form).getByLabelText("End time"), { target: { value: "15:00" } });
    await user.click(save);

    const list = await findOverlay(ENTRIES_TITLE);
    await waitFor(() => expect(rowOf(list, "Built the summary")).toHaveTextContent("2.00 h"));
    expect(requests.filter((r) => r.method === "PUT")).toEqual([
      {
        method: "PUT",
        path: "/api/entries/2",
        query: "",
        body: {
          // The start as it was, with its seconds; the end as changed.
          start: "2026-03-02T13:00:30",
          end: "2026-03-02T15:00",
          comment: "Built the summary",
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([
      { text: "Entry saved: 2.00 h", intent: "success", sticky: false },
    ]);
  });

  it("Add time entry opens the entry form, with a back arrow to the list", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    await rows(drawer);

    await user.click(within(drawer).getByRole("button", { name: "Add time entry", hidden: true }));

    const form = await findOverlay(ADD_TITLE);
    await user.click(within(form).getByRole("button", { name: BACK_TO_ENTRIES, hidden: true }));
    expect(await findOverlay(ENTRIES_TITLE)).toBeInTheDocument();
  });

  it("closes at once", async () => {
    const user = setup();
    mockApi();
    const { drawer } = await renderList();
    await rows(drawer);

    await user.click(within(drawer).getByRole("button", { name: "Close", hidden: true }));

    await waitFor(() => expect(anyOverlay()).toBeNull());
  });
});
