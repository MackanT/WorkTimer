import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { SAVED_TEXT } from "./StopDialog";
import {
  NO_ITEMS_HINT,
  STORE_HINT,
  STORE_LABEL,
  SYNCING_HINT,
  type TrackerItem,
  type TrackerOptions,
} from "./TrackerSection";
import type { RunningTimer } from "./useTimers";

/** Sunday 1 March 2026, 12:30 in Stockholm. */
const NOW = new Date("2026-03-01T11:30:00Z");
const NOW_S = NOW.getTime() / 1000;

const TIMER: RunningTimer = {
  id: 7,
  customer_id: 1,
  customer_name: "Shop AB",
  project_id: 11,
  project_name: "Checkout",
  start_epoch: NOW_S - 3_600,
  start_local: "2026-03-01 11:30:00",
  long: false,
  since_yesterday: false,
  warnings: [],
};

function item(id: number, label: string, recommended = false): TrackerItem {
  return { id, label, recommended };
}

/** Webshop's open items: story 103 (the default) and its tasks first. */
const WEBSHOP = [
  item(103, "User Story: 103 - Show the order summary", true),
  item(105, "Task: 105 - Write tests for the summary", true),
  item(104, "Task: 104 - Build the summary component", true),
  item(113, "User Story: 113 - Suggest products while typing"),
  item(106, "User Story: 106 - Save the delivery address"),
];

/** Data Platform's open items: issue 202 (the default) and its task first. */
const DATA_PLATFORM = [
  item(202, "Issue: 202 - Load the daily orders", true),
  item(204, "Task: 204 - Schedule the nightly load", true),
  item(210, "Issue: 210 - Check row counts after each load"),
];

function options(overrides: Partial<TrackerOptions> = {}): TrackerOptions {
  return {
    available: true,
    syncing: false,
    projects: ["Webshop"],
    project: null,
    items: WEBSHOP,
    selected_id: 103,
    default_id: 103,
    ...overrides,
  };
}

const NO_TRACKER = options({
  available: false,
  projects: [],
  items: [],
  selected_id: null,
  default_id: null,
});

type Body = Record<string, unknown>;

interface Server {
  /** GET /api/tracker/options, by the tracker_project asked for ("" for none). */
  tracker: (trackerProject: string) => TrackerOptions;
  /** What POST /api/timers/stop answers in `tracker` (none: storing was not asked for). */
  stored?: { stored: boolean; message: string };
  stops: Body[];
  optionRequests: string[];
}

function server(overrides: Partial<Server> = {}): Server {
  return { tracker: () => options(), stops: [], optionRequests: [], ...overrides };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockServer(state: Server) {
  let timers = [TIMER];
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
    if (url.pathname === "/api/me") {
      return json({
        user_key: 3,
        is_owner: false,
        timezone: "Europe/Stockholm",
        long_timer_hours: 9,
        version: "6.5.0",
      });
    }
    if (url.pathname === "/api/time") {
      const running = timers.length > 0;
      return json({
        span: "Day",
        start: "2026-03-01",
        end: "2026-03-01",
        customers: [
          {
            id: 1,
            name: "Shop AB",
            currency: "SEK",
            projects: [{ id: 11, name: "Checkout", hours: 1, bonus: 100, running }],
          },
        ],
      });
    }
    if (url.pathname === "/api/timers" && method === "GET") return json({ timers });
    if (url.pathname === "/api/tracker/options" && method === "GET") {
      expect(url.searchParams.get("project_id")).toBe("11");
      const project = url.searchParams.get("tracker_project") ?? "";
      state.optionRequests.push(project);
      return json(state.tracker(project));
    }
    if (url.pathname === "/api/timers/stop" && method === "POST") {
      state.stops.push(body);
      timers = [];
      return json({
        id: 7,
        project_id: 11,
        start_local: "2026-03-01 11:30:00",
        end_local: "2026-03-01 12:30:00",
        hours: 1,
        ...(state.stored ? { tracker: state.stored } : {}),
      });
    }
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function setup() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

/** The Time Tracker with Checkout's timer running, its stop dialog open. */
async function openDialog(user: ReturnType<typeof setup>) {
  window.history.pushState({}, "", "/next/time");
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: "Shop AB" });
  await user.click(await screen.findByRole("checkbox", { name: "Timer running: Checkout" }));
  return screen.findByRole("dialog", { name: "Checkout – Shop AB" });
}

/** The dialog's tracker section, once its options are in. */
function section(dialog: HTMLElement) {
  return within(dialog).findByRole("region", { name: "Tracker" });
}

function trackerId(dialog: HTMLElement) {
  return within(dialog).getByRole("combobox", { name: "Tracker-ID" });
}

function storeSwitch(dialog: HTMLElement) {
  return within(dialog).getByRole("switch", { name: STORE_LABEL });
}

/** Tracker-ID's clear button (hidden from screen readers, as Fluent draws it). */
function clearTrackerId(dialog: HTMLElement) {
  const button = trackerId(dialog).parentElement!.querySelector(".fui-Combobox__clearIcon");
  fireEvent.click(button!);
}

/** The Tracker-ID list's options as shown, once it is open. */
async function listed(): Promise<string[]> {
  const listbox = await screen.findByRole("listbox");
  return within(listbox)
    .getAllByRole("option")
    .map((option) => option.textContent ?? "");
}

async function save(user: ReturnType<typeof setup>, dialog: HTMLElement) {
  await user.click(within(dialog).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the stop dialog's tracker section", () => {
  it("lists a one-project customer's open items, the default's subtree first; Store is on", async () => {
    mockServer(server());
    const user = setup();
    const dialog = await openDialog(user);

    const tracker = await section(dialog);

    expect(within(tracker).queryByRole("combobox", { name: "Tracker project" })).toBeNull();
    const ids = trackerId(dialog);
    expect(ids).toHaveValue("User Story: 103 - Show the order summary");
    expect(within(tracker).getByRole("switch", { name: STORE_LABEL })).toBeChecked();
    await user.click(ids);
    expect(await listed()).toEqual([
      "★ User Story: 103 - Show the order summary",
      "★ Task: 105 - Write tests for the summary",
      "★ Task: 104 - Build the summary component",
      "User Story: 113 - Suggest products while typing",
      "User Story: 106 - Save the delivery address",
    ]);
  });

  it("says under Store to tracker that it posts the comment", async () => {
    mockServer(server());
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);

    expect(storeSwitch(dialog)).toHaveAccessibleDescription(STORE_HINT);
    expect(STORE_HINT).toBe("Posts the comment to the work item when you save.");
  });

  it("Save logs the entry for the item and stores the comment: both notified", async () => {
    const state = server({ stored: { stored: true, message: "Comment added successfully." } });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);
    await user.type(within(dialog).getByRole("textbox", { name: "Comment" }), "Summary done");

    await save(user, dialog);

    expect(state.stops).toEqual([
      expect.objectContaining({
        project_id: 11,
        comment: "Summary done",
        work_item_id: 103,
        store_to_tracker: true,
      }),
    ]);
    expect(await screen.findByText(SAVED_TEXT)).toBeInTheDocument();
    expect(await screen.findByText("Comment added successfully.")).toBeInTheDocument();
  });

  it("a tracker that fails still saves the entry, and says why", async () => {
    const state = server({
      stored: { stored: false, message: "Work item with ID 103 does not exist." },
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);

    await save(user, dialog);

    expect(await screen.findByText(SAVED_TEXT)).toBeInTheDocument();
    expect(await screen.findByText("Work item with ID 103 does not exist.")).toBeInTheDocument();
  });

  it("another item can be searched for and chosen, and Store switched off", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    const tracker = await section(dialog);
    const ids = trackerId(dialog);

    await user.clear(ids);
    await user.type(ids, "suggest typing");
    expect(await listed()).toEqual(["User Story: 113 - Suggest products while typing"]);
    await user.click(screen.getByRole("option", { name: /113/ }));
    await user.click(within(tracker).getByRole("switch", { name: STORE_LABEL }));

    expect(ids).toHaveValue("User Story: 113 - Suggest products while typing");
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: 113, store_to_tracker: false }),
    );
  });

  it("without a default item nothing is chosen and Store is off", async () => {
    const state = server({
      tracker: () =>
        options({ items: WEBSHOP.map((i) => ({ ...i, recommended: false })), selected_id: null,
          default_id: null }),
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    const tracker = await section(dialog);

    expect(trackerId(dialog)).toHaveValue("");
    expect(within(tracker).getByRole("switch", { name: STORE_LABEL })).not.toBeChecked();
    expect(within(tracker).getByRole("switch", { name: STORE_LABEL })).toBeDisabled();
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: null, store_to_tracker: false }),
    );
  });

  it("Store is off and disabled while Tracker-ID is empty, also when the default item is not listed", async () => {
    // The project's default item (103) is closed: the server preselects nothing.
    const state = server({
      tracker: () => options({ items: WEBSHOP.slice(3), selected_id: null, default_id: 103 }),
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);

    expect(trackerId(dialog)).toHaveValue("");
    expect(storeSwitch(dialog)).not.toBeChecked();
    expect(storeSwitch(dialog)).toBeDisabled();
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: null, store_to_tracker: false }),
    );
  });

  it("choosing an item lets Store be switched on; clearing the item turns it off", async () => {
    const state = server({
      tracker: () =>
        options({
          items: WEBSHOP.map((i) => ({ ...i, recommended: false })),
          selected_id: null,
          default_id: null,
        }),
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);
    expect(storeSwitch(dialog)).toBeDisabled();

    await user.click(trackerId(dialog));
    await user.click(await screen.findByRole("option", { name: /113/ }));

    expect(storeSwitch(dialog)).toBeEnabled();
    expect(storeSwitch(dialog)).not.toBeChecked(); // nothing was preselected
    await user.click(storeSwitch(dialog));
    expect(storeSwitch(dialog)).toBeChecked();

    clearTrackerId(dialog);

    await waitFor(() => expect(trackerId(dialog)).toHaveValue(""));
    expect(storeSwitch(dialog)).not.toBeChecked();
    expect(storeSwitch(dialog)).toBeDisabled();
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: null, store_to_tracker: false }),
    );
  });

  it("Store is off while a search has cleared Tracker-ID, and as it was once an item is chosen", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await section(dialog);
    expect(storeSwitch(dialog)).toBeChecked(); // 103 preselected

    await user.clear(trackerId(dialog));

    expect(storeSwitch(dialog)).not.toBeChecked();
    expect(storeSwitch(dialog)).toBeDisabled();
    await user.type(trackerId(dialog), "delivery");
    await user.click(await screen.findByRole("option", { name: /106/ }));
    expect(storeSwitch(dialog)).toBeChecked();
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: 106, store_to_tracker: true }),
    );
  });

  it("a customer with several tracker projects picks the project; another lists its own items", async () => {
    const state = server({
      tracker: (project) =>
        project === "Webshop"
          ? options({
              projects: ["Webshop", "Data Platform"],
              project: "Webshop",
              items: WEBSHOP.map((i) => ({ ...i, recommended: false })),
              selected_id: null,
              default_id: 202,
            })
          : options({
              projects: ["Webshop", "Data Platform"],
              project: "Data Platform",
              items: DATA_PLATFORM,
              selected_id: 202,
              default_id: 202,
            }),
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    const tracker = await section(dialog);

    const project = within(tracker).getByRole("combobox", { name: "Tracker project" });
    expect(within(project).getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Webshop",
      "Data Platform",
    ]);
    expect(project).toHaveValue("Data Platform");
    expect(trackerId(dialog)).toHaveValue("Issue: 202 - Load the daily orders");

    await user.selectOptions(project, "Webshop");

    await waitFor(() => expect(state.optionRequests).toEqual(["", "Webshop"]));
    expect(project).toHaveValue("Webshop");
    await waitFor(() => expect(trackerId(dialog)).toHaveValue(""));
    // Webshop preselects nothing: Store is off until an item is chosen and it is switched on.
    expect(storeSwitch(dialog)).not.toBeChecked();
    expect(storeSwitch(dialog)).toBeDisabled();
    await user.click(trackerId(dialog));
    expect(await listed()).toHaveLength(WEBSHOP.length);
    await user.click(screen.getByRole("option", { name: /106/ }));
    expect(storeSwitch(dialog)).not.toBeChecked();
    await user.click(storeSwitch(dialog));
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: 106, store_to_tracker: true }),
    );
  });

  it("a customer without a tracker gets no section, and the stop no work item", async () => {
    const state = server({ tracker: () => NO_TRACKER });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    await waitFor(() => expect(state.optionRequests).toEqual([""]));

    expect(within(dialog).queryByRole("region", { name: "Tracker" })).toBeNull();
    expect(within(dialog).queryByRole("switch", { name: STORE_LABEL })).toBeNull();
    await save(user, dialog);
    expect(state.stops[0]).toEqual(
      expect.objectContaining({ work_item_id: null, store_to_tracker: false }),
    );
  });

  it("says so while the first sync runs, and lists the items once it is done", async () => {
    let syncing = true;
    const state = server({
      tracker: () =>
        syncing ? options({ syncing: true, items: [], selected_id: null }) : options(),
    });
    mockServer(state);
    const user = setup();
    const dialog = await openDialog(user);
    const tracker = await section(dialog);
    expect(tracker).toHaveTextContent(SYNCING_HINT);
    // No item yet, though the project has a default one: Store is off.
    expect(storeSwitch(dialog)).not.toBeChecked();
    expect(storeSwitch(dialog)).toBeDisabled();
    // Meanwhile the comment is written (the dialog keeps the focus).
    await user.type(within(dialog).getByRole("textbox", { name: "Comment" }), "Loaded");

    syncing = false;
    await act(() => vi.advanceTimersByTimeAsync(5_000));

    await waitFor(() =>
      expect(trackerId(dialog)).toHaveValue("User Story: 103 - Show the order summary"),
    );
    expect(tracker).not.toHaveTextContent(SYNCING_HINT);
    expect(tracker).not.toHaveTextContent(NO_ITEMS_HINT);
    expect(storeSwitch(dialog)).toBeChecked(); // the preselected item is listed now
  });
});
