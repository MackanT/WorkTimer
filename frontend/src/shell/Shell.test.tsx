import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { BrowserRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { FormOpener } from "../forms/FormHost";
import { LIST_TITLE } from "../forms/TrackersList";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { TRACKERS_WARNED_KEY, UPDATE_TRACKER } from "../time/TokenWarning";
import { NAV, PHONE_QUERY, RAIL_COLLAPSED_KEY } from "./nav";
import { notify } from "./notify";
import { Shell } from "./Shell";

type Tracker = components["schemas"]["Tracker"];

function me(userKey: number) {
  return {
    user_key: userKey,
    is_owner: userKey === 1,
    timezone: "Europe/Stockholm",
    long_timer_hours: 9,
    version: "6.5.0",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** /api/time's answer: one customer, Acme, with one project. */
const TIME_VIEW = {
  span: "Day",
  start: "2026-03-01",
  end: "2026-03-01",
  customers: [
    {
      id: 1,
      name: "Acme",
      currency: "SEK",
      projects: [{ id: 2, name: "Build", hours: 2.25, bonus: 225, running: false }],
    },
  ],
};

/**
 * The API, answering each path with its body (a fresh Response per call),
 * /api/time with TIME_VIEW unless given; others 404.
 */
function mockApi(given: Record<string, unknown>) {
  const answers: Record<string, unknown> = { "/api/time": TIME_VIEW, ...given };
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const path = String(input).split("?")[0];
    return path in answers ? json(answers[path]) : json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The app at `path` (beforeEach: user 3, who gets no update badge). */
function renderAt(path: string) {
  window.history.pushState({}, "", path);
  return render(<App />);
}

type MediaListener = (event: { matches: boolean; media: string }) => void;

/**
 * A window `phone` or desktop wide, which `resize` changes later. Only the
 * phone query matches (Fluent's reduced-motion query asks too, and never does).
 */
function stubScreen(phone: boolean) {
  const phoneListeners = new Set<MediaListener>();
  let narrow = phone;
  vi.stubGlobal("matchMedia", (query: string) => {
    const listeners = query === PHONE_QUERY ? phoneListeners : new Set<MediaListener>();
    return {
      get matches() {
        return query === PHONE_QUERY && narrow;
      },
      media: query,
      onchange: null,
      addEventListener: (_: string, listener: MediaListener) => listeners.add(listener),
      removeEventListener: (_: string, listener: MediaListener) => listeners.delete(listener),
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
  });
  return {
    resize(toPhone: boolean) {
      narrow = toPhone;
      act(() => {
        for (const listener of phoneListeners) listener({ matches: narrow, media: PHONE_QUERY });
      });
    },
  };
}

/**
 * Whether clicking `link` leaves the browser to load its page: true for a
 * plain link, false when the router handled it in place (it prevents the
 * default). The page load itself is stopped here (jsdom has none).
 */
function clickLoadsPage(link: HTMLElement): boolean {
  let loads = false;
  const listener = (event: MouseEvent) => {
    loads = !event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("click", listener);
  try {
    fireEvent.click(link);
  } finally {
    window.removeEventListener("click", listener);
  }
  return loads;
}

function rail() {
  return screen.getByRole("navigation", { name: "Main" });
}

/** The app's mark (Rail.tsx's AppMark) inside `container`, or null. */
function appMark(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>("[data-app-mark]");
}

/**
 * That `mark` is the app's mark, decorative (the name beside it says what it
 * is): the clock, hidden from screen readers, with the name next.
 */
function expectAppMark(mark: HTMLElement | null) {
  expect(mark).not.toBeNull();
  expect(mark).toHaveAttribute("aria-hidden", "true");
  expect(mark?.querySelector('[data-icon="clock"]')).not.toBeNull();
  expect(mark?.nextElementSibling).toHaveTextContent(/^WorkTimer$/);
}

/**
 * The rail's entries: config_ui.yml's navigation without Data Input, Log and
 * Documentation, which only NiceGUI has (decision 44 of build 3; spec
 * next-ui-build-5 D10: Log and Documentation are inside Settings).
 */
const ENTRIES = ["Time Tracker", "Board", "Reports", "Query Editor", "Notepad", "Settings"];

/**
 * How long a lazy page's heading may take to show: its chunk loads first, and
 * under load the 1 s default was too short (decision 56's Q2). The checks say
 * 5 s themselves (src/test/setup.ts's default too), so they keep it whatever
 * that default becomes.
 */
const LAZY_PAGE = { timeout: 5000 };

beforeEach(() => {
  window.localStorage.clear();
  mockApi({ "/api/me": me(3) });
});

describe("the rail", () => {
  it("lists config_ui.yml's entries but Data Input, Log and Documentation, in order", () => {
    renderAt("/next/time");

    const labels = within(rail())
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(labels).toEqual(ENTRIES);
    expect(labels).toEqual(NAV.map((item) => item.label));
    for (const gone of ["Data Input", "Log", "Documentation"]) {
      expect(within(rail()).queryByText(gone)).not.toBeInTheDocument();
    }
    expect(within(rail()).getByText("WorkTimer")).toBeInTheDocument();
    expectAppMark(appMark(rail()));
  });

  it("collapses to icons named by tooltips, and remembers it in this browser", async () => {
    const user = userEvent.setup();
    const first = renderAt("/next/time");

    await user.click(within(rail()).getByRole("button", { name: "Collapse menu" }));

    expect(window.localStorage.getItem(RAIL_COLLAPSED_KEY)).toBe("1");
    expect(within(rail()).queryByText("Board")).not.toBeInTheDocument();
    expect(within(rail()).queryByText("WorkTimer")).not.toBeInTheDocument();
    expect(appMark(rail())).toBeNull(); // the mark goes with the name, as before
    const board = within(rail()).getByRole("link", { name: "Board" }); // named by its tooltip
    await user.hover(board);
    // Board's tooltip among any others: on a slow worker the Collapse button's
    // own tooltip ("Expand menu" by then) was still showing.
    await waitFor(() =>
      expect(screen.getAllByRole("tooltip").map((tip) => tip.textContent)).toContain("Board"),
    );

    first.unmount();
    renderAt("/next/time"); // a reload: still collapsed

    expect(within(rail()).queryByText("Board")).not.toBeInTheDocument();
    await user.click(within(rail()).getByRole("button", { name: "Expand menu" }));
    expect(within(rail()).getByText("Board")).toBeInTheDocument();
    expect(window.localStorage.getItem(RAIL_COLLAPSED_KEY)).toBe("0");
  });

  it("starts open in a browser that never collapsed it", () => {
    renderAt("/next/time");

    expect(within(rail()).getByRole("button", { name: "Collapse menu" })).toBeInTheDocument();
    expect(within(rail()).getByText("Settings")).toBeInTheDocument();
  });

  it("goes to the new pages in place, and to every other page with a page load", async () => {
    renderAt("/next/nowhere");
    const time = within(rail()).getByRole("link", { name: "Time Tracker" });
    expect(time).not.toHaveAttribute("aria-current");

    expect(time).toHaveAttribute("href", "/next/time");
    expect(clickLoadsPage(time)).toBe(false);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Time Tracker" }, LAZY_PAGE),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/time");
    expect(time).toHaveAttribute("aria-current", "page"); // the amber bar

    // The Board is the new page too (spec next-ui-build-7, D9), marked on its Hierarchy.
    const board = within(rail()).getByRole("link", { name: "Board" });
    expect(board).toHaveAttribute("href", "/next/board");
    expect(clickLoadsPage(board)).toBe(false);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Board" }, LAZY_PAGE),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/board");
    expect(board).toHaveAttribute("aria-current", "page");
    expect(time).not.toHaveAttribute("aria-current");
    act(() => {
      window.history.pushState({}, "", "/next/board/hierarchy");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByRole("region", { name: "Hierarchy" })).toBeInTheDocument();
    expect(board).toHaveAttribute("aria-current", "page");

    // Reports is the new page too (spec next-ui-build-4, D10).
    const reports = within(rail()).getByRole("link", { name: "Reports" });
    expect(reports).toHaveAttribute("href", "/next/reports");
    expect(clickLoadsPage(reports)).toBe(false);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Reports" }, LAZY_PAGE),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/reports");
    expect(reports).toHaveAttribute("aria-current", "page");
    expect(board).not.toHaveAttribute("aria-current");

    // So is Settings (spec next-ui-build-5, D10), marked on each of its sections.
    const settings = within(rail()).getByRole("link", { name: "Settings" });
    expect(settings).toHaveAttribute("href", "/next/settings");
    expect(clickLoadsPage(settings)).toBe(false);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }, LAZY_PAGE),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/settings");
    expect(settings).toHaveAttribute("aria-current", "page");
    expect(reports).not.toHaveAttribute("aria-current");
    act(() => {
      window.history.pushState({}, "", "/next/settings/log");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(
      await screen.findByRole("heading", { level: 2, name: "Log" }, LAZY_PAGE),
    ).toBeInTheDocument();
    expect(settings).toHaveAttribute("aria-current", "page");

    const pages = [
      ["Query Editor", "/query_editor"],
      ["Notepad", "/notepad"],
    ];
    for (const [label, href] of pages) {
      const link = within(rail()).getByRole("link", { name: label });
      expect(link).toHaveAttribute("href", href);
      expect(link).not.toHaveAttribute("aria-current");
      expect(clickLoadsPage(link)).toBe(true);
    }
    expect(window.location.pathname).toBe("/next/settings/log");
  });
});

describe("the phone layout", () => {
  it("below 700 px: a top bar and the rail as a drawer; back to the rail when wider", async () => {
    const window_ = stubScreen(false);
    const user = userEvent.setup();
    renderAt("/next/time");
    expect(rail()).toBeInTheDocument();
    expectAppMark(appMark(rail()));
    expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();

    window_.resize(true);

    const banner = screen.getByRole("banner");
    expect(within(banner).getByText("WorkTimer")).toBeInTheDocument();
    // The rail's mark (spec next-ui-build-6, D6), after the menu button as in the mockup.
    const mark = appMark(banner);
    expectAppMark(mark);
    expect(mark?.previousElementSibling).toBe(
      within(banner).getByRole("button", { name: "Open menu" }),
    );
    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toContainElement(
      await screen.findByRole("heading", { level: 1, name: "Time Tracker" }, LAZY_PAGE),
    );

    await user.click(within(banner).getByRole("button", { name: "Open menu" }));
    const drawer = await findOverlay("Menu"); // not findByRole: see src/test/overlays.ts
    expect(
      within(drawer)
        .getAllByRole("listitem", { hidden: true })
        .map((item) => item.textContent),
    ).toEqual(ENTRIES); // no Data Input on a phone either
    expect(within(drawer).getByRole("link", { name: "Board", hidden: true })).toHaveAttribute(
      "href",
      "/next/board",
    );
    expect(within(drawer).getByRole("link", { name: "Settings", hidden: true })).toHaveAttribute(
      "href",
      "/next/settings",
    );
    expect(within(drawer).getByText("Time Tracker")).toBeInTheDocument(); // labels, never collapsed

    await user.click(within(drawer).getByRole("link", { name: "Time Tracker", hidden: true }));
    await waitFor(() => expect(anyOverlay()).not.toBeInTheDocument());

    window_.resize(false);

    expect(rail()).toBeInTheDocument();
    expectAppMark(appMark(rail())); // the rail keeps its mark on desktop
    expect(screen.queryByRole("banner")).not.toBeInTheDocument();
  });

  it("starts as a phone on a narrow window, the drawer closed", () => {
    stubScreen(true);
    renderAt("/next/time");

    expect(screen.getByRole("button", { name: "Open menu" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
    expectAppMark(appMark(screen.getByRole("banner")));
  });

  it("closes the drawer from its own button", async () => {
    stubScreen(true);
    const user = userEvent.setup();
    renderAt("/next/time");

    await user.click(screen.getByRole("button", { name: "Open menu" }));
    const drawer = await findOverlay("Menu");
    await user.click(within(drawer).getByRole("button", { name: "Close menu", hidden: true }));

    await waitFor(() => expect(anyOverlay()).not.toBeInTheDocument());
  });
});

describe("notifications", () => {
  it("shows what a page sends with notify()", async () => {
    renderAt("/next/time");

    act(() => notify("Timer stopped", "success"));

    expect(await screen.findByText("Timer stopped")).toBeInTheDocument();
  });

  it("keeps a sticky one until it is dismissed", async () => {
    const user = userEvent.setup();
    renderAt("/next/time");

    act(() => notify("Running since yesterday", "warning", { sticky: true }));
    expect(await screen.findByText("Running since yesterday")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));

    await waitFor(() =>
      expect(screen.queryByText("Running since yesterday")).not.toBeInTheDocument(),
    );
  });

  it("shows one sent before the shell was up", async () => {
    notify("Sent early", "info");

    renderAt("/next/time");

    expect(await screen.findByText("Sent early")).toBeInTheDocument();
  });
});

describe("the form host and the token warning, on a page that is not the Time Tracker", () => {
  const ZONE = "Europe/Stockholm";

  /** The user's today, YYYY-MM-DD, `days` on. */
  function dayFromToday(days: number): string {
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE }).format(new Date());
    const date = new Date(`${today}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() + days);
    return date.toISOString().slice(0, 10);
  }

  /** A tracker whose token expires in 5 days. */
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
  const WARNING = "Kestrel Jira: the token expires in 5 days";
  const OPEN_TRACKERS = "Open the trackers";

  /** A page of the shell's own: a test route, whose button opens the Trackers list. */
  function TestPage() {
    return (
      <FormOpener>
        {(openForm) => (
          <>
            <h1>Test page</h1>
            <button type="button" onClick={() => openForm({ kind: "trackers" })}>
              {OPEN_TRACKERS}
            </button>
          </>
        )}
      </FormOpener>
    );
  }

  /** The shell at /next/test, a route only this test has (/next/other is another one). */
  function renderTestRoute() {
    mockApi({ "/api/me": me(3), "/api/trackers": { trackers: [JIRA] } });
    window.history.pushState({}, "", "/next/test");
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <BrowserRouter basename="/next">
            <Shell>
              <Routes>
                <Route path="test" element={<TestPage />} />
                <Route path="other" element={<h1>Other page</h1>} />
              </Routes>
            </Shell>
          </BrowserRouter>
        </QueryClientProvider>
      </FluentProvider>,
    );
  }

  /** The Trackers list, opened from the test page's button. */
  async function openTrackers(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole("button", { name: OPEN_TRACKERS }));
    return findOverlay(LIST_TITLE);
  }

  it("shows the warning there, and its Update tracker opens the tracker's form", async () => {
    const user = userEvent.setup();
    renderTestRoute();

    const warning = await screen.findByRole("alert", { name: WARNING });
    expect(screen.getByRole("heading", { level: 1, name: "Test page" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Time Tracker" })).not.toBeInTheDocument();
    // A card over the page, not inside it.
    expect(screen.getByRole("main")).not.toContainElement(warning);

    await user.click(within(warning).getByRole("button", { name: UPDATE_TRACKER }));

    const form = await findOverlay("Update tracker");
    expect(within(form).getByRole("textbox", { name: "Name", hidden: true })).toHaveValue(
      "Kestrel Jira",
    );
    expect(warning).not.toBeInTheDocument();
    // Hidden for the day, under the user's own key (/api/me's user_key 3), as on the Time Tracker.
    expect(window.localStorage.getItem(`${TRACKERS_WARNED_KEY}.3`)).toBe(dayFromToday(0));
  });

  it("opens a form the page asks for, one at a time", async () => {
    const user = userEvent.setup();
    renderTestRoute();

    const list = await openTrackers(user);

    expect(
      await within(list).findByRole("list", { name: LIST_TITLE, hidden: true }),
    ).toHaveTextContent("Kestrel Jira");
    expect(screen.queryAllByRole("dialog", { hidden: true })).toHaveLength(1);
  });

  it("keeps a notification readable while a form is open: the drawer hides only the page", async () => {
    const user = userEvent.setup();
    renderTestRoute();
    const drawer = await openTrackers(user);
    // In jsdom Tabster takes the drawer in as the open modal only once the focus
    // moves inside it (a browser does at once: src/test/overlays.ts). Then it
    // hides the page from screen readers, within 250 ms.
    act(() => within(drawer).getAllByRole("button", { hidden: true })[0].focus());
    await waitFor(() => expect(screen.queryByRole("main")).toBeNull());

    act(() => notify("Comment added", "success"));
    await screen.findByRole("listitem", { name: "Comment added" });
    // Tabster's next pass hides a plain element added beside it: once it has, the pass has run.
    const beside = document.body.appendChild(document.createElement("div"));
    try {
      await waitFor(() => expect(beside).toHaveAttribute("aria-hidden", "true"));

      const toast = screen.getByRole("listitem", { name: "Comment added" });
      // The toast's top-level element is not hidden, and the Toaster's live regions are in it.
      let top: HTMLElement = toast;
      while (top.parentElement && top.parentElement !== document.body) top = top.parentElement;
      expect(top.parentElement).toBe(document.body);
      expect(top).not.toHaveAttribute("aria-hidden");
      const live = Array.from(top.querySelectorAll("[aria-live]"));
      expect(live.length).toBeGreaterThan(0);
      for (const region of live) expect(region.closest('[aria-hidden="true"]')).toBeNull();
      expect(screen.queryByRole("main")).toBeNull();
    } finally {
      beside.remove();
    }
  });

  it("closes the open form when the tab is signed out, and shows no warning then", async () => {
    const user = userEvent.setup();
    renderTestRoute();
    await screen.findByRole("alert", { name: WARNING });
    await openTrackers(user);

    act(() => markSignedOut());

    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: "Test page" })).toBeInTheDocument();
  });

  it("closes the open form when another page is shown (the browser's Back)", async () => {
    const user = userEvent.setup();
    renderTestRoute();
    await openTrackers(user);

    act(() => {
      window.history.pushState({}, "", "/next/other");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Other page", hidden: true }),
    ).toBeInTheDocument();
    await waitFor(() => expect(anyOverlay()).toBeNull());
  });
});
