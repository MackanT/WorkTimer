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
  END_BEFORE_START_TEXT,
  EntryForm,
  PICK_TIMES_TEXT,
  WORK_ITEM_PLACEHOLDER,
} from "./EntryForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TrackerOptions = components["schemas"]["TrackerOptions"];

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
}

/** The entries the form posted, with the JSON it sent. */
let posts: Record<string, unknown>[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(server: Server = {}) {
  posts = [];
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
        return json(server.tracker ?? CONNECTED);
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

async function renderForm(customer: TimeCustomer = SHOP) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <EntryForm customer={customer} project={CHECKOUT} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(ADD_TITLE);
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
