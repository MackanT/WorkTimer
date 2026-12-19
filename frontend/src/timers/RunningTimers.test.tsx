import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { NETWORK_ERROR } from "../api/client";
import { PHONE_QUERY, RAIL_COLLAPSED_KEY } from "../shell/nav";
import { TIMERS_REFRESH_MS, type RunningTimer } from "./useTimers";

/** Sunday 1 March 2026, 12:30 in Stockholm. */
const NOW = new Date("2026-03-01T11:30:00Z");
const NOW_S = NOW.getTime() / 1000;

const ME = {
  user_key: 3,
  is_owner: false,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.5.0",
};

const PROJECTS = [
  { id: 11, name: "Build" },
  { id: 12, name: "Support" },
];

const LONG_WARNING =
  "Timer Acme / Support has run for more than 9 h (since 02:00) — stop it if you're done.";

/** A running timer on Acme's Build, 1:02:05 old at NOW. */
function timer(overrides: Partial<RunningTimer> = {}): RunningTimer {
  return {
    id: 7,
    customer_id: 1,
    customer_name: "Acme",
    project_id: 11,
    project_name: "Build",
    start_epoch: NOW_S - 3_725,
    start_local: "2026-03-01 11:27:55",
    long: false,
    since_yesterday: false,
    warnings: [],
    ...overrides,
  };
}

/** Acme's Support, running for 10.5 hours: past the limit. */
function longTimer(): RunningTimer {
  return timer({
    id: 8,
    project_id: 12,
    project_name: "Support",
    start_epoch: NOW_S - 37_800,
    start_local: "2026-03-01 02:00:00",
    long: true,
    warnings: [{ id: "long:8", message: LONG_WARNING }],
  });
}

interface Server {
  timers: RunningTimer[];
  /** /api/timers fails with this status. */
  timersStatus?: number;
  /** The bodies of POST /api/timers/start, in order. */
  starts: { project_id: number; request_id?: string | null }[];
  /** How the next starts end, in order (then as usual): no answer, or this refusal's status. */
  startOutcomes?: ("lost" | number)[];
  /** The signed-in user's key (/api/me), 3 unless set. */
  userKey?: number;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The API over `server`: /api/time marks the projects with a running timer. */
function mockServer(server: Server) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (url.pathname === "/api/me") return json({ ...ME, user_key: server.userKey ?? ME.user_key });
    if (url.pathname === "/api/time") {
      const running = new Set(server.timers.map((t) => t.project_id));
      return json({
        span: "Day",
        start: "2026-03-01",
        end: "2026-03-01",
        customers: [
          {
            id: 1,
            name: "Acme",
            currency: "SEK",
            projects: PROJECTS.map((p) => ({
              ...p,
              hours: 1,
              bonus: 100,
              running: running.has(p.id),
            })),
          },
        ],
      });
    }
    if (url.pathname === "/api/timers" && method === "GET") {
      return server.timersStatus
        ? json({ detail: "The timers are down" }, server.timersStatus)
        : json({ timers: server.timers });
    }
    if (url.pathname === "/api/timers/start" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      server.starts.push(body);
      const project = PROJECTS.find((p) => p.id === body.project_id)!;
      const outcome = server.startOutcomes?.shift();
      if (outcome === "lost") throw new TypeError("Failed to fetch");
      if (outcome !== undefined) return json({ detail: "Refused" }, outcome);
      if (server.timers.some((t) => t.project_id === project.id)) {
        return json({ detail: `A timer is already running on ${project.name}` }, 409);
      }
      const started = timer({
        id: 100 + server.starts.length,
        project_id: project.id,
        project_name: project.name,
        start_epoch: Math.floor(Date.now() / 1000),
      });
      server.timers.push(started);
      return json(started, 201);
    }
    if (url.pathname === "/api/timers/discard" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      server.timers = server.timers.filter((t) => t.project_id !== body.project_id);
      return json({ id: 1, project_id: body.project_id });
    }
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The requests made, as "GET /api/timers", in order. */
function requests(fetchMock: ReturnType<typeof mockServer>): string[] {
  return fetchMock.mock.calls.map(
    ([input, init]) => `${init?.method ?? "GET"} ${String(input).split("?")[0]}`,
  );
}

/** A phone-wide window: only the phone query matches. */
function stubPhone() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

async function renderApp() {
  window.history.pushState({}, "", "/next/time");
  const view = render(<App />);
  await screen.findByRole("heading", { level: 2, name: "Acme" });
  return view;
}

function rail() {
  return screen.getByRole("navigation", { name: "Main" });
}

function row(name: string) {
  return screen.getByText(name, { selector: "span" }).closest("li")!;
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("starting a timer", () => {
  it("starts when its box is ticked: the box ticked, its time ticking, the lists reloaded", async () => {
    const server: Server = { timers: [], starts: [] };
    const fetchMock = mockServer(server);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));
    const before = requests(fetchMock).length;

    await user.click(screen.getByRole("checkbox", { name: "Start timer: Build" }));

    const box = await screen.findByRole("checkbox", { name: "Timer running: Build" });
    expect(box).toBeChecked();
    expect(server.starts).toEqual([{ project_id: 11, request_id: expect.any(String) }]);
    const after = requests(fetchMock).slice(before);
    expect(after[0]).toBe("POST /api/timers/start");
    expect(after).toContain("GET /api/timers");
    expect(after).toContain("GET /api/time");
    expect(within(row("Build")).getByRole("timer")).toHaveTextContent(/^0:00:0\d$/);
    expect(within(rail()).getByRole("list", { name: "Running timers" })).toHaveTextContent(
      "Acme / Build",
    );
  });

  it("sends a new request id for each click", async () => {
    const server: Server = { timers: [], starts: [] };
    mockServer(server);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();

    await user.click(screen.getByRole("checkbox", { name: "Start timer: Build" }));
    await screen.findByRole("checkbox", { name: "Timer running: Build" });
    await user.click(screen.getByRole("checkbox", { name: "Start timer: Support" }));
    await screen.findByRole("checkbox", { name: "Timer running: Support" });

    const ids = server.starts.map((start) => start.request_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("sends the same request id again after a network error, a new one after an answer", async () => {
    const server: Server = { timers: [], starts: [], startOutcomes: ["lost", 409] };
    mockServer(server);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();
    const start = () => user.click(screen.getByRole("checkbox", { name: "Start timer: Build" }));

    await start(); // lost on the way
    expect(await screen.findByText(NETWORK_ERROR)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Start timer: Build" })).not.toBeChecked(),
    );
    await start(); // refused: 409
    expect(await screen.findByText("Refused")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole("checkbox", { name: "Start timer: Build" })).not.toBeChecked(),
    );
    await start(); // started: 201
    const running = await screen.findByRole("checkbox", { name: "Timer running: Build" });
    // Deleted through the dialog, then started once more.
    await user.click(running);
    const dialog = await screen.findByRole("dialog", { name: "Build – Acme" });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await start();
    await screen.findByRole("checkbox", { name: "Timer running: Build" });

    const [lost, retry, afterRefusal, afterStart] = server.starts.map((s) => s.request_id);
    expect(server.starts).toHaveLength(4);
    expect(retry).toBe(lost);
    expect(afterRefusal).not.toBe(retry);
    expect(afterStart).not.toBe(afterRefusal);
  });

  it("does not start a running timer again", async () => {
    const server: Server = { timers: [timer()], starts: [] };
    mockServer(server);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();

    const box = await screen.findByRole("checkbox", { name: "Timer running: Build" });
    await user.click(box);

    expect(server.starts).toEqual([]);
    expect(box).toBeChecked();
  });

  it("says why a start was refused, and shows the timer another tab started", async () => {
    const server: Server = { timers: [], starts: [] };
    mockServer(server);
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();
    server.timers.push(timer()); // started elsewhere since the page loaded

    await user.click(screen.getByRole("checkbox", { name: "Start timer: Build" }));

    expect(await screen.findByText("A timer is already running on Build")).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
    expect(within(row("Build")).getByRole("timer")).toHaveTextContent(/^1:02:0\d$/);
  });
});

describe("the running timers in the open rail", () => {
  it("are rows of Customer / Project with the ticking time and Stop", async () => {
    mockServer({ timers: [timer()], starts: [] });
    await renderApp();

    const list = await within(rail()).findByRole("list", { name: "Running timers" });
    const [first] = within(list).getAllByRole("listitem");
    expect(first).toHaveTextContent("Acme / Build");
    expect(within(first).getByRole("timer")).toHaveTextContent(/^1:02:0\d$/);
    expect(within(first).getByRole("button", { name: "Stop Acme / Build" })).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(60_000));

    expect(within(first).getByRole("timer")).toHaveTextContent(/^1:03:0\d$/);
  });

  it("tick together with the project's row: the same second in both", async () => {
    mockServer({ timers: [timer()], starts: [] });
    await renderApp();
    const list = await within(rail()).findByRole("list", { name: "Running timers" });
    const inRail = within(list).getByRole("timer");
    const inRow = await within(row("Build")).findByRole("timer");

    for (const step of [0, 400, 700, 1_300]) {
      await act(() => vi.advanceTimersByTimeAsync(step));
      expect(inRow).toHaveTextContent(inRail.textContent!);
    }
  });

  it("show a long timer red with a warning icon and in words, and warn once", async () => {
    const server: Server = { timers: [timer(), longTimer()], starts: [] };
    const fetchMock = mockServer(server);
    await renderApp();

    const list = await within(rail()).findByRole("list", { name: "Running timers" });
    const [build, support] = within(list).getAllByRole("listitem");
    const long = within(support).getByRole("timer");
    expect(long).toHaveAccessibleName(/^10:30:0\d, running too long$/);
    expect(long.querySelector('[data-icon="warn"]')).not.toBeNull();
    expect(long.className).not.toBe(within(build).getByRole("timer").className);
    expect(await screen.findByText(LONG_WARNING)).toBeInTheDocument();

    // The next minute's answer has the same warning: it is not shown again.
    const asked = requests(fetchMock).filter((r) => r === "GET /api/timers").length;
    await act(() => vi.advanceTimersByTimeAsync(TIMERS_REFRESH_MS));
    await waitFor(() =>
      expect(requests(fetchMock).filter((r) => r === "GET /api/timers").length).toBeGreaterThan(
        asked,
      ),
    );
    expect(screen.getAllByText(LONG_WARNING)).toHaveLength(1);
  });

  it("are not warned about again after a reload", async () => {
    mockServer({ timers: [longTimer()], starts: [] });
    const first = await renderApp();
    expect(await screen.findByText(LONG_WARNING)).toBeInTheDocument();
    first.unmount();

    await renderApp();
    await within(rail()).findByRole("list", { name: "Running timers" });

    expect(screen.queryByText(LONG_WARNING)).not.toBeInTheDocument();
  });

  it("warns each user of this browser once: another user is warned too", async () => {
    const server: Server = { timers: [longTimer()], starts: [] };
    mockServer(server);
    const first = await renderApp();
    expect(await screen.findByText(LONG_WARNING)).toBeInTheDocument();
    first.unmount();

    server.userKey = 4; // another person signs in on this browser
    const second = await renderApp();
    expect(await screen.findByText(LONG_WARNING)).toBeInTheDocument();
    second.unmount();

    server.userKey = 3;
    await renderApp();
    await within(rail()).findByRole("list", { name: "Running timers" });
    await act(() => vi.advanceTimersByTimeAsync(500));
    expect(screen.queryByText(LONG_WARNING)).not.toBeInTheDocument();
    expect(window.localStorage.getItem("worktimer.timers.warned.3")).toBe('["long:8"]');
    expect(window.localStorage.getItem("worktimer.timers.warned.4")).toBe('["long:8"]');
  });

  it.each([
    ["no timer runs", { timers: [], starts: [] }],
    ["/api/timers fails", { timers: [timer()], timersStatus: 500, starts: [] }],
    ["/api/timers is refused", { timers: [timer()], timersStatus: 404, starts: [] }],
  ])("show nothing when %s", async (_, server: Server) => {
    const fetchMock = mockServer(server);
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));

    expect(within(rail()).queryByRole("list", { name: "Running timers" })).not.toBeInTheDocument();
    expect(screen.queryByRole("timer")).not.toBeInTheDocument();
    expect(screen.queryByText("The timers are down")).not.toBeInTheDocument();
  });
});

describe("the collapsed rail", () => {
  beforeEach(() => window.localStorage.setItem(RAIL_COLLAPSED_KEY, "1"));

  it("shows a timer icon with the count that opens the list", async () => {
    mockServer({ timers: [timer()], starts: [] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();

    const button = await within(rail()).findByRole("button", { name: "1 running timer" });
    const count = within(button.parentElement!).getByText("1");
    expect(count).toHaveAttribute("data-long", "false");
    expect(button.querySelector('[data-icon="timer"]')).not.toBeNull();

    await user.click(button);

    const list = await screen.findByRole("list", { name: "Running timers" });
    expect(list).toHaveTextContent("Acme / Build");
  });

  it("turns the count red, with a warning icon, when a timer runs too long", async () => {
    mockServer({
      timers: [timer(), timer({ id: 9, project_id: 12, project_name: "Support" })],
      starts: [],
    });
    const calm = await renderApp();
    const calmButton = await within(rail()).findByRole("button", { name: "2 running timers" });
    const calmCount = within(calmButton.parentElement!).getByText("2");
    const calmClass = calmCount.className;
    calm.unmount();

    mockServer({ timers: [timer(), longTimer()], starts: [] });
    await renderApp();

    const button = await within(rail()).findByRole("button", {
      name: "2 running timers, 1 running too long",
    });
    const count = within(button.parentElement!).getByText("2");
    expect(count).toHaveAttribute("data-long", "true");
    expect(count.className).not.toBe(calmClass); // red, not amber
    expect(button.querySelector('[data-icon="warn"]')).not.toBeNull();
  });
});

describe("on a phone", () => {
  it("the top bar has the timer icon with the count that opens the list", async () => {
    stubPhone();
    mockServer({ timers: [timer()], starts: [] });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    await renderApp();

    expect(screen.queryByRole("navigation", { name: "Main" })).not.toBeInTheDocument();
    const bar = screen.getByRole("banner");
    await user.click(await within(bar).findByRole("button", { name: "1 running timer" }));

    const list = await screen.findByRole("list", { name: "Running timers" });
    expect(list).toHaveTextContent("Acme / Build");
    expect(within(list).getByRole("timer")).toHaveTextContent(/^1:02:\d\d$/);
  });
});
