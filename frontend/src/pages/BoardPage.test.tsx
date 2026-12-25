import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** /api/time's answer, for the Time Tracker the rail test starts on. */
const TIME_VIEW = { span: "Day", start: "2026-12-25", end: "2026-12-25", customers: [] };

/** The app at `path`, as user 3 (no update badge); any other API path 404s. */
function renderAt(path: string) {
  const answers: Record<string, unknown> = {
    "/api/me": {
      user_key: 3,
      is_owner: false,
      timezone: "Europe/Stockholm",
      long_timer_hours: 9,
      version: "6.11.0",
    },
    "/api/time": TIME_VIEW,
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const answer = answers[String(input).split("?")[0]];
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
