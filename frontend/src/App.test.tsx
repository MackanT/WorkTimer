import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App, { SignedOutBanner } from "./App";
import { markSignedOut } from "./api/session";
import { notify } from "./shell/notify";
import { theme } from "./theme";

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
function renderAt(path: string, answers: Record<string, () => Response> = {}) {
  const routes: Record<string, () => Response> = {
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
