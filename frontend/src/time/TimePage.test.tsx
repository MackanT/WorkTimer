import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { anyOverlay, findOverlay } from "../test/overlays";
import { MIDNIGHT_MARGIN_MS, NEW_DAY_TEXT, RUNNING_REFRESH_MS } from "../pages/TimePage";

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
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

/** /api/time's answer to `url`: its span's range, or the dates asked for. */
function timeView(url: URL, running: boolean) {
  const span = url.searchParams.get("span");
  const [start, end] = span
    ? RANGES[span]
    : [url.searchParams.get("start"), url.searchParams.get("end")];
  return {
    span: span ?? "Custom",
    start,
    end,
    customers: [
      {
        id: 1,
        name: "Acme",
        currency: "SEK",
        projects: [
          { id: 11, name: "Build", hours: 2.5, bonus: 1000, running },
          { id: 12, name: "Support", hours: 1.25, bonus: 250, running: false },
        ],
      },
      { id: 2, name: "Globex", currency: "EUR", projects: [] },
    ],
  };
}

function mockApi({ zone = "Europe/Stockholm", running = false }: Api = {}) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/me") {
      return json({
        user_key: 3,
        is_owner: false,
        timezone: zone,
        long_timer_hours: 9,
        version: "6.5.0",
      });
    }
    if (url.pathname === "/api/time") return json(timeView(url, running));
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

    await user.click(within(card("Globex")).getByRole("button", { name: "Add project" }));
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
