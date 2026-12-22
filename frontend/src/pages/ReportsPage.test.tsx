import { focusManager } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import type { components } from "../api/schema";
import { NO_TIME_TEXT } from "../reports/Breakdown";
import { CUSTOMERS_KEY } from "../reports/useReport";

type Report = components["schemas"]["Report"];

const TODAY = "2026-12-21"; // a Monday

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const ME = {
  user_key: 1,
  is_owner: true,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.5.0",
};

function customer(id: number, name: string, currency: string, color: string | null) {
  return { id, name, color, currency, expected_work_pct: null, enabled: true };
}

/**
 * A month's report: December 2026 to date (offset 0) or November 2026
 * (offset -1). Granvik Logistik (SEK) has more hours than Acme Analytics
 * (EUR); `empty` has no time at all.
 */
function report(offset: number, empty = false): Report {
  const december = offset === 0;
  const hours = december ? 50 : 40;
  return {
    range: december
      ? {
          start: "2026-12-01",
          end: TODAY,
          prev_start: "2026-11-01",
          prev_end: "2026-11-21",
          today: TODAY,
          current: true,
          label: { period: "month", first_day: "2026-12-01" },
        }
      : {
          start: "2026-11-01",
          end: "2026-11-30",
          prev_start: "2026-10-01",
          prev_end: "2026-10-31",
          today: TODAY,
          current: false,
          label: { period: "month", first_day: "2026-11-01" },
        },
    customers: [
      customer(1, "Acme Analytics", "EUR", "#f97316"),
      customer(2, "Granvik Logistik", "SEK", "#38bdf8"),
    ],
    totals: {
      hours: { value: empty ? 0 : hours, delta: empty ? null : 25 },
      entries: { value: empty ? 0 : 20, delta: null },
      active_days: { value: empty ? 0 : 15, delta: null },
      amounts: { values: [], delta: null },
      bonus: { values: [], delta: null },
    },
    target: { hours_per_day: 8, percent: 100, workdays: 15, hours: 120 },
    days: [],
    over_time: { step: "day", buckets: [] },
    breakdown: empty
      ? []
      : [
          {
            id: 2,
            name: "Granvik Logistik",
            currency: "SEK",
            hours: hours - 10,
            amount: 30000,
            projects: [{ id: 21, name: "Route planning", hours: hours - 10, amount: 30000 }],
          },
          {
            id: 1,
            name: "Acme Analytics",
            currency: "EUR",
            hours: 10,
            amount: 950,
            projects: [{ id: 11, name: "Workshops", hours: 10, amount: 950 }],
          },
        ],
    work_items: [],
  };
}

/**
 * The app at /next/reports. GET /api/reports answers with `answer` (by
 * default the month the offset asks for); the mock records each URL asked.
 */
function renderReports(answer: (url: URL) => Response | Promise<Response> = monthAnswer) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/me") return json(ME);
    if (url.pathname === "/api/reports") return answer(url);
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  window.history.pushState({}, "", "/next/reports");
  render(<App />);
  return fetchMock;
}

function monthAnswer(url: URL): Response {
  return json(report(Number(url.searchParams.get("offset") ?? 0)));
}

/** The /api/reports URLs asked, in order. */
function reportUrls(fetchMock: ReturnType<typeof renderReports>): string[] {
  return fetchMock.mock.calls
    .map(([input]) => String(input))
    .filter((url) => url.startsWith("/api/reports"));
}

/** A promise with its resolve. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The Total hours tile's figure. */
function totalHours(): string {
  return screen.getByRole("group", { name: "Total hours" }).textContent ?? "";
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  focusManager.setFocused(undefined);
});

describe("the Reports page", () => {
  it("shows a spinner, then this month for all customers", async () => {
    const answer = deferred<Response>();
    const fetchMock = renderReports(() => answer.promise);

    expect(await screen.findByRole("heading", { level: 1, name: "Reports" })).toBeInTheDocument();
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    answer.resolve(json(report(0)));

    expect(await screen.findByRole("group", { name: "Total hours" })).toBeInTheDocument();
    expect(totalHours()).toContain("50.0");
    expect(screen.getByText("December 2026 · to date")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Customers: All customers" })).toBeEnabled();
    expect(screen.getByRole("table", { name: "Breakdown" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Hours over time" })).toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(reportUrls(fetchMock)).toEqual(["/api/reports?period=month&offset=0"]);
  });

  it("shows the API's error instead of a report", async () => {
    renderReports(() => json({ detail: "The range starts before 1900-01-01" }, 422));

    expect(await screen.findByText("The range starts before 1900-01-01")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Total hours" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
  });

  it("shows zeros and says so for a range without time", async () => {
    renderReports(() => json(report(0, true)));

    const breakdown = await screen.findByRole("region", { name: "Breakdown" });
    expect(within(breakdown).getByText(NO_TIME_TEXT)).toBeInTheDocument();
    // The time charts say it too (ticket 05).
    for (const chart of ["Hours over time", "Cumulative vs target"]) {
      const card = screen.getByRole("region", { name: chart });
      expect(within(card).getByText(NO_TIME_TEXT)).toBeInTheDocument();
    }
    expect(totalHours()).toContain("0.0");
    // The table keeps its header and Total row, the note under them (the mockup's).
    const table = within(breakdown).getByRole("table", { name: "Breakdown" });
    expect(within(table).getByRole("rowheader", { name: "Total" })).toBeInTheDocument();
  });

  it("keeps the report while the previous month loads, then shows it", async () => {
    const user = userEvent.setup();
    const november = deferred<Response>();
    const fetchMock = renderReports((url) =>
      url.searchParams.get("offset") === "-1" ? november.promise : monthAnswer(url),
    );
    await screen.findByRole("group", { name: "Total hours" });

    await user.click(screen.getByRole("button", { name: "Previous month" }));

    await waitFor(() =>
      expect(reportUrls(fetchMock)).toContain("/api/reports?period=month&offset=-1"),
    );
    expect(totalHours()).toContain("50.0"); // still December, marked busy
    const busy = screen.getByRole("group", { name: "Total hours" }).closest("[aria-busy]");
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    // No CSV or Export of December meanwhile.
    expect(screen.getByRole("button", { name: "CSV" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Export" })).toBeDisabled();

    november.resolve(json(report(-1)));

    expect(await screen.findByText("November 2026")).toBeInTheDocument();
    expect(totalHours()).toContain("40.0");
    expect(screen.getByRole("group", { name: "Total hours" }).closest("[aria-busy]")).toBeNull();
    expect(screen.getByRole("button", { name: "Next month" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "CSV" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Export" })).toBeEnabled();
  });

  it("shows a failed step's error instead of a report, and the toolbar steps back", async () => {
    const user = userEvent.setup();
    renderReports((url) =>
      url.searchParams.get("offset") === "-1"
        ? json({ detail: "Something went wrong" }, 400)
        : monthAnswer(url),
    );
    await screen.findByRole("group", { name: "Total hours" });

    await user.click(screen.getByRole("button", { name: "Previous month" }));

    expect(await screen.findByText("Something went wrong")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Total hours" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Next month" }));
    expect(await screen.findByRole("group", { name: "Total hours" })).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
  });

  it("shows a failed refresh's error above the report, which stays", async () => {
    let fails = false;
    renderReports((url) =>
      fails ? json({ detail: "Something went wrong" }, 400) : monthAnswer(url),
    );
    await screen.findByRole("group", { name: "Total hours" });

    // The window gets focus again: the report loads again, and that fails.
    fails = true;
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });

    const error = await screen.findByText("Something went wrong");
    const tile = screen.getByRole("group", { name: "Total hours" });
    expect(error.compareDocumentPosition(tile) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(totalHours()).toContain("50.0");
  });
});

describe("the customers", () => {
  it("are the ones chosen last in this browser", async () => {
    window.localStorage.setItem(`${CUSTOMERS_KEY}.1`, JSON.stringify([2]));
    const fetchMock = renderReports();

    expect(
      await screen.findByRole("button", { name: "Customers: Granvik Logistik" }),
    ).toBeEnabled();
    expect(reportUrls(fetchMock)).toEqual(["/api/reports?period=month&offset=0&customer_id=2"]);
  });

  it("are remembered when chosen, and asked for", async () => {
    const user = userEvent.setup();
    const fetchMock = renderReports();
    await screen.findByRole("group", { name: "Total hours" });

    await user.click(screen.getByRole("button", { name: "Customers: All customers" }));
    const list = await screen.findByRole("group", { name: "Customers", hidden: true });
    await user.click(within(list).getByRole("checkbox", { name: "Acme Analytics", hidden: true }));

    await waitFor(() =>
      expect(reportUrls(fetchMock)).toContain("/api/reports?period=month&offset=0&customer_id=1"),
    );
    expect(JSON.parse(window.localStorage.getItem(`${CUSTOMERS_KEY}.1`) ?? "null")).toEqual([1]);
    // The list is still open, and its focus trap hides the page from the
    // accessibility tree on a timer of its own: the button may be hidden by now.
    expect(
      screen.getByRole("button", { name: "Customers: Acme Analytics", hidden: true }),
    ).toBeInTheDocument();
  });
});

describe("CSV", () => {
  /** The files CSV downloads: their names and contents (jsdom has no object URLs). */
  function catchDownloads() {
    const blobs: Blob[] = [];
    vi.stubGlobal(
      "URL",
      class extends URL {
        static createObjectURL = vi.fn((blob: Blob) => {
          blobs.push(blob);
          return "blob:report";
        });
        static revokeObjectURL = vi.fn();
      },
    );
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    return { blobs, names };
  }

  it("downloads the breakdown as the table is sorted", async () => {
    const user = userEvent.setup();
    const { blobs, names } = catchDownloads();
    renderReports();
    const table = await screen.findByRole("table", { name: "Breakdown" });

    const nameHeader = within(table).getByRole("columnheader", { name: /^Customer \/ Project/ });
    await user.click(within(nameHeader).getByRole("button"));
    await user.click(screen.getByRole("button", { name: "CSV" }));

    expect(names).toEqual(["report_All_2026-12-01_2026-12-21.csv"]);
    const text = new TextDecoder().decode((await blobs[0].arrayBuffer()).slice(3));
    expect(text.split("\r\n")).toEqual([
      "Customer,Project,Hours,Amount,Currency,Share",
      "Acme Analytics,,10.00,950,EUR,20",
      "Acme Analytics,Workshops,10.00,950,EUR,20",
      "Granvik Logistik,,40.00,30000,SEK,80",
      "Granvik Logistik,Route planning,40.00,30000,SEK,80",
      "",
    ]);
  });

  it("waits for the new customers' report, then downloads that one under its name", async () => {
    const user = userEvent.setup();
    const { blobs, names } = catchDownloads();
    const acme = deferred<Response>();
    renderReports((url) =>
      url.searchParams.get("customer_id") === "1" ? acme.promise : monthAnswer(url),
    );
    await screen.findByRole("table", { name: "Breakdown" });

    await user.click(screen.getByRole("button", { name: "Customers: All customers" }));
    const list = await screen.findByRole("group", { name: "Customers", hidden: true });
    await user.click(within(list).getByRole("checkbox", { name: "Acme Analytics", hidden: true }));

    // All customers' rows stay on screen meanwhile, and CSV waits.
    const csv = screen.getByRole("button", { name: "CSV", hidden: true });
    await waitFor(() => expect(csv).toBeDisabled());
    const all = report(0);
    acme.resolve(
      json({
        ...all,
        totals: { ...all.totals, hours: { value: 10, delta: null } },
        breakdown: all.breakdown.filter((c) => c.id === 1),
      }),
    );
    await waitFor(() => expect(csv).toBeEnabled());
    // Done closes the list; the page is back in the accessibility tree once its focus trap lets go.
    await user.click(within(list).getByRole("button", { name: "Done", hidden: true }));
    await user.click(await screen.findByRole("button", { name: "CSV" }));

    expect(names).toEqual(["report_Acme Analytics_2026-12-01_2026-12-21.csv"]);
    const text = new TextDecoder().decode((await blobs[0].arrayBuffer()).slice(3));
    expect(text.split("\r\n")).toEqual([
      "Customer,Project,Hours,Amount,Currency,Share",
      "Acme Analytics,,10.00,950,EUR,100",
      "Acme Analytics,Workshops,10.00,950,EUR,100",
      "",
    ]);
  });
});
