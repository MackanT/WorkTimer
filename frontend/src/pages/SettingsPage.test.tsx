import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { NOT_FOUND_TEXT, PHONE_QUERY } from "../shell/nav";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * The sections, in the list's order: their place, name, description and the
 * icon of their row (the mockup's).
 */
const SECTIONS = [
  ["general", "General", "Time zone, targets and the accent colour", "tune"],
  ["trackers", "Trackers", "Tracker connections and sync", "sync"],
  ["work-items", "Work items", "Form defaults, templates, contacts", "form"],
  ["tags", "Tags", "Tags offered on a new work item", "tag"],
  ["data", "Data", "Backups and imports", "data"],
  ["log", "Log", "What WorkTimer did for you, live", "terminal"],
  ["help", "Help", "Guides, shortcuts, changelog and version", "book"],
] as const;

/** The icons a list row draws, by name (icons.tsx's data-icon). */
function rowIcons(link: HTMLElement): (string | null)[] {
  return [...link.querySelectorAll("svg")].map((icon) => icon.getAttribute("data-icon"));
}

/** A window phone-wide or not: only the phone query matches, and only on a phone. */
function stubScreen(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query === PHONE_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

/** The app at `path`, as user 3 (no update badge); any other API path 404s. */
function renderAt(path: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) =>
      String(input).split("?")[0] === "/api/me"
        ? json({
            user_key: 3,
            is_owner: false,
            timezone: "Europe/Stockholm",
            long_timer_hours: 9,
            version: "6.9.0",
          })
        : json({ detail: "Not found" }, 404),
    ),
  );
  window.history.pushState({}, "", path);
  render(<App />);
}

function sectionList() {
  return screen.getByRole("navigation", { name: "Settings sections" });
}

function findSectionList() {
  return screen.findByRole("navigation", { name: "Settings sections" });
}

/** The open section: the region its heading names. */
function findSection(name: string) {
  return screen.findByRole("region", { name });
}

/**
 * Whether clicking `link` leaves the browser to load its page: true for a
 * plain link, false when the router handled it in place. The page load
 * itself is stopped here (jsdom has none).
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

beforeEach(() => {
  window.localStorage.clear();
});

describe("on a desktop", () => {
  beforeEach(() => stubScreen(false));

  it("lists the sections by name alone, and /next/settings shows General", async () => {
    renderAt("/next/settings");

    // The page is a chunk of its own: it shows once loaded.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
    const links = within(sectionList()).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(
      SECTIONS.map(([key]) => `/next/settings/${key}`),
    );
    // Each row its icon and name; the descriptions only a phone's list shows.
    expect(links.map((link) => link.textContent)).toEqual(SECTIONS.map(([, name]) => name));
    for (const [i, [, name, description, icon]] of SECTIONS.entries()) {
      expect(links[i]).toHaveAccessibleName(name);
      expect(links[i]).not.toHaveAccessibleDescription();
      expect(within(sectionList()).queryByText(description)).toBeNull();
      expect(rowIcons(links[i])).toEqual([icon]); // no chevron
    }

    const general = await findSection("General");
    expect(within(general).getByRole("heading", { level: 2 })).toHaveTextContent("General");
    expect(general).toHaveTextContent("Time zone, targets and the accent colour");
    expect(links[0]).toHaveAttribute("aria-current", "page");
    expect(links.slice(1).filter((link) => link.hasAttribute("aria-current"))).toEqual([]);
    // The rail's one Settings entry is marked on every Settings address.
    const rail = screen.getByRole("navigation", { name: "Main" });
    expect(within(rail).getByRole("link", { name: "Settings" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it.each(SECTIONS)(
    "shows /next/settings/%s beside the list, marked in it",
    async (key, name, description) => {
      renderAt(`/next/settings/${key}`);

      const section = await findSection(name);
      expect(within(section).getByRole("heading", { level: 2, name })).toBeInTheDocument();
      expect(section).toHaveTextContent(description);
      const marked = within(sectionList()).getByRole("link", { current: "page" });
      expect(marked).toHaveAccessibleName(name);
      expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
    },
  );

  it("shows Help for a doc's address", async () => {
    renderAt("/next/settings/help/excel_import");

    expect(await findSection("Help")).toBeInTheDocument();
    expect(within(sectionList()).getByRole("link", { current: "page" })).toHaveAccessibleName(
      "Help",
    );
  });

  it("opens a section from the list in place", async () => {
    renderAt("/next/settings");
    await findSection("General");

    const log = within(sectionList()).getByRole("link", { name: "Log" });
    expect(clickLoadsPage(log)).toBe(false);

    expect(await findSection("Log")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/settings/log");
    expect(screen.queryByRole("region", { name: "General" })).toBeNull();
    expect(log).toHaveAttribute("aria-current", "page");
    expect(within(sectionList()).getByRole("link", { name: "General" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("shows Data's three cards", async () => {
    renderAt("/next/settings/data");

    const data = await findSection("Data");
    // The section is a chunk of its own: its cards show once loaded.
    for (const name of ["Backups", "Import an account", "Import time from Excel"]) {
      expect(await within(data).findByRole("region", { name })).toBeInTheDocument();
    }
    expect(within(data).queryByRole("link", { name: "Open the old Settings" })).toBeNull();
  });

  it("shows Tags' card", async () => {
    renderAt("/next/settings/tags");

    const tags = await findSection("Tags");
    // The section is a chunk of its own: its card shows once loaded.
    expect(await within(tags).findByRole("region", { name: "Your tags" })).toBeInTheDocument();
    expect(within(sectionList()).getByRole("link", { current: "page" })).toHaveAccessibleName(
      "Tags",
    );
  });

  it.each([
    ["an unknown section", "/next/settings/nowhere"],
    ["an address below a section", "/next/settings/general/more"],
    ["an address below a doc", "/next/settings/help/guide/more"],
  ])("says the page does not exist for %s", async (_, path) => {
    renderAt(path);

    expect(await screen.findByText(NOT_FOUND_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Settings" })).toBeNull();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });
});

describe("at a phone's width", () => {
  beforeEach(() => stubScreen(true));

  it("shows the list alone at /next/settings, no section marked", async () => {
    renderAt("/next/settings");

    // The page is a chunk of its own: it shows once loaded.
    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
    const links = within(sectionList()).getAllByRole("link");
    // Each row its icon, name and description, and a chevron at its end.
    expect(links.map((link) => link.textContent)).toEqual(
      SECTIONS.map(([, name, description]) => `${name}${description}`),
    );
    for (const [i, [, name, description, icon]] of SECTIONS.entries()) {
      expect(links[i]).toHaveAccessibleName(name);
      expect(links[i]).toHaveAccessibleDescription(description);
      expect(rowIcons(links[i])).toEqual([icon, "chevron"]);
    }
    expect(links.filter((link) => link.hasAttribute("aria-current"))).toEqual([]);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
  });

  it("shows a section alone, with ‹ Settings back to the list", async () => {
    const user = userEvent.setup();
    renderAt("/next/settings");

    await user.click(within(await findSectionList()).getByRole("link", { name: "Trackers" }));

    const trackers = await findSection("Trackers");
    expect(window.location.pathname).toBe("/next/settings/trackers");
    expect(trackers).toHaveTextContent("Tracker connections and sync");
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();

    const back = within(trackers).getByRole("link", { name: "Settings" });
    expect(back).toHaveAttribute("href", "/next/settings");
    await user.click(back);

    expect(await findSectionList()).toBeVisible();
    expect(window.location.pathname).toBe("/next/settings");
    expect(screen.queryByRole("region")).toBeNull();
  });

  it("opens a section's address straight on that section", async () => {
    renderAt("/next/settings/help/guide");

    const help = await findSection("Help");
    expect(within(help).getByRole("link", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
  });

  it("says the page does not exist for an unknown section", async () => {
    renderAt("/next/settings/nowhere");

    expect(await screen.findByText(NOT_FOUND_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull(); // no back link
  });
});
