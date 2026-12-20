import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { STORE_HINT, STORE_LABEL } from "../timers/TrackerSection";
import {
  ADD_TITLE,
  EDIT_TITLE,
  END_BEFORE_START_TEXT,
  EntryForm,
  LATER_DAY_TEXT,
  PICK_TIMES_TEXT,
  WORK_ITEM_PLACEHOLDER,
} from "./EntryForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TrackerOptions = components["schemas"]["TrackerOptions"];
type TimeEntry = components["schemas"]["TimeEntry"];

/** Sunday 1 March 2026, 12:30 in Stockholm (00:30 on Monday in Auckland). */
const NOW = new Date("2026-03-01T11:30:00Z");

const CHECKOUT = { id: 11, name: "Checkout", hours: 1, bonus: 100, running: false };
const SHOP: TimeCustomer = {
  id: 1,
  name: "Shop AB",
  currency: "SEK",
  color: "#a3e635",
  projects: [CHECKOUT],
};

/** Shop AB's tracker, connected: story 103 is Checkout's default item. */
const CONNECTED: TrackerOptions = {
  available: true,
  syncing: false,
  projects: ["Webshop"],
  project: null,
  items: [
    { id: 103, label: "User Story: 103 - Show the order summary", recommended: true },
    { id: 113, label: "User Story: 113 - Suggest products while typing", recommended: false },
  ],
  selected_id: 103,
  default_id: 103,
};

/** No tracker connection; the project's default work item is 4812. */
const NOT_CONNECTED: TrackerOptions = {
  available: false,
  syncing: false,
  projects: [],
  project: null,
  items: [],
  selected_id: null,
  default_id: 4812,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Server {
  zone?: string;
  /** GET /api/me waits for this, when given. */
  meAnswered?: Promise<void>;
  tracker?: TrackerOptions;
  /** POST /api/entries's answer; by default the entry, with `tracker` when storing was asked. */
  add?: (body: Record<string, unknown>) => Response;
  /** What POST /api/entries answers in `tracker` when storing was asked. */
  stored?: { stored: boolean; message: string };
  /** PUT /api/entries/{id}'s answer; by default the entry as sent. */
  edit?: (body: Record<string, unknown>) => Response;
  /** POST /api/entries/{id}/delete's answer; by default it is deleted. */
  remove?: () => Response;
}

/** The entries the form posted, with the JSON it sent. */
let posts: Record<string, unknown>[] = [];
/** Edit's saves and deletes: the path and the JSON sent. */
let edits: { path: string; body: Record<string, unknown> }[] = [];
let deletes: { path: string; body: Record<string, unknown> }[] = [];
let trackerAsked = 0;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(server: Server = {}) {
  posts = [];
  edits = [];
  deletes = [];
  trackerAsked = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/api/me") {
        await server.meAnswered;
        return json({
          user_key: 1,
          is_owner: true,
          timezone: server.zone ?? "Europe/Stockholm",
          long_timer_hours: 9,
          version: "6.6.0",
        });
      }
      if (url.pathname === "/api/tracker/options") {
        expect(url.searchParams.get("project_id")).toBe("11");
        trackerAsked += 1;
        return json(server.tracker ?? CONNECTED);
      }
      if (url.pathname === "/api/entries/70" && method === "PUT") {
        edits.push({ path: url.pathname, body });
        if (server.edit) return server.edit(body);
        return json({
          ...ENTRY,
          start_local: `${String(body.start).replace("T", " ")}`.padEnd(19, ":00"),
          end_local: `${String(body.end).replace("T", " ")}`.padEnd(19, ":00"),
          hours: 2,
          comment: body.comment,
        });
      }
      if (url.pathname === "/api/entries/70/delete" && method === "POST") {
        deletes.push({ path: url.pathname, body });
        return server.remove ? server.remove() : json({ id: 70, project_id: 11 });
      }
      if (url.pathname === "/api/entries" && method === "POST") {
        posts.push(body);
        if (server.add) return server.add(body);
        return json(
          {
            id: 70,
            project_id: 11,
            start_local: `${String(body.start).replace("T", " ")}:00`,
            end_local: `${String(body.end).replace("T", " ")}:00`,
            hours: 1,
            comment: body.comment,
            work_item_id: body.work_item_id,
            tracker: body.store_to_tracker ? server.stored : null,
          },
          201,
        );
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

/** A finished entry of Checkout's, as Manage entries lists it. */
const ENTRY: TimeEntry = {
  id: 70,
  project_id: 11,
  start_local: "2026-02-27 09:00:30",
  end_local: "2026-02-27 10:30:30",
  hours: 1.5,
  comment: "Built the summary",
  work_item_id: 103,
};

async function renderForm(
  customer: TimeCustomer = SHOP,
  edit?: { entry: TimeEntry; onBack?: () => void },
) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <EntryForm
          customer={customer}
          project={CHECKOUT}
          entry={edit?.entry}
          onClose={onClose}
          onBack={edit?.onBack}
          backLabel={edit?.onBack && "Back to the entries"}
        />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(edit ? EDIT_TITLE : ADD_TITLE);
  const q = within(drawer);
  const field = (label: string) => q.getByLabelText(label) as HTMLInputElement;
  return {
    onClose,
    drawer,
    startDate: () => field("Start date"),
    startTime: () => field("Start time"),
    endDate: () => field("End date"),
    endTime: () => field("End time"),
    /** The duration's line. */
    status: () => q.getByRole("status", { hidden: true }),
    comment: () => q.getByRole("textbox", { name: "Comment", hidden: true }),
    workItem: () => q.queryByRole("textbox", { name: "Work item", hidden: true }),
    tracker: () => q.findByRole("region", { name: "Tracker", hidden: true }),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
  };
}

/** The times as the fields show them: start date, start time, end date, end time. */
function shown(form: Awaited<ReturnType<typeof renderForm>>): string[] {
  return [form.startDate(), form.startTime(), form.endDate(), form.endTime()].map((f) => f.value);
}

describe("Add time entry", () => {
  it("is titled with the project and its customer, with the customer's dot", async () => {
    mockApi();
    const form = await renderForm();

    expect(form.drawer).toHaveTextContent("Checkout – Shop AB");
    expect(form.drawer.querySelectorAll("[data-dot]")).toHaveLength(1);
  });

  it("starts an hour ago and ends now, on the user's clock", async () => {
    mockApi();
    const form = await renderForm();

    await waitFor(() =>
      expect(shown(form)).toEqual(["2026-03-01", "11:30", "2026-03-01", "12:30"]),
    );
    expect(form.status()).toHaveTextContent("1.00 h");
    expect(form.comment()).toHaveAttribute("placeholder", "What work was done?");
  });

  it("takes the defaults from the user's zone, not the browser's", async () => {
    mockApi({ zone: "Pacific/Auckland" });
    const form = await renderForm();

    // 00:30 on Monday in Auckland: the start is still Sunday there.
    await waitFor(() =>
      expect(shown(form)).toEqual(["2026-03-01", "23:30", "2026-03-02", "00:30"]),
    );
    expect(form.status()).toHaveTextContent("1.00 h · ends the next day or later");
  });

  it("waits for the user's zone: no times and Add disabled until it is known", async () => {
    let answer: () => void = () => {};
    mockApi({ meAnswered: new Promise<void>((resolve) => (answer = resolve)) });
    const form = await renderForm();
    await form.tracker();

    expect(shown(form)).toEqual(["", "", "", ""]);
    expect(form.button("Add")).toBeDisabled();

    answer();
    await waitFor(() => expect(form.startTime().value).toBe("11:30"));
    expect(form.button("Add")).toBeEnabled();
  });

  it("refuses an end before the start, in red, with Add disabled", async () => {
    mockApi();
    const form = await renderForm();
    await waitFor(() => expect(form.endTime().value).toBe("12:30"));
    await form.tracker();

    fireEvent.change(form.endTime(), { target: { value: "11:29" } });

    expect(form.status()).toHaveTextContent(END_BEFORE_START_TEXT);
    expect(END_BEFORE_START_TEXT).toBe("The end is before the start.");
    expect(form.endTime()).toHaveAttribute("aria-invalid", "true");
    expect(form.endDate()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Add")).toBeDisabled();

    // The next day: across midnight, which is fine.
    fireEvent.change(form.endDate(), { target: { value: "2026-03-02" } });
    expect(form.status()).toHaveTextContent("23.98 h · ends the next day or later");
    expect(form.endTime()).not.toHaveAttribute("aria-invalid");
    expect(form.button("Add")).toBeEnabled();
  });

  // Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in
  // summer time, then in winter time (decision 45).
  it("reads an end in the repeated autumn hour after the start", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    await waitFor(() => expect(form.endTime().value).toBe("12:30"));
    await form.tracker();

    // The start is the first pass (02:45 summer time): 02:30 is the second, 45 minutes later.
    fireEvent.change(form.startDate(), { target: { value: "2026-10-25" } });
    fireEvent.change(form.startTime(), { target: { value: "02:45" } });
    fireEvent.change(form.endDate(), { target: { value: "2026-10-25" } });
    fireEvent.change(form.endTime(), { target: { value: "02:30" } });

    expect(form.status()).toHaveTextContent("0.75 h");
    expect(form.status()).not.toHaveTextContent(LATER_DAY_TEXT);
    expect(form.endTime()).not.toHaveAttribute("aria-invalid");
    expect(form.button("Add")).toBeEnabled();

    // Started 03:10 (winter time): 02:30 is before it in either pass.
    fireEvent.change(form.startTime(), { target: { value: "03:10" } });
    expect(form.status()).toHaveTextContent(END_BEFORE_START_TEXT);
    expect(form.endTime()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Add")).toBeDisabled();

    fireEvent.change(form.startTime(), { target: { value: "02:45" } });
    await user.click(form.button("Add"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts).toEqual([
      expect.objectContaining({ start: "2026-10-25T02:45", end: "2026-10-25T02:30" }),
    ]);
  });

  it("asks for both times when one is cleared", async () => {
    mockApi();
    const form = await renderForm();
    await waitFor(() => expect(form.startTime().value).toBe("11:30"));
    await form.tracker();

    fireEvent.change(form.startTime(), { target: { value: "" } });

    expect(form.status()).toHaveTextContent(PICK_TIMES_TEXT);
    expect(form.button("Add")).toBeDisabled();
  });

  it("with a tracker: the section with the default item, and Add stores the comment", async () => {
    const user = setup();
    mockApi({ stored: { stored: true, message: "Comment added successfully." } });
    const form = await renderForm();
    const tracker = await form.tracker();
    await waitFor(() => expect(form.startTime().value).toBe("11:30"));

    expect(within(tracker).getByRole("combobox", { name: "Tracker-ID", hidden: true })).toHaveValue(
      "User Story: 103 - Show the order summary",
    );
    const store = within(tracker).getByRole("switch", { name: STORE_LABEL, hidden: true });
    expect(store).toBeChecked();
    expect(store).toHaveAccessibleDescription(STORE_HINT);
    expect(form.workItem()).toBeNull();
    fireEvent.change(form.startTime(), { target: { value: "09:00" } });
    await user.type(form.comment(), "Built the summary");
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts).toEqual([
      {
        project_id: 11,
        start: "2026-03-01T09:00",
        end: "2026-03-01T12:30",
        comment: "Built the summary",
        work_item_id: 103,
        store_to_tracker: true,
        request_id: expect.any(String),
      },
    ]);
    expect(notifications).toEqual([
      { text: "Entry added", intent: "success", sticky: false },
      { text: "Comment added successfully.", intent: "success", sticky: false },
    ]);
  });

  it("a tracker that fails still adds the entry, and says why", async () => {
    const user = setup();
    mockApi({ stored: { stored: false, message: "Tracker not connected yet" } });
    const form = await renderForm();
    await form.tracker();
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      ["Entry added", "success"],
      ["Tracker not connected yet", "error"],
    ]);
  });

  it("with Store to tracker off, nothing is posted to the tracker", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    const tracker = await form.tracker();
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    await user.click(within(tracker).getByRole("switch", { name: STORE_LABEL, hidden: true }));
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts[0]).toMatchObject({ comment: null, work_item_id: 103, store_to_tracker: false });
    expect(notifications.map((n) => n.text)).toEqual(["Entry added"]);
  });

  it("without a tracker: a Work item field with the project's default item", async () => {
    const user = setup();
    mockApi({ tracker: NOT_CONNECTED });
    const form = await renderForm();
    await waitFor(() => expect(form.workItem()).not.toBeNull());
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    expect(within(form.drawer).queryByRole("region", { name: "Tracker", hidden: true })).toBeNull();
    expect(form.workItem()).toHaveValue("4812");
    expect(form.workItem()).toHaveAttribute("placeholder", WORK_ITEM_PLACEHOLDER);
    await user.clear(form.workItem()!);
    await user.type(form.workItem()!, "12a");
    expect(form.drawer).toHaveTextContent("A work item is a number.");
    expect(form.button("Add")).toBeDisabled();
    await user.clear(form.workItem()!);
    await user.type(form.workItem()!, "4900");
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts[0]).toMatchObject({ work_item_id: 4900, store_to_tracker: false });
  });

  it("without a tracker, an empty Work item adds an entry for none", async () => {
    const user = setup();
    mockApi({ tracker: { ...NOT_CONNECTED, default_id: null } });
    const form = await renderForm({ ...SHOP, color: null });
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    expect(form.drawer.querySelector("[data-dot]")).toBeNull();
    expect(form.workItem()).toHaveValue("");
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts[0]).toMatchObject({ work_item_id: null, store_to_tracker: false });
  });

  it("keeps the form open with the server's refusal", async () => {
    const user = setup();
    mockApi({ add: () => json({ detail: "No such project" }, 404) });
    const form = await renderForm();
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    await user.click(form.button("Add"));

    expect(await within(form.drawer).findByText("No such project")).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("sends a lost request's id again on the next try", async () => {
    const user = setup();
    let lose = true;
    mockApi();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("/api/entries") && lose) {
        lose = false;
        posts.push(JSON.parse(String(init?.body)));
        throw new TypeError("Failed to fetch");
      }
      return answer(input, init);
    });
    const form = await renderForm();
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    await user.click(form.button("Add"));
    await within(form.drawer).findByText(/Could not reach WorkTimer/);
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts).toHaveLength(2);
    expect(posts[1].request_id).toBe(posts[0].request_id);
  });

  it("closes at once without changes, and asks first with some", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    await waitFor(() => expect(form.button("Add")).toBeEnabled());

    await user.type(form.comment(), "x");
    await user.click(form.button("Close"));
    expect(within(form.drawer).getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard your changes?",
    );
    expect(form.onClose).not.toHaveBeenCalled();

    await user.click(form.button("Keep editing"));
    await user.clear(form.comment());
    await user.click(form.button("Close"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });
});

describe("Edit entry", () => {
  async function renderEdit(entry: TimeEntry = ENTRY) {
    const onBack = vi.fn();
    const form = await renderForm(SHOP, { entry, onBack });
    return { ...form, onBack };
  }

  it("is filled in with the entry, without a tracker or a work item", async () => {
    mockApi();
    const form = await renderEdit();

    expect(form.drawer).toHaveTextContent("Checkout – Shop AB");
    expect(shown(form)).toEqual(["2026-02-27", "09:00", "2026-02-27", "10:30"]);
    expect(form.comment()).toHaveValue("Built the summary");
    await waitFor(() => expect(form.status()).toHaveTextContent("1.50 h"));
    expect(within(form.drawer).queryByRole("region", { name: "Tracker", hidden: true })).toBeNull();
    expect(form.workItem()).toBeNull();
    expect(trackerAsked).toBe(0);
    expect(form.button("Back to the entries")).toBeInTheDocument();
  });

  it("saves the times and comment, those unchanged with their seconds, and goes back", async () => {
    const user = setup();
    mockApi();
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    // Across midnight: it ends the next day.
    fireEvent.change(form.endDate(), { target: { value: "2026-02-28" } });
    fireEvent.change(form.endTime(), { target: { value: "00:15" } });
    expect(form.status()).toHaveTextContent("15.25 h · ends the next day or later");
    await user.clear(form.comment());
    await user.type(form.comment(), "Night release");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onBack).toHaveBeenCalledOnce());
    expect(form.onClose).not.toHaveBeenCalled();
    expect(edits).toEqual([
      {
        path: "/api/entries/70",
        body: {
          start: "2026-02-27T09:00:30",
          end: "2026-02-28T00:15",
          comment: "Night release",
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([
      { text: "Entry saved: 2.00 h", intent: "success", sticky: false },
    ]);
  });

  it("sends an emptied comment as none", async () => {
    const user = setup();
    mockApi();
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    await user.clear(form.comment());
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onBack).toHaveBeenCalledOnce());
    expect(edits[0].body).toMatchObject({
      start: "2026-02-27T09:00:30",
      end: "2026-02-27T10:30:30",
      comment: null,
    });
  });

  it("waits for the user's zone before Save", async () => {
    let answer: () => void = () => {};
    mockApi({ meAnswered: new Promise<void>((resolve) => (answer = resolve)) });
    const form = await renderEdit();

    expect(shown(form)).toEqual(["2026-02-27", "09:00", "2026-02-27", "10:30"]);
    expect(form.button("Save")).toBeDisabled();

    answer();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());
  });

  it("refuses an end before the start, with Save disabled", async () => {
    mockApi();
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    fireEvent.change(form.endTime(), { target: { value: "08:59" } });

    expect(form.status()).toHaveTextContent(END_BEFORE_START_TEXT);
    expect(form.endTime()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Save")).toBeDisabled();
  });

  it("takes an entry that ends in the second pass of the repeated autumn hour", async () => {
    // Stored 02:45 summer time to 02:30 winter time: the clock reads 02:45 to 02:30.
    const user = setup();
    mockApi();
    const form = await renderEdit({
      ...ENTRY,
      start_local: "2026-10-25 02:45:00",
      end_local: "2026-10-25 02:30:00",
      hours: 0.75,
    });
    await waitFor(() => expect(form.status()).toHaveTextContent("0.75 h"));
    expect(form.endTime()).not.toHaveAttribute("aria-invalid");

    await user.clear(form.comment());
    await user.type(form.comment(), "Night release");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onBack).toHaveBeenCalledOnce());
    expect(edits).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ start: "2026-10-25T02:45:00", end: "2026-10-25T02:30:00" }),
      }),
    ]);
  });

  it("keeps the form open with the server's refusal", async () => {
    const user = setup();
    mockApi({
      edit: () => json({ detail: "The entry's timer is still running. Stop it first." }, 409),
    });
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    await user.click(form.button("Save"));

    expect(
      await within(form.drawer).findByText("The entry's timer is still running. Stop it first."),
    ).toBeInTheDocument();
    expect(form.onBack).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("Delete in the footer asks there, then deletes the entry and goes back", async () => {
    const user = setup();
    mockApi();
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    await user.click(form.button("Delete"));
    const question = within(form.drawer).getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Delete this entry?");
    expect(question).toHaveTextContent("Fri 27 Feb09:00 → 10:30 · 1.50 h");
    expect(deletes).toEqual([]);
    await user.click(within(question).getByRole("button", { name: "Delete", hidden: true }));

    await waitFor(() => expect(form.onBack).toHaveBeenCalledOnce());
    expect(deletes).toEqual([
      { path: "/api/entries/70/delete", body: { request_id: expect.any(String) } },
    ]);
    expect(edits).toEqual([]);
    expect(notifications).toEqual([{ text: "Entry deleted", intent: "success", sticky: false }]);
  });

  it("Cancel on the question keeps the entry; a refused delete says why", async () => {
    const user = setup();
    mockApi({ remove: () => json({ detail: "No such entry" }, 404) });
    const form = await renderEdit();
    await waitFor(() => expect(form.button("Save")).toBeEnabled());

    await user.click(form.button("Delete"));
    await user.click(
      within(within(form.drawer).getByRole("alertdialog", { hidden: true })).getByRole("button", {
        name: "Cancel",
        hidden: true,
      }),
    );
    expect(within(form.drawer).queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(deletes).toEqual([]);

    await user.click(form.button("Delete"));
    await user.click(
      within(within(form.drawer).getByRole("alertdialog", { hidden: true })).getByRole("button", {
        name: "Delete",
        hidden: true,
      }),
    );

    expect(await within(form.drawer).findByText("No such entry")).toBeInTheDocument();
    expect(form.onBack).not.toHaveBeenCalled();
  });

  it("Cancel goes back without saving", async () => {
    const user = setup();
    mockApi();
    const form = await renderEdit();

    await user.type(form.comment(), " and more");
    await user.click(form.button("Cancel"));

    expect(form.onBack).toHaveBeenCalledOnce();
    expect(edits).toEqual([]);
  });
});
