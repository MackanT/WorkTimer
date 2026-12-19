import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { anyOverlay, findOverlay } from "../test/overlays";
import { DATA_INPUT, NAV, PHONE_QUERY, RAIL_COLLAPSED_KEY } from "./nav";
import { notify } from "./notify";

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

beforeEach(() => {
  window.localStorage.clear();
  mockApi({ "/api/me": me(3) });
});

describe("the rail", () => {
  it("lists config_ui.yml's entries with their labels, in its order", () => {
    renderAt("/next/time");

    const labels = within(rail())
      .getAllByRole("listitem")
      .map((item) => item.textContent);
    expect(labels).toEqual([
      "Time Tracker",
      "Data Input",
      "Board",
      "Reports",
      "Query Editor",
      "Notepad",
      "Log",
      "Documentation",
      "Settings",
    ]);
    expect(labels).toEqual(NAV.map((item) => item.label));
    expect(within(rail()).getByText("WorkTimer")).toBeInTheDocument();
  });

  it("collapses to icons named by tooltips, and remembers it in this browser", async () => {
    const user = userEvent.setup();
    const first = renderAt("/next/time");

    await user.click(within(rail()).getByRole("button", { name: "Collapse menu" }));

    expect(window.localStorage.getItem(RAIL_COLLAPSED_KEY)).toBe("1");
    expect(within(rail()).queryByText("Board")).not.toBeInTheDocument();
    expect(within(rail()).queryByText("WorkTimer")).not.toBeInTheDocument();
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

  it("goes to /next/time in place, and to every other page with a page load", async () => {
    renderAt("/next/nowhere");
    const time = within(rail()).getByRole("link", { name: "Time Tracker" });
    expect(time).not.toHaveAttribute("aria-current");

    expect(time).toHaveAttribute("href", "/next/time");
    expect(clickLoadsPage(time)).toBe(false);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Time Tracker" }),
    ).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/time");
    expect(time).toHaveAttribute("aria-current", "page"); // the amber bar

    const pages = [
      ["Board", "/board"],
      ["Reports", "/reports"],
      ["Query Editor", "/query_editor"],
      ["Notepad", "/notepad"],
      ["Log", "/log"],
      ["Documentation", "/info"],
      ["Settings", "/settings"],
    ];
    for (const [label, href] of pages) {
      const link = within(rail()).getByRole("link", { name: label });
      expect(link).toHaveAttribute("href", href);
      expect(link).not.toHaveAttribute("aria-current");
      expect(clickLoadsPage(link)).toBe(true);
    }
    expect(window.location.pathname).toBe("/next/time");
  });

  it("opens the Data Input flyout, whose items open NiceGUI's dialogs", async () => {
    const user = userEvent.setup();
    renderAt("/next/time");

    await user.click(within(rail()).getByRole("button", { name: "Data Input" }));

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("Data Input")).toBeInTheDocument();
    const items = within(menu).getAllByRole("menuitem");
    expect(items.map((item) => [item.textContent, item.getAttribute("href")])).toEqual([
      ["Customers", "/time?open=customer"],
      ["Projects", "/time?open=project"],
      ["Bonus", "/time?open=bonus"],
      ["Trackers", "/time?open=tracker"],
    ]);
    expect(items).toHaveLength(DATA_INPUT.length);
    expect(clickLoadsPage(items[1])).toBe(true);
  });

  it("opens the flyout from the collapsed rail too", async () => {
    window.localStorage.setItem(RAIL_COLLAPSED_KEY, "1");
    const user = userEvent.setup();
    renderAt("/next/time");

    await user.click(within(rail()).getByRole("button", { name: "Data Input" }));

    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Trackers" })).toHaveAttribute(
      "href",
      "/time?open=tracker",
    );
  });
});

describe("the phone layout", () => {
  it("below 700 px: a top bar and the rail as a drawer; back to the rail when wider", async () => {
    const window_ = stubScreen(false);
    const user = userEvent.setup();
    renderAt("/next/time");
    expect(rail()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open menu" })).not.toBeInTheDocument();

    window_.resize(true);

    const banner = screen.getByRole("banner");
    expect(within(banner).getByText("WorkTimer")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
    expect(screen.getByRole("main")).toContainElement(
      await screen.findByRole("heading", { level: 1, name: "Time Tracker" }),
    );

    await user.click(within(banner).getByRole("button", { name: "Open menu" }));
    const drawer = await findOverlay("Menu"); // not findByRole: see src/test/overlays.ts
    expect(within(drawer).getByRole("link", { name: "Board", hidden: true })).toHaveAttribute(
      "href",
      "/board",
    );
    expect(within(drawer).getByText("Time Tracker")).toBeInTheDocument(); // labels, never collapsed

    await user.click(within(drawer).getByRole("link", { name: "Time Tracker", hidden: true }));
    await waitFor(() => expect(anyOverlay()).not.toBeInTheDocument());

    window_.resize(false);

    expect(rail()).toBeInTheDocument();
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
