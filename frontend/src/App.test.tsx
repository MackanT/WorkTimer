import { FluentProvider } from "@fluentui/react-components";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App, { ACCENT_KEY, SignedOutBanner } from "./App";
import { markSignedOut } from "./api/session";
import { notify } from "./shell/notify";
import { theme, type Accent } from "./theme";

function me(userKey: number, accent: Accent = "amber") {
  return {
    user_key: userKey,
    is_owner: userKey === 1,
    timezone: "Europe/Stockholm",
    long_timer_hours: 9,
    version: "6.5.0",
    accent,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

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
 * The app at `path`. The API answers each path with `answers`' answer (made
 * fresh per call), /api/me as user 1 and /api/time with TIME_VIEW unless
 * given; any other path 404.
 */
function renderAt(path: string, answers: Record<string, () => Response | Promise<Response>> = {}) {
  const routes: Record<string, () => Response | Promise<Response>> = {
    "/api/me": () => json(me(1)),
    "/api/time": () => json(TIME_VIEW),
    ...answers,
  };
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const answer = routes[String(input).split("?")[0]];
    return answer ? answer() : json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  window.history.pushState({}, "", path);
  render(<App />);
  return fetchMock;
}

describe("the Time Tracker home", () => {
  it.each([
    ["/next/", 1, "the owner"],
    ["/next", 1, "the owner"],
    ["/next/time", 3, "another user"],
  ])("at %s shows user %i (%s) the Time Tracker for today", async (path, userKey) => {
    const fetchMock = renderAt(path, { "/api/me": () => json(me(userKey)) });

    expect(
      await screen.findByRole("heading", { level: 1, name: "Time Tracker" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("heading", { level: 2, name: "Acme" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/time?span=Day", expect.anything());
    expect(fetchMock).toHaveBeenCalledWith("/api/me", expect.anything());
  });

  it("shows the API's error", async () => {
    renderAt("/next/time", { "/api/time": () => json({ detail: "Not found" }, 404) });

    expect(await screen.findByText("Not found")).toBeInTheDocument();
  });

  it("says when a page does not exist", () => {
    renderAt("/next/nowhere");

    expect(screen.getByText("This page does not exist.")).toBeInTheDocument();
  });
});

describe("Settings' routes (spec next-ui-build-5 D10)", () => {
  it.each([
    ["/next/settings", "General"],
    ["/next/settings/trackers", "Trackers"],
    ["/next/settings/help/guide", "Help"],
  ])("%s opens Settings on %s", async (path, section) => {
    renderAt(path);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Settings" }),
    ).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: section })).toBeInTheDocument();
  });

  it.each(["/next/settings/nowhere", "/next/settings/log/more", "/next/settings/help/guide/more"])(
    "%s does not exist",
    async (path) => {
      renderAt(path);

      expect(await screen.findByText("This page does not exist.")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Settings" })).not.toBeInTheDocument();
    },
  );
});

describe("the Board's routes (spec next-ui-build-7 D9)", () => {
  it.each([
    ["/next/board", "Board", "Hierarchy"],
    ["/next/board/hierarchy", "Hierarchy", "Board"],
  ])("%s opens the Board page on its %s view", async (path, view, other) => {
    renderAt(path);

    expect(
      await screen.findByRole("heading", { level: 1, name: "Board" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("region", { name: view })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: other })).not.toBeInTheDocument();
    const toggle = screen.getByRole("group", { name: "View" });
    expect(within(toggle).getByRole("button", { name: view })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it.each(["/next/board/nowhere", "/next/board/hierarchy/more"])(
    "%s does not exist",
    async (path) => {
      renderAt(path);

      expect(await screen.findByText("This page does not exist.")).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Board" })).not.toBeInTheDocument();
    },
  );
});

describe("the accent (spec next-ui-build-5 D6)", () => {
  beforeEach(() => {
    window.localStorage.removeItem(ACCENT_KEY);
  });

  /** The brand colour the app's FluentProvider gives its pages: primary buttons and more. */
  function brand(): string {
    const provider = document.querySelector<HTMLElement>("[data-app-root]")?.parentElement;
    if (!provider) throw new Error("no app root");
    return getComputedStyle(provider).getPropertyValue("--colorBrandBackground").trim();
  }

  /** An answer that never comes: /api/me still loading. */
  const loading = () => new Promise<Response>(() => {});

  it.each([
    ["violet", "#a78bfa"],
    [null, "#fbbf24"],
    ["red", "#fbbf24"],
  ])("while /api/me loads, is the one this browser showed last (%s), else amber", (stored, colour) => {
    if (stored) window.localStorage.setItem(ACCENT_KEY, stored);
    renderAt("/next/time", { "/api/me": loading });

    expect(brand()).toBe(colour);
  });

  it("is /api/me's, remembered for the next page load", async () => {
    window.localStorage.setItem(ACCENT_KEY, "violet");
    renderAt("/next/time", { "/api/me": () => json(me(1, "teal")) });

    await waitFor(() => expect(brand()).toBe("#2dd4bf"));
    expect(window.localStorage.getItem(ACCENT_KEY)).toBe("teal");
  });

  it("stays the remembered one when /api/me fails", async () => {
    window.localStorage.setItem(ACCENT_KEY, "sky");
    const fetchMock = renderAt("/next/time", {
      "/api/me": () => json({ detail: "Not found" }, 404),
    });

    expect(await screen.findByRole("heading", { level: 2, name: "Acme" })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/me", expect.anything());
    expect(brand()).toBe("#38bdf8");
    expect(window.localStorage.getItem(ACCENT_KEY)).toBe("sky");
  });

  it("changes the whole app's colour at once when one is picked in Settings", async () => {
    const general = {
      timezone: "Europe/Stockholm",
      timezones: ["Europe/Stockholm"],
      target_hours_per_day: 8,
      target_percent: 100,
      long_timer_hours: 9,
      accent: "amber",
    };
    renderAt("/next/settings/general", {
      "/api/settings/general": () => json(general),
      "/api/settings/accent": () => json({ ...general, accent: "lime" }),
    });
    const swatches = await screen.findByRole("group", { name: "Accent colour" });
    expect(brand()).toBe("#fbbf24");

    await userEvent.click(within(swatches).getByRole("button", { name: "Lime" }));

    await waitFor(() => expect(brand()).toBe("#a3e635"));
    expect(window.localStorage.getItem(ACCENT_KEY)).toBe("lime");
  });
});

describe("an ended session", () => {
  it.each([
    ["a 401", () => json({ detail: "Not signed in" }, 401)],
    [
      "Access's login page",
      () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }),
    ],
  ])("after %s shows one banner with Reload, no cards", async (_, answer) => {
    renderAt("/next/time", { "/api/me": answer, "/api/time": answer });

    expect(await screen.findByText("Signed out — reload")).toBeInTheDocument();
    expect(screen.getAllByText("Signed out — reload")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    await screen.findByRole("heading", { level: 1, name: "Time Tracker" });
    expect(screen.queryByRole("heading", { level: 2 })).not.toBeInTheDocument();
    expect(screen.queryByText("Not signed in")).not.toBeInTheDocument(); // no error either
  });

  it("reloads the page from the banner", async () => {
    const reload = vi.fn();
    markSignedOut();
    render(
      <FluentProvider theme={theme}>
        <SignedOutBanner onReload={reload} />
      </FluentProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("shows no banner while signed in", () => {
    render(
      <FluentProvider theme={theme}>
        <SignedOutBanner />
      </FluentProvider>,
    );

    expect(screen.queryByText("Signed out — reload")).not.toBeInTheDocument();
  });
});

describe("a popup", () => {
  /** The app's root: the window-high box with the page's background. */
  function appRoot(): HTMLElement {
    const root = document.querySelector<HTMLElement>("[data-app-root]");
    if (!root) throw new Error("no app root");
    return root;
  }

  it("leaves the page visible: its mount node does not get the app's root style", async () => {
    renderAt("/next/time");
    await screen.findByRole("heading", { level: 2, name: "Acme" });

    notify("Timer Acme / Build has run for more than 9 h", "warning", { sticky: true });
    await screen.findByText("Timer Acme / Build has run for more than 9 h");

    // Fluent copies FluentProvider's className onto every popup's mount node,
    // which covers the page: the root style must sit on the div inside it.
    const mounts = [...document.querySelectorAll<HTMLElement>("[data-portal-node]")];
    expect(mounts.length).toBeGreaterThan(0);
    const rootClasses = [...appRoot().classList];
    expect(rootClasses.length).toBeGreaterThan(0);
    const provider = appRoot().parentElement!;
    expect(provider).toHaveClass("fui-FluentProvider");
    for (const element of [provider, ...mounts]) {
      expect(rootClasses.filter((name) => element.classList.contains(name))).toEqual([]);
    }
  });
});
