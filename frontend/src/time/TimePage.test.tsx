import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { anyOverlay, findOverlay } from "../test/overlays";
import { MIDNIGHT_MARGIN_MS, NEW_DAY_TEXT, RUNNING_REFRESH_MS } from "../pages/TimePage";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { NOT_WHILE_EDITING } from "./EditOrder";
import { TRACKERS_WARNED_KEY, UPDATE_TRACKER } from "./TokenWarning";

type Tracker = components["schemas"]["Tracker"];

/** What /api/time gives for each span, as on Sunday 1 March 2026. */
const RANGES: Record<string, [string, string]> = {
  Day: ["2026-03-01", "2026-03-01"],
  Week: ["2026-02-23", "2026-03-01"],
  Month: ["2026-03-01", "2026-03-31"],
  Year: ["2026-01-01", "2026-12-31"],
  "All-Time": ["2025-06-02", "2026-03-01"],
};

interface Api {
  /** The user's zone (/api/me). */
  zone?: string;
  /** Whether a timer runs on Acme's Build. */
  running?: boolean;
  /** PUT /api/order fails with a 500. */
  orderFails?: boolean;
  /** GET /api/trackers' answer; without them it answers 404. */
  trackers?: Tracker[];
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

/** What the API disabled (POST /api/projects/{id}/disable, /api/customers/{id}/disable). */
interface Disabled {
  projects: Set<number>;
  customers: Set<number>;
}

/** The order PUT /api/order saved last. */
interface SavedOrder {
  customers: number[];
  projects: Record<string, number[]>;
}

/** `items` in the order of `ids` (those not there last). */
function sorted<T extends { id: number }>(items: T[], ids: number[] | undefined): T[] {
  if (!ids) return items;
  const place = (item: T) => (ids.includes(item.id) ? ids.indexOf(item.id) : ids.length);
  return [...items].sort((a, b) => place(a) - place(b));
}

/**
 * /api/time's answer to `url`: its span's range, or the dates asked for;
 * without what was disabled, in the order saved.
 */
function timeView(url: URL, running: boolean, disabled: Disabled, saved: SavedOrder | null) {
  const span = url.searchParams.get("span");
  const [start, end] = span
    ? RANGES[span]
    : [url.searchParams.get("start"), url.searchParams.get("end")];
  const customers = [
    {
      id: 1,
      name: "Acme",
      currency: "SEK",
      projects: [
        { id: 11, name: "Build", hours: 2.5, bonus: 1000, running },
        { id: 12, name: "Support", hours: 1.25, bonus: 250, running: false },
        { id: 13, name: "Docs", hours: 0, bonus: 0, running: false },
      ],
    },
    { id: 2, name: "Globex", currency: "EUR", projects: [] },
  ];
  return {
    span: span ?? "Custom",
    start,
    end,
    customers: sorted(customers, saved?.customers)
      .filter((customer) => !disabled.customers.has(customer.id))
      .map((customer) => ({
        ...customer,
        projects: sorted(customer.projects, saved?.projects[customer.id]).filter(
          (project) => !disabled.projects.has(project.id),
        ),
      })),
  };
}

/** What the mock API was sent to PUT /api/order, in turn. */
const savedOrders: unknown[] = [];

/** While true, GET /api/time fails with a 500 (a refresh that fails). */
let timeFails = false;

function mockApi({
  zone = "Europe/Stockholm",
  running = false,
  orderFails = false,
  trackers,
}: Api = {}) {
  const disabled: Disabled = { projects: new Set(), customers: new Set() };
  let saved: SavedOrder | null = null;
  savedOrders.length = 0;
  timeFails = false;
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/order" && init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      savedOrders.push(body);
      if (orderFails) return new Response("Internal Server Error", { status: 500 });
      saved = { customers: body.customers, projects: body.projects };
      return json(saved);
    }
    if (url.pathname === "/api/customers/1/usage") {
      return json({ customer_id: 1, projects: [{ project_id: 12, hours: 3 }] });
    }
    const disabling = url.pathname.match(/^\/api\/(projects|customers)\/(\d+)\/disable$/);
    if (disabling && init?.method === "POST") {
      disabled[disabling[1] as keyof Disabled].add(Number(disabling[2]));
      return json({ id: Number(disabling[2]), name: "Disabled", enabled: false });
    }
    if (url.pathname === "/api/me") {
      return json({
        user_key: 3,
        is_owner: false,
        timezone: zone,
        long_timer_hours: 9,
        version: "6.5.0",
      });
    }
    if (url.pathname === "/api/trackers" && trackers) return json({ trackers });
    if (url.pathname === "/api/time") {
      if (timeFails) return new Response("Internal Server Error", { status: 500 });
      return json(timeView(url, running, disabled, saved));
    }
    if (url.pathname === "/api/projects" && init?.method === "POST") {
      return new Response(JSON.stringify({ id: 99, enabled_again: false }), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/api/projects") {
      return json({
        projects: [
          { id: 11, customer_id: 1, name: "Build", enabled: true, work_item_id: null },
          { id: 12, customer_id: 1, name: "Support", enabled: true, work_item_id: null },
        ],
      });
    }
    return new Response(JSON.stringify({ detail: "Not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The /api/time requests made, in order (not /api/timers, which the rail asks). */
function timeRequests(fetchMock: ReturnType<typeof mockApi>): string[] {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => new URL(url, "http://localhost").pathname === "/api/time");
}

async function renderPage() {
  window.history.pushState({}, "", "/next/time");
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: "Acme" });
}

function card(name: string) {
  return screen.getByRole("region", { name });
}

function rangeButton() {
  return screen.getByRole("button", { name: /^Date range: / });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  focusManager.setFocused(undefined);
});

describe("the Time Tracker", () => {
  it("opens on Day with the hours of every customer", async () => {
    const fetchMock = mockApi();
    await renderPage();

    expect(timeRequests(fetchMock)).toEqual(["/api/time?span=Day"]);
    expect(screen.getByRole("tab", { name: "Day" })).toHaveAttribute("aria-selected", "true");
    expect(rangeButton()).toHaveTextContent("1 Mar 2026");
    expect(within(card("Acme")).getByText("3.75 h")).toBeInTheDocument();
    expect(within(card("Globex")).getByText("0.00 h")).toBeInTheDocument(); // no projects
  });

  it("shows the range of another span", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("tab", { name: "Week" }));

    await waitFor(() => expect(rangeButton()).toHaveTextContent("23 Feb – 1 Mar 2026"));
    expect(timeRequests(fetchMock)).toContain("/api/time?span=Week");
  });

  it("shows each customer's bonus in its currency with Bonus on", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(screen.getByRole("switch", { name: "Bonus" }));

    expect(within(card("Acme")).getByText("1,250 SEK")).toBeInTheDocument();
    expect(within(card("Globex")).getByText("0 EUR")).toBeInTheDocument();
  });

  it("turns to Custom when a date is picked", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(rangeButton());
    fireEvent.change(await screen.findByLabelText("From"), { target: { value: "2026-02-20" } });

    expect(screen.getByRole("tab", { name: "Custom" })).toHaveAttribute("aria-selected", "true");
    expect(rangeButton()).toHaveTextContent("20 Feb – 1 Mar 2026");
    await waitFor(() =>
      expect(timeRequests(fetchMock)).toContain("/api/time?start=2026-02-20&end=2026-03-01"),
    );
  });
});

describe("refreshing", () => {
  it("loads again every minute while a timer runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date("2026-03-01T11:30:00Z") });
    const fetchMock = mockApi({ running: true });
    await renderPage();
    expect(timeRequests(fetchMock)).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(RUNNING_REFRESH_MS));

    await waitFor(() => expect(timeRequests(fetchMock)).toHaveLength(2));
  });

  it("does not while no timer runs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date("2026-03-01T11:30:00Z") });
    const fetchMock = mockApi({ running: false });
    await renderPage();

    await act(() => vi.advanceTimersByTimeAsync(3 * RUNNING_REFRESH_MS));

    expect(timeRequests(fetchMock)).toHaveLength(1);
  });

  it("loads again at the user's midnight and says the day changed", async () => {
    // 23:59:30 in Stockholm.
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date("2026-03-01T22:59:30Z") });
    const fetchMock = mockApi({ zone: "Europe/Stockholm" });
    await renderPage();
    await waitFor(() => expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain("/api/me"));

    await act(() => vi.advanceTimersByTimeAsync(30_000 + MIDNIGHT_MARGIN_MS));

    await waitFor(() =>
      expect(timeRequests(fetchMock)).toEqual(["/api/time?span=Day", "/api/time?span=Day"]),
    );
    expect(await screen.findByText(NEW_DAY_TEXT)).toBeInTheDocument();
  });

  it("waits for midnight in the user's zone, not the browser's", async () => {
    // The same instant is 17:59:30 in New York.
    vi.useFakeTimers({ shouldAdvanceTime: true, now: new Date("2026-03-01T22:59:30Z") });
    const fetchMock = mockApi({ zone: "America/New_York" });
    await renderPage();
    await waitFor(() => expect(fetchMock.mock.calls.map(([u]) => String(u))).toContain("/api/me"));

    await act(() => vi.advanceTimersByTimeAsync(30_000 + MIDNIGHT_MARGIN_MS));

    expect(timeRequests(fetchMock)).toHaveLength(1);
    expect(screen.queryByText(NEW_DAY_TEXT)).not.toBeInTheDocument();

    // Its own midnight, 05:00 UTC: six hours on.
    await act(() => vi.advanceTimersByTimeAsync(6 * 3_600_000));

    await waitFor(() => expect(timeRequests(fetchMock)).toHaveLength(2));
    expect(await screen.findByText(NEW_DAY_TEXT)).toBeInTheDocument();
  });
});

describe("the forms", () => {
  it("opens the project form from a card's menu and its Add project, one at a time", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Acme")).getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add project" }));
    const drawer = await findOverlay("Add project");
    expect(drawer).toHaveTextContent("Acme");
    await user.click(within(drawer).getByRole("button", { name: "Close", hidden: true }));
    await waitFor(() => expect(anyOverlay()).toBeNull());

    const globex = await screen.findByRole("region", { name: "Globex" });
    await user.click(within(globex).getByRole("button", { name: "Add project" }));
    expect(await findOverlay("Add project")).toHaveTextContent("Globex");
    expect(screen.queryAllByRole("dialog", { hidden: true })).toHaveLength(1);
  });

  it("opens Update project from a row's menu", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Acme")).getByRole("button", { name: "Support menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Update project" }));

    const drawer = await findOverlay("Update project");
    expect(within(drawer).getByRole("textbox", { name: "Name", hidden: true })).toHaveValue(
      "Support",
    );
  });

  it("keeps an open form and what was typed when a refresh fails, the error above the cards", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await user.click(within(card("Globex")).getByRole("button", { name: "Add project" }));
    const drawer = await findOverlay("Add project");
    const name = within(drawer).getByRole("textbox", { name: "Name", hidden: true });
    await user.type(name, "Ops");
    const before = timeRequests(fetchMock).length;

    // The window gets focus again: the cards load again, and that fails (after its retries).
    timeFails = true;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });

    const error = await screen.findByText(
      "WorkTimer had a problem (HTTP 500): try again",
      undefined,
      { timeout: 10_000 },
    );
    expect(timeRequests(fetchMock).length).toBeGreaterThan(before);
    // The page behind the drawer is hidden from the accessibility tree meanwhile.
    const acme = screen.getByRole("region", { name: "Acme", hidden: true });
    expect(error.compareDocumentPosition(acme) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(acme).getByText("3.75 h")).toBeInTheDocument();
    expect(name.isConnected).toBe(true); // the same form, never drawn again
    expect(name).toHaveValue("Ops");
    expect(await findOverlay("Add project")).toBe(drawer);
  });

  it("closes the open form once the tab is signed out, as it hides the cards", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();
    await user.click(within(card("Globex")).getByRole("button", { name: "Add project" }));
    await findOverlay("Add project");

    act(() => markSignedOut());

    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(await screen.findByText("Signed out — reload")).toBeInTheDocument();
  });

  it("loads the cards again after a save", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await user.click(within(card("Globex")).getByRole("button", { name: "Add project" }));
    const drawer = await findOverlay("Add project");
    const before = timeRequests(fetchMock).length;

    await user.type(within(drawer).getByRole("textbox", { name: "Name", hidden: true }), "Ops");
    await waitFor(() =>
      expect(within(drawer).getByRole("button", { name: "Add", hidden: true })).toBeEnabled(),
    );
    await user.click(within(drawer).getByRole("button", { name: "Add", hidden: true }));

    await waitFor(() => expect(anyOverlay()).toBeNull());
    await waitFor(() => expect(timeRequests(fetchMock).length).toBeGreaterThan(before));
  });
});

describe("disabling", () => {
  /** The open confirmation (aria-hidden or not, see src/test/overlays.ts). */
  async function confirmation(): Promise<HTMLElement> {
    return waitFor(() => {
      const [found] = screen.queryAllByRole("alertdialog", { hidden: true });
      if (!found) throw new Error("No confirmation is open");
      return found;
    });
  }

  it("asks before disabling a project, then its row is gone and a notification says so", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Acme")).getByRole("button", { name: "Support menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable project" }));
    const dialog = await confirmation();
    expect(dialog).toHaveTextContent("Disable Support?");
    await user.click(within(dialog).getByRole("button", { name: "Disable", hidden: true }));

    expect(await screen.findByText("Support disabled")).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(card("Acme")).queryByRole("button", { name: "Support menu" }),
      ).not.toBeInTheDocument(),
    );
    expect(within(card("Acme")).getByRole("button", { name: "Build menu" })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull());
    const posted = fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(posted.map(([input]) => String(input))).toEqual(["/api/projects/12/disable"]);
  });

  it("asks before disabling a customer, then its card is gone", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Globex")).getByRole("button", { name: "Globex menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable customer" }));
    const dialog = await confirmation();
    expect(dialog).toHaveTextContent("Your tracker connection restarts.");
    await user.click(within(dialog).getByRole("button", { name: "Disable", hidden: true }));

    expect(
      await screen.findByText("Globex disabled · your tracker connection restarts"),
    ).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("region", { name: "Globex" })).toBeNull());
    expect(card("Acme")).toBeInTheDocument();
  });

  it("leaves everything as it was on Cancel", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Acme")).getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable customer" }));
    await user.click(
      within(await confirmation()).getByRole("button", { name: "Cancel", hidden: true }),
    );

    await waitFor(() => expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull());
    expect(card("Acme")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("offers only Close while a timer runs on the project", async () => {
    mockApi({ running: true });
    const user = userEvent.setup();
    await renderPage();

    await user.click(within(card("Acme")).getByRole("button", { name: "Build menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable project" }));
    const dialog = await confirmation();

    expect(dialog).toHaveTextContent("Build's timer is running");
    const buttons = within(dialog).getAllByRole("button", { hidden: true });
    expect(buttons.map((button) => button.textContent)).toEqual(["Close"]);
  });
});

describe("Edit order", () => {
  /** The cards' names, in the page's order. */
  function cardNames(): string[] {
    return screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent ?? "");
  }

  /** A card's projects, top row first (each row's box is named after its project). */
  function rowNames(name: string): string[] {
    return within(card(name))
      .getAllByRole("checkbox")
      .map((box) => (box.getAttribute("aria-label") ?? "").replace(/^.*?: /, ""));
  }

  function button(name: string) {
    return screen.getByRole("button", { name });
  }

  async function startEditing(user: ReturnType<typeof userEvent.setup>) {
    await user.click(button("Edit order"));
    await screen.findByRole("button", { name: "Save order" });
  }

  it("moves cards with ← / → and projects with ↑ / ↓, each disabled at its end", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);

    expect(button("Move Acme left")).toBeDisabled();
    expect(button("Move Globex right")).toBeDisabled();
    expect(button("Move Build up")).toBeDisabled();
    expect(button("Move Docs down")).toBeDisabled();

    await user.click(button("Move Acme right"));
    await user.click(button("Move Docs up"));
    await user.click(button("Move Docs up"));

    expect(cardNames()).toEqual(["Globex", "Acme"]);
    expect(rowNames("Acme")).toEqual(["Docs", "Build", "Support"]);
    expect(button("Move Globex left")).toBeDisabled();
    expect(button("Move Acme right")).toBeDisabled();
    expect(savedOrders).toEqual([]); // nothing saved until Save order
  });

  it("saves every position with Save order, says so and keeps the order", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    await user.click(button("Move Globex left"));
    await user.click(button("Move Support up"));

    await user.click(button("Save order"));

    expect(await screen.findByText("Order saved")).toBeInTheDocument();
    expect(savedOrders).toEqual([
      {
        customers: [2, 1],
        projects: { "1": [12, 11, 13], "2": [] },
        request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
    await waitFor(() => expect(button("Edit order")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Move Acme left" })).not.toBeInTheDocument();
    expect(cardNames()).toEqual(["Globex", "Acme"]);
    expect(rowNames("Acme")).toEqual(["Support", "Build", "Docs"]);
    const puts = fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(puts.map(([input]) => String(input))).toEqual(["/api/order"]);
  });

  it("sorts a card's projects by use: most used first, the unused keep their order", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);

    await user.click(within(card("Acme")).getByRole("button", { name: "Sort by use (60 days)" }));

    await waitFor(() => expect(rowNames("Acme")).toEqual(["Support", "Build", "Docs"]));
    expect(await screen.findByText("Sorted by use: Save order keeps it")).toBeInTheDocument();
    expect(savedOrders).toEqual([]);
  });

  it("throws the changes away on Cancel", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    await user.click(button("Move Acme right"));
    await user.click(button("Move Build down"));

    await user.click(button("Cancel"));

    expect(button("Edit order")).toBeInTheDocument();
    expect(cardNames()).toEqual(["Acme", "Globex"]);
    expect(rowNames("Acme")).toEqual(["Build", "Support", "Docs"]);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("starts no timer meanwhile, and a running one stays ticked", async () => {
    const fetchMock = mockApi({ running: true });
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);

    const support = within(card("Acme")).getByRole("checkbox", { name: "Start timer: Support" });
    const build = within(card("Acme")).getByRole("checkbox", { name: "Timer running: Build" });
    await user.click(support);
    await user.click(build);

    expect(support).not.toBeChecked();
    expect(build).toBeChecked();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    expect(anyOverlay()).toBeNull(); // no stop dialog either
  });

  it("shows a failed save's error and stays in edit mode with the order", async () => {
    mockApi({ orderFails: true });
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    await user.click(button("Move Acme right"));

    await user.click(button("Save order"));

    expect(
      await screen.findByText("WorkTimer had a problem (HTTP 500): try again"),
    ).toBeInTheDocument();
    await waitFor(() => expect(button("Save order")).toBeEnabled());
    expect(cardNames()).toEqual(["Globex", "Acme"]);
    expect(screen.queryByText("Order saved")).not.toBeInTheDocument();
  });

  it("gives the rows grips to drag on desktop, and the arrows only at phone width", async () => {
    mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    expect(within(card("Acme")).getAllByRole("button", { name: /^Drag / })).toHaveLength(3);
    cleanup();

    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: true,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    await renderPage();
    await startEditing(user);

    expect(within(card("Acme")).queryByRole("button", { name: /^Drag / })).toBeNull();
    expect(button("Move Build down")).toBeEnabled();
  });

  it("disables the menus, Add project and Add customer meanwhile, each saying why", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    const disabled = () => [
      button("Acme menu"),
      button("Build menu"),
      button("Globex menu"),
      within(card("Acme")).getByRole("button", { name: "Add project" }),
      within(card("Globex")).getByRole("button", { name: "Add project" }),
      button("Add customer"),
    ];

    for (const each of disabled()) {
      expect(each).toHaveAttribute("aria-disabled", "true");
      expect(each).toHaveAttribute("title", NOT_WHILE_EDITING);
      await user.click(each);
    }

    expect(screen.queryByRole("menu")).toBeNull();
    expect(anyOverlay()).toBeNull();
    // Only the order changes: moving and Cancel work as before.
    await user.click(button("Move Acme right"));
    expect(cardNames()).toEqual(["Globex", "Acme"]);
    await user.click(button("Cancel"));
    for (const each of disabled()) {
      expect(each).not.toHaveAttribute("aria-disabled");
      expect(each).not.toHaveAttribute("title", NOT_WHILE_EDITING);
    }
    await user.click(button("Acme menu"));
    expect(await screen.findByRole("menu")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });

  it("is discarded when the page is left while editing", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    await renderPage();
    await startEditing(user);
    await user.click(button("Move Acme right"));
    cleanup(); // left: another page, or the tab closed

    await renderPage();

    expect(button("Edit order")).toBeInTheDocument();
    expect(cardNames()).toEqual(["Acme", "Globex"]);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });
});

describe("the token warning", () => {
  const ZONE = "Europe/Stockholm";

  /** The user's today, YYYY-MM-DD, `days` on. */
  function dayFromToday(days: number): string {
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE }).format(new Date());
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  const JIRA: Tracker = {
    name: "Kestrel Jira",
    type: "jira",
    address: "kestrel.atlassian.net",
    has_token: true,
    token_expires: dayFromToday(5),
    customers: ["Acme"],
    disabled_customers: [],
    email: "you@example.com",
  };

  beforeEach(() => window.localStorage.clear());

  it("shows on the page, and Update tracker opens the tracker's form in its place", async () => {
    mockApi({ zone: ZONE, trackers: [JIRA] });
    const user = userEvent.setup();
    await renderPage();

    const warning = await screen.findByRole("alert", {
      name: "Kestrel Jira: the token expires in 5 days",
    });
    expect(warning).toHaveAccessibleDescription(
      expect.stringContaining("Renew it in Jira, then paste the new token into the tracker."),
    );
    await user.click(within(warning).getByRole("button", { name: UPDATE_TRACKER }));

    const form = await findOverlay("Update tracker");
    expect(within(form).getByRole("textbox", { name: "Name", hidden: true })).toHaveValue(
      "Kestrel Jira",
    );
    expect(warning).not.toBeInTheDocument();
    // The user's own key (/api/me's user_key 3) holds their date: hidden for the day.
    expect(window.localStorage.getItem(`${TRACKERS_WARNED_KEY}.3`)).toBe(dayFromToday(0));
  });

  it("shows nothing once dismissed today", async () => {
    window.localStorage.setItem(`${TRACKERS_WARNED_KEY}.3`, dayFromToday(0));
    const fetchMock = mockApi({ zone: ZONE, trackers: [JIRA] });
    await renderPage();
    const asked = () =>
      fetchMock.mock.calls.map(([input]) => new URL(String(input), "http://localhost").pathname);
    await waitFor(() => expect(asked()).toContain("/api/me"));
    // The user's answer drawn (TanStack Query tells the page on a timeout of 0).
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

    expect(screen.queryByRole("alert")).toBeNull();
    expect(asked()).not.toContain("/api/trackers");
  });
});
