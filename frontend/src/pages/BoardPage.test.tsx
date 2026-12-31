import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import type { ColumnsProps } from "../board/Columns";
import type { HierarchyViewProps } from "../board/HierarchyView";
import type { BoardFilters } from "../board/types";
import type { BoardTab, BoardTabs, SyncStatus } from "../board/useBoard";
import { findOverlay } from "../test/overlays";

// The views as stand-ins that show the filters they get: what each view
// shows is its own tests' (tickets 14 and 16). Each has a button for the
// add it hands the page (a card's ＋, the Hierarchy's "＋ Task"), and the
// Hierarchy one that focuses #102, telling the page the add under it.
vi.mock("../board/Columns", async () => {
  const { createElement } = await import("react");
  return {
    COLUMNS_NAME: "Board",
    Columns: ({ filters, onAdd }: ColumnsProps) =>
      createElement(
        "section",
        { "aria-label": "Board", "data-filters": JSON.stringify(filters) },
        createElement(
          "button",
          {
            type: "button",
            onClick: () => onAdd?.({ customerId: 6, project: "Webshop", type: "Task", parent: 103 }),
          },
          "A card's add",
        ),
      ),
  };
});
vi.mock("../board/HierarchyView", async () => {
  const { createElement } = await import("react");
  return {
    HIERARCHY_NAME: "Hierarchy",
    HierarchyView: ({ filters, onAdd, onAddUnder }: HierarchyViewProps) =>
      createElement(
        "section",
        { "aria-label": "Hierarchy", "data-filters": JSON.stringify(filters) },
        createElement(
          "button",
          {
            type: "button",
            onClick: () =>
              onAddUnder?.({ customerId: 6, project: "Webshop", type: "User Story", parent: 102 }),
          },
          "Focus #102",
        ),
        createElement(
          "button",
          {
            type: "button",
            onClick: () => onAdd?.({ customerId: 6, project: "Webshop", type: "Task", parent: 106 }),
          },
          "A row's add",
        ),
      ),
  };
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** /api/time's answer, for the Time Tracker the rail test starts on. */
const TIME_VIEW = { span: "Day", start: "2026-12-25", end: "2026-12-25", customers: [] };

/**
 * GET /api/work-items/new's answer: the customers the add form offers. Its
 * choices are the form's own tests' (forms/AddWorkItemForm.test.tsx).
 */
const NEW_WORK_ITEM = {
  state: "ready",
  customers: [
    {
      customer_id: 7,
      customer: "Demo Helpdesk",
      color: "#a78bfa",
      kind: "demo",
      main_project: null,
      projects: [],
    },
    {
      customer_id: 6,
      customer: "Demo Webshop",
      color: "#a3e635",
      kind: "demo",
      main_project: "Webshop",
      projects: ["Webshop", "Data Platform"],
    },
  ],
  choices: null,
};

function tab(key: string, types: string[], preferred: string, more: Partial<BoardTab> = {}) {
  const [customer, project = null] = key.split(" · ");
  return {
    key,
    label: key,
    customer_id: customer === "Demo Helpdesk" ? 7 : 6,
    customer,
    project,
    color: customer === "Demo Helpdesk" ? "#a78bfa" : "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types,
    preferred_type: preferred,
    moves_state: [],
    ...more,
  } satisfies BoardTab;
}

const HELPDESK = tab("Demo Helpdesk", ["Sub-task", "Story", "Epic"], "Story");
const WEBSHOP = tab(
  "Demo Webshop · Webshop",
  ["Task", "User Story", "Feature", "Epic"],
  "User Story",
);
const PLATFORM = tab("Demo Webshop · Data Platform", ["Task", "Issue", "Epic"], "Issue");

const READY: BoardTabs = {
  state: "ready",
  syncing: false,
  tabs: [HELPDESK, WEBSHOP, PLATFORM],
  combined_levels: ["Epics", "Features", "Working items", "Tasks"],
};
const NO_TABS = { tabs: [], combined_levels: [] };

const STATUS: SyncStatus = {
  state: "ready",
  running: false,
  last_sync: "2026-12-25T15:40:00+01:00",
  last_full_sync: "2026-12-25T03:10:00+01:00",
  last_result: null,
};

interface Answers {
  board?: BoardTabs | (() => Response | Promise<Response>);
  status?: SyncStatus;
}

/** Every request the app sent: method and path. */
let requests: string[] = [];

/**
 * The app at `path`, as user 3 (no update badge), the Board's tabs and sync
 * status as given (else ready); any other API path 404s. A sync started
 * answers running, and Try again's POST /api/tracker/connect the status
 * connecting (the trackers started again).
 */
function renderAt(path: string, { board = READY, status = STATUS }: Answers = {}) {
  requests = [];
  const answers: Record<string, unknown> = {
    "/api/me": {
      user_key: 3,
      is_owner: false,
      timezone: "Europe/Stockholm",
      long_timer_hours: 9,
      version: "6.11.0",
    },
    "/api/time": TIME_VIEW,
    "/api/tracker/sync": status,
    "/api/work-items/new": NEW_WORK_ITEM,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input).split("?")[0];
      const method = init?.method ?? "GET";
      requests.push(`${method} ${url}`);
      if (url === "/api/board") return typeof board === "function" ? board() : json(board);
      if (url === "/api/tracker/sync" && method === "POST") {
        return json({ ...status, running: true, result_id: 1 }, 202);
      }
      if (url === "/api/tracker/connect" && method === "POST") {
        return json({ ...status, state: "connecting" });
      }
      const answer = answers[url];
      return answer === undefined ? json({ detail: "Not found" }, 404) : json(answer);
    }),
  );
  window.history.pushState({}, "", path);
  render(<App />);
}

/** The page's heading: the page is a chunk of its own, shown once loaded. */
function findTitle() {
  return screen.findByRole("heading", { level: 1, name: "Board" }, { timeout: 5000 });
}

function toggle() {
  return screen.getByRole("group", { name: "View" });
}

/** The toggle's buttons with whether each is pressed, in order. */
function pressed(): [string, string | null][] {
  return within(toggle())
    .getAllByRole("button")
    .map((button) => [button.textContent ?? "", button.getAttribute("aria-pressed")]);
}

function rail() {
  return screen.getByRole("navigation", { name: "Main" });
}

/** The filters the view shown got. */
function filtersOf(view: "Board" | "Hierarchy"): BoardFilters {
  return JSON.parse(screen.getByRole("region", { name: view }).dataset.filters ?? "null");
}

/** The tabs, shown once GET /api/board has answered. */
function findTabs() {
  return screen.findByRole("tablist", { name: "Board" });
}

function tabNamed(name: string) {
  return screen.getByRole("tab", { name });
}

/** The presets the add form asked GET /api/work-items/new for (its choices' queries). */
function addFormAsked(): Record<string, string>[] {
  return vi
    .mocked(fetch)
    .mock.calls.map(([input]) => new URL(String(input), "http://localhost"))
    .filter((url) => url.pathname === "/api/work-items/new" && url.search !== "")
    .map((url) => Object.fromEntries(url.searchParams));
}

/** The add form's Customer, once the customers are in. */
async function addFormCustomer(drawer: HTMLElement): Promise<HTMLSelectElement> {
  return (await within(drawer).findByRole("combobox", {
    name: "Customer",
    hidden: true,
  })) as HTMLSelectElement;
}

beforeEach(() => {
  window.localStorage.clear();
});

describe("the Board page", () => {
  it("at /next/board shows the title, the toggle on Board and the Board view", async () => {
    renderAt("/next/board");

    expect(await findTitle()).toBeInTheDocument();
    expect(pressed()).toEqual([
      ["Board", "true"],
      ["Hierarchy", "false"],
    ]);
    expect(screen.getByRole("region", { name: "Board" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Hierarchy" })).not.toBeInTheDocument();
  });

  it("puts each view's icon on its toggle button", async () => {
    renderAt("/next/board");
    await findTitle();

    const icons = within(toggle())
      .getAllByRole("button")
      .map((button) => button.querySelector("svg")?.getAttribute("data-icon"));
    expect(icons).toEqual(["board", "tree"]);
  });

  it("at /next/board/hierarchy shows the toggle on Hierarchy and the Hierarchy view", async () => {
    renderAt("/next/board/hierarchy");

    expect(await findTitle()).toBeInTheDocument();
    expect(pressed()).toEqual([
      ["Board", "false"],
      ["Hierarchy", "true"],
    ]);
    expect(screen.getByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Board" })).not.toBeInTheDocument();
  });

  it("switches the view with the toggle, which changes the address, and back", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTitle();

    await user.click(within(toggle()).getByRole("button", { name: "Hierarchy" }));

    expect(window.location.pathname).toBe("/next/board/hierarchy");
    expect(await screen.findByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Board" })).not.toBeInTheDocument();
    expect(pressed()).toEqual([
      ["Board", "false"],
      ["Hierarchy", "true"],
    ]);

    await user.click(within(toggle()).getByRole("button", { name: "Board" }));

    expect(window.location.pathname).toBe("/next/board");
    expect(await screen.findByRole("region", { name: "Board" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Hierarchy" })).not.toBeInTheDocument();
    expect(pressed()).toEqual([
      ["Board", "true"],
      ["Hierarchy", "false"],
    ]);
  });

  it("follows the address: the browser's Back shows the view before", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTitle();
    await user.click(within(toggle()).getByRole("button", { name: "Hierarchy" }));
    await screen.findByRole("region", { name: "Hierarchy" });

    window.history.back();

    expect(await screen.findByRole("region", { name: "Board" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/board");
    expect(pressed()[0]).toEqual(["Board", "true"]);
  });

  it("stays where it is when the view shown is pressed again", async () => {
    const user = userEvent.setup();
    renderAt("/next/board/hierarchy");
    await findTitle();
    const entries = window.history.length;

    await user.click(within(toggle()).getByRole("button", { name: "Hierarchy" }));

    expect(window.location.pathname).toBe("/next/board/hierarchy");
    expect(window.history.length).toBe(entries);
    expect(screen.getByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
  });
});

describe("the toolbar and the views' filters", () => {
  it("shows the tabs, the type chips and the sync line; the view gets the first tab", async () => {
    renderAt("/next/board");

    await findTabs();
    expect(tabNamed("Demo Helpdesk")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("group", { name: "Type" })).toBeInTheDocument();
    expect(screen.getByText("Synced at 15:40")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled();
    expect(filtersOf("Board")).toEqual({
      tab: "Demo Helpdesk",
      type: "Story",
      combined: false,
      level: "Working items",
      q: "",
      done: false,
    });
  });

  it("gives the views no tab until the tabs are known", async () => {
    renderAt("/next/board", { board: () => new Promise<Response>(() => {}) });

    await findTitle();
    expect(screen.getByRole("progressbar")).toBeInTheDocument(); // Loading…
    expect(filtersOf("Board")).toMatchObject({ tab: null, type: null });
  });

  it("hands the views a tab, its type, the search and Combined as they change", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();

    await user.click(tabNamed("Demo Webshop · Webshop"));
    expect(filtersOf("Board")).toMatchObject({
      tab: "Demo Webshop · Webshop",
      type: "User Story",
    });
    await user.click(within(screen.getByRole("group", { name: "Type" })).getByText("Task"));
    await user.click(tabNamed("Demo Webshop · Data Platform"));
    expect(filtersOf("Board")).toMatchObject({
      tab: "Demo Webshop · Data Platform",
      type: "Task", // the Data Platform has Tasks too
    });

    await user.type(screen.getByRole("searchbox", { name: "Search the board" }), "#101");
    await user.click(screen.getByRole("checkbox", { name: "Incl. done" }));
    await waitFor(() => expect(filtersOf("Board")).toMatchObject({ q: "#101", done: true }));

    await user.click(screen.getByRole("checkbox", { name: "Combined" }));
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Level" })).toBeInTheDocument();
    expect(filtersOf("Board")).toMatchObject({ combined: true, level: "Working items" });
  });

  it("in the Hierarchy shows the tabs and the remembered tab, Combined or not; no filters", async () => {
    window.localStorage.setItem("worktimer.board.tab.3", '"Demo Webshop · Webshop"');
    window.localStorage.setItem("worktimer.board.combined.3", "true");
    renderAt("/next/board/hierarchy");

    await findTabs();
    expect(tabNamed("Demo Webshop · Webshop")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("checkbox", { name: "Combined" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(filtersOf("Hierarchy")).toMatchObject({
      tab: "Demo Webshop · Webshop",
      combined: false,
    });
  });

  it("says when the board could not be loaded", async () => {
    renderAt("/next/board", { board: () => json({ detail: "The board is out of order" }, 400) });

    expect(await screen.findByText("The board is out of order")).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });
});

describe("the page's states", () => {
  it("connecting: Connecting to your trackers…, no tabs, Sync now disabled", async () => {
    renderAt("/next/board", {
      board: { state: "connecting", syncing: false, ...NO_TABS },
      status: { ...STATUS, state: "connecting", last_sync: null, last_full_sync: null },
    });

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Connecting to your trackers…");
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Type" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    expect(filtersOf("Board").tab).toBeNull();
  });

  it("not connected: what to check and Try again, not Connecting…, no tabs, Sync now disabled", async () => {
    renderAt("/next/board", {
      board: { state: "not_connected", syncing: false, ...NO_TABS },
      status: { ...STATUS, state: "not_connected", last_sync: null, last_full_sync: null },
    });

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "Could not connect to your trackers.Check their tokens under Settings › Trackers.",
    );
    expect(within(status).getByRole("link", { name: "Settings › Trackers" })).toHaveAttribute(
      "href",
      "/next/settings/trackers",
    );
    expect(within(status).getByRole("button", { name: "Try again" })).toBeEnabled();
    expect(screen.queryByText("Connecting to your trackers…")).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Type" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
    // In place of the columns: the view shows nothing, with no tab.
    expect(filtersOf("Board").tab).toBeNull();
  });

  it("not connected: Try again starts the trackers at once, and goes on to Connecting…", async () => {
    const user = userEvent.setup();
    let state: BoardTabs["state"] = "not_connected";
    renderAt("/next/board", {
      board: () => json({ state, syncing: false, ...NO_TABS }),
      status: { ...STATUS, state: "not_connected", last_sync: null, last_full_sync: null },
    });
    const again = await screen.findByRole("button", { name: "Try again" });
    const asked = (request: string) => requests.filter((each) => each === request).length;
    const before = asked("GET /api/board");
    expect(asked("POST /api/tracker/connect")).toBe(0);

    state = "connecting"; // the server's pause ended: its trackers start again
    await user.click(again);

    // POST /api/tracker/connect at once, its answer (connecting) the status:
    // the tabs load again, well before the next check (5 s while not connected).
    await waitFor(() => expect(asked("POST /api/tracker/connect")).toBe(1));
    await waitFor(() => expect(asked("GET /api/board")).toBeGreaterThan(before));
    expect(await screen.findByText("Connecting to your trackers…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    // Its answer, not the 404 a missing route gave: no error toast.
    expect(screen.queryByText("Not found")).not.toBeInTheDocument();
    expect(asked("POST /api/tracker/connect")).toBe(1);
  });

  it("not connected: the Hierarchy says so too", async () => {
    renderAt("/next/board/hierarchy", {
      board: { state: "not_connected", syncing: false, ...NO_TABS },
      status: { ...STATUS, state: "not_connected", last_sync: null, last_full_sync: null },
    });

    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Could not connect to your trackers.");
    expect(filtersOf("Hierarchy").tab).toBeNull();
  });

  it("the first sync with nothing cached: Syncing…", async () => {
    renderAt("/next/board", {
      board: { state: "ready", syncing: true, ...NO_TABS },
      status: { ...STATUS, running: true, last_sync: null, last_full_sync: null },
    });

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      "Syncing…Your work items show here once the first sync with your tracker is done.",
    );
    expect(screen.getByRole("button", { name: "Syncing…" })).toBeDisabled();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  });

  it("no board: NiceGUI's text with a link to Settings › Trackers", async () => {
    renderAt("/next/board", {
      board: { state: "none", syncing: false, ...NO_TABS },
      status: { ...STATUS, state: "none", last_sync: null, last_full_sync: null },
    });

    expect(
      await screen.findByText("No customers with tracker data available."),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings › Trackers" })).toHaveAttribute(
      "href",
      "/next/settings/trackers",
    );
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
  });

  it("no board either when the trackers are ready with none cached", async () => {
    renderAt("/next/board", { board: { ...READY, ...NO_TABS } });

    expect(
      await screen.findByText("No customers with tracker data available."),
    ).toBeInTheDocument();
  });

  it("a tab whose tracker is down: Not connected, with the banner", async () => {
    const down = { ...HELPDESK, connected: false, last_sync: "2026-11-27T12:50:00+01:00" };
    renderAt("/next/board", { board: { ...READY, tabs: [down, WEBSHOP] } });

    await findTabs();
    expect(tabNamed("Demo Helpdesk Not connected")).toHaveAttribute("aria-selected", "true");
    expect(
      screen.getByText(/^These are the items from its last sync, 27 Nov 2026, 12:50\./),
    ).toBeInTheDocument();
  });
});

describe("adding work items", () => {
  it("Add work item, at the title row's end, opens the add form with the tab's presets", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();
    await user.click(tabNamed("Demo Webshop · Webshop"));

    const add = screen.getByRole("button", { name: "Add work item" });
    // In the title row, after the sync line.
    expect(add.previousElementSibling).toContainElement(
      screen.getByRole("button", { name: "Sync now" }),
    );
    expect(add.closest("div")).toBe(
      screen.getByRole("heading", { level: 1, name: "Board" }).parentElement,
    );
    await user.click(add);

    const drawer = await findOverlay("New User Story");
    expect((await addFormCustomer(drawer)).value).toBe("6");
    await waitFor(() =>
      expect(addFormAsked()).toEqual([
        { customer_id: "6", project: "Webshop", type: "User Story" },
      ]),
    );
  });

  it("on the combined board opens it with Customer empty", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();
    await user.click(screen.getByRole("checkbox", { name: "Combined" }));

    await user.click(screen.getByRole("button", { name: "Add work item" }));

    const drawer = await findOverlay("New work item");
    const customer = await addFormCustomer(drawer);
    expect(customer.value).toBe("");
    expect(customer.selectedOptions[0]).toHaveTextContent("Pick a customer");
    expect(addFormAsked()).toEqual([]);
  });

  it("opens it from a view's add (a card's ＋), with its presets", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();

    await user.click(screen.getByRole("button", { name: "A card's add" }));

    await findOverlay("New Task");
    await waitFor(() =>
      expect(addFormAsked()).toEqual([{ customer_id: "6", project: "Webshop", type: "Task" }]),
    );
  });

  it("on the Hierarchy reads Add under #<id> once an item is focused, and adds under it", async () => {
    const user = userEvent.setup();
    renderAt("/next/board/hierarchy");
    await findTabs();
    expect(screen.getByRole("button", { name: "Add work item" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Focus #102" }));
    await user.click(await screen.findByRole("button", { name: "Add under #102" }));

    await findOverlay("New User Story");
    await waitFor(() =>
      expect(addFormAsked()).toEqual([
        { customer_id: "6", project: "Webshop", type: "User Story" },
      ]),
    );
  });

  it("opens it from the Hierarchy's ＋ Task", async () => {
    const user = userEvent.setup();
    renderAt("/next/board/hierarchy");
    await findTabs();

    await user.click(screen.getByRole("button", { name: "A row's add" }));

    await findOverlay("New Task");
  });

  it("has no Add work item while there is no board, nor on a tab not connected", async () => {
    renderAt("/next/board", {
      board: { state: "connecting", syncing: false, ...NO_TABS },
      status: { ...STATUS, state: "connecting", last_sync: null, last_full_sync: null },
    });
    await screen.findByRole("status");
    expect(screen.queryByRole("button", { name: "Add work item" })).not.toBeInTheDocument();
    cleanup();

    const down = { ...HELPDESK, connected: false };
    renderAt("/next/board", { board: { ...READY, tabs: [down, WEBSHOP] } });
    await findTabs();
    expect(tabNamed("Demo Helpdesk Not connected")).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("button", { name: "Add work item" })).not.toBeInTheDocument();
  });
});

describe("Sync now", () => {
  it("starts an incremental sync, Syncing… with the button disabled", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();

    await user.click(screen.getByRole("button", { name: "Sync now" }));

    expect(await screen.findByRole("button", { name: "Syncing…" })).toBeDisabled();
    expect(requests).toContain("POST /api/tracker/sync");
    const start = vi
      .mocked(fetch)
      .mock.calls.find(([, init]) => init?.method === "POST" && init.body !== undefined);
    expect(JSON.parse(String(start?.[1]?.body))).toEqual({ full: false });
  });
});

describe("the remembered choices", () => {
  it("send /next/board to the Hierarchy when that was the view last shown", async () => {
    window.localStorage.setItem("worktimer.board.view.3", '"hierarchy"');
    renderAt("/next/board");

    expect(await screen.findByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/board/hierarchy");
  });

  it("remember the view shown, and once open the page stays where the toggle goes", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTitle();

    await user.click(within(toggle()).getByRole("button", { name: "Hierarchy" }));
    await waitFor(() =>
      expect(window.localStorage.getItem("worktimer.board.view.3")).toBe('"hierarchy"'),
    );

    await user.click(within(toggle()).getByRole("button", { name: "Board" }));
    expect(await screen.findByRole("region", { name: "Board" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/board");
    expect(window.localStorage.getItem("worktimer.board.view.3")).toBe('"board"');
  });

  it("keep the tab and Combined when the page is opened again", async () => {
    const user = userEvent.setup();
    renderAt("/next/board");
    await findTabs();
    await user.click(tabNamed("Demo Webshop · Data Platform"));
    await user.click(screen.getByRole("checkbox", { name: "Combined" }));
    await user.click(within(screen.getByRole("group", { name: "Level" })).getByText("Epics"));

    cleanup(); // a reload
    renderAt("/next/board");

    expect(await screen.findByRole("checkbox", { name: "Combined" })).toBeChecked();
    expect(filtersOf("Board")).toMatchObject({
      tab: "Demo Webshop · Data Platform",
      type: "Issue",
      combined: true,
      level: "Epics",
    });
    await user.click(screen.getByRole("checkbox", { name: "Combined" }));
    expect(tabNamed("Demo Webshop · Data Platform")).toHaveAttribute("aria-selected", "true");
  });

  it("fall back to the first tab when the remembered one is gone", async () => {
    window.localStorage.setItem("worktimer.board.tab.3", '"Demo Webshop · Data Platform"');
    renderAt("/next/board", { board: { ...READY, tabs: [HELPDESK, WEBSHOP] } });

    await findTabs();
    expect(tabNamed("Demo Helpdesk")).toHaveAttribute("aria-selected", "true");
    expect(filtersOf("Board")).toMatchObject({ tab: "Demo Helpdesk", type: "Story" });
  });
});

describe("the rail's Board", () => {
  it("opens the page in place, and is marked on both views", async () => {
    const user = userEvent.setup();
    renderAt("/next/time");
    await screen.findByRole("heading", { level: 1, name: "Time Tracker" }, { timeout: 5000 });
    const board = within(rail()).getByRole("link", { name: "Board" });
    expect(board).toHaveAttribute("href", "/next/board");
    expect(board).not.toHaveAttribute("aria-current");

    await user.click(board);

    expect(await findTitle()).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/board");
    expect(board).toHaveAttribute("aria-current", "page");

    await user.click(within(toggle()).getByRole("button", { name: "Hierarchy" }));

    expect(await screen.findByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
    expect(board).toHaveAttribute("aria-current", "page");
  });
});
