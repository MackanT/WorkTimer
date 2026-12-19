import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { anyOverlay, findOverlay } from "../test/overlays";
import { RAIL_COLLAPSED_KEY } from "./nav";

function me(userKey: number) {
  return {
    user_key: userKey,
    is_owner: userKey === 1,
    timezone: "Europe/Stockholm",
    long_timer_hours: 9,
    version: "6.5.0",
  };
}

const WHATS_NEW = [
  "### 6.6.0 (2027-01-10)",
  "- **Features**",
  "  - ad the stop dialog's `Store to tracker`",
  "  - up *faster* cards, see [the guide](https://example.com/guide)",
  "",
  "### 6.5.1 (2027-01-02)",
  "- fx a fix",
].join("\n");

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

function asked(fetchMock: ReturnType<typeof mockApi>): string[] {
  return fetchMock.mock.calls.map(([input]) => String(input));
}

function renderApp() {
  window.history.pushState({}, "", "/next/time");
  return render(<App />);
}

function rail() {
  return screen.getByRole("navigation", { name: "Main" });
}

const AVAILABLE = { available: true, latest: "6.6.0", current: "6.5.0", whats_new: WHATS_NEW };

beforeEach(() => {
  window.localStorage.clear();
});

describe("the update badge", () => {
  it("shows the owner the version available, and what's new in a dialog", async () => {
    mockApi({ "/api/me": me(1), "/api/update": AVAILABLE });
    const user = userEvent.setup();
    renderApp();

    const badge = await within(rail()).findByRole("button", { name: "v6.6.0 available" });
    await user.click(badge);

    // findOverlay, not findByRole: see src/test/overlays.ts.
    const dialog = await findOverlay("What's new in v6.6.0");
    expect(
      within(dialog)
        .getAllByRole("heading", { level: 3, hidden: true })
        .map((heading) => heading.textContent),
    ).toEqual(["6.6.0 (2027-01-10)", "6.5.1 (2027-01-02)"]);
    expect(within(dialog).getByText("Features").tagName).toBe("STRONG");
    expect(within(dialog).getByText("Store to tracker").tagName).toBe("CODE");
    expect(within(dialog).getByText("faster").tagName).toBe("EM");
    expect(within(dialog).getByRole("link", { name: "the guide", hidden: true })).toHaveAttribute(
      "href",
      "https://example.com/guide",
    );
    // The sub-items sit in a list inside their item.
    const [features] = within(dialog).getAllByRole("listitem", { hidden: true });
    expect(within(features).getAllByRole("listitem", { hidden: true })).toHaveLength(2);
    expect(dialog).not.toHaveTextContent("**");

    await user.click(within(dialog).getByRole("button", { name: "Close", hidden: true }));
    await waitFor(() => expect(anyOverlay()).not.toBeInTheDocument());
  });

  it("sits in the collapsed rail as an icon named by its tooltip", async () => {
    window.localStorage.setItem(RAIL_COLLAPSED_KEY, "1");
    mockApi({ "/api/me": me(1), "/api/update": AVAILABLE });
    const user = userEvent.setup();
    renderApp();

    const badge = await within(rail()).findByRole("button", { name: "v6.6.0 available" });
    expect(badge).not.toHaveTextContent("available");
    await user.click(badge);

    expect(await findOverlay("What's new in v6.6.0")).toBeInTheDocument();
  });

  it("is not shown while the API says nothing newer is available", async () => {
    const fetchMock = mockApi({ "/api/me": me(1), "/api/update": { available: false } });
    renderApp();

    await waitFor(() => expect(asked(fetchMock)).toContain("/api/update"));
    await screen.findByRole("heading", { level: 1, name: "Time Tracker" });

    expect(screen.queryByRole("button", { name: /available/ })).not.toBeInTheDocument();
  });

  it("is never asked for by another user", async () => {
    const fetchMock = mockApi({ "/api/me": me(3), "/api/update": AVAILABLE });
    renderApp();

    // The page's own answer comes after /api/me's: the badge has decided by then.
    await screen.findByRole("heading", { level: 2, name: "Acme" });

    expect(asked(fetchMock)).not.toContain("/api/update");
    expect(screen.queryByRole("button", { name: /available/ })).not.toBeInTheDocument();
  });

  it("is not shown when the check fails", async () => {
    const fetchMock = mockApi({ "/api/me": me(1) }); // /api/update answers 404
    renderApp();

    await waitFor(() => expect(asked(fetchMock)).toContain("/api/update"));
    await screen.findByRole("heading", { level: 1, name: "Time Tracker" });

    expect(screen.queryByRole("button", { name: /available/ })).not.toBeInTheDocument();
  });

  it("says so when main's changelog could not be read", async () => {
    mockApi({ "/api/me": me(1), "/api/update": { ...AVAILABLE, whats_new: "" } });
    const user = userEvent.setup();
    renderApp();

    await user.click(await screen.findByRole("button", { name: "v6.6.0 available" }));

    const dialog = await findOverlay("What's new in v6.6.0");
    expect(within(dialog).getByText("Could not load the changelog.")).toBeInTheDocument();
  });
});
