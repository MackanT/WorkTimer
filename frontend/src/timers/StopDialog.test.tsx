import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";
import { NETWORK_ERROR } from "../api/client";
import { RAIL_COLLAPSED_KEY } from "../shell/nav";
import { TIMER_NOT_LOADED } from "../time/ProjectRow";
import { BEFORE_START_TEXT, COMMENT_PLACEHOLDER, DELETED_TEXT, SAVED_TEXT } from "./StopDialog";
import type { RunningTimer } from "./useTimers";

/** Sunday 1 March 2026, 12:30 in Stockholm (00:30 on Monday 2 March in Auckland). */
const NOW = new Date("2026-03-01T11:30:00Z");
const NOW_S = NOW.getTime() / 1000;

const PROJECTS = [
  { id: 11, name: "Build" },
  { id: 12, name: "Support" },
];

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

type Body = Record<string, unknown>;

interface Server {
  timers: RunningTimer[];
  /** The user's zone (/api/me). */
  timezone?: string;
  /** POST /api/timers/stop answers this refusal instead of stopping. */
  refuse?: { status: number; detail: string };
  /** This many stops, then discards, are lost on the way back: no answer (a network error). */
  lostStops?: number;
  lostDiscards?: number;
  /** /api/me answers once this settles. */
  meReady?: Promise<void>;
  /** GET /api/timers leaves the running timers out (false), or fails with this status. */
  listed?: boolean;
  timersStatus?: number;
  stops: Body[];
  discards: Body[];
}

function server(overrides: Partial<Server> = {}): Server {
  return { timers: [timer()], stops: [], discards: [], ...overrides };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The API over `state`: a stop or a discard ends the project's timer. */
function mockServer(state: Server) {
  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
    const end = (projectId: unknown) => {
      state.timers = state.timers.filter((t) => t.project_id !== projectId);
    };
    if (url.pathname === "/api/me") {
      await state.meReady;
      return json({
        user_key: 3,
        is_owner: false,
        timezone: state.timezone ?? "Europe/Stockholm",
        long_timer_hours: 9,
        version: "6.5.0",
      });
    }
    if (url.pathname === "/api/time") {
      const running = new Set(state.timers.map((t) => t.project_id));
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
      if (state.timersStatus) return json({ detail: "The timers are down" }, state.timersStatus);
      return json({ timers: state.listed === false ? [] : state.timers });
    }
    if (url.pathname === "/api/timers/projects" && method === "GET") {
      return json({ projects: PROJECTS });
    }
    if (url.pathname === "/api/tracker/options" && method === "GET") {
      // Acme has no tracker: the dialog shows no tracker section.
      return json({
        available: false,
        syncing: false,
        projects: [],
        project: null,
        items: [],
        selected_id: null,
        default_id: null,
      });
    }
    if (url.pathname === "/api/timers/stop" && method === "POST") {
      state.stops.push(body);
      if (state.refuse) return json({ detail: state.refuse.detail }, state.refuse.status);
      end(body.project_id);
      if (state.lostStops) {
        state.lostStops -= 1;
        throw new TypeError("Failed to fetch"); // stopped, but the answer never came
      }
      return json({
        id: 7,
        project_id: body.new_project_id ?? body.project_id,
        start_local: "2026-03-01 11:27:55",
        end_local: "2026-03-01 12:30:00",
        hours: 1.0347,
      });
    }
    if (url.pathname === "/api/timers/discard" && method === "POST") {
      state.discards.push(body);
      if (state.lostDiscards) {
        state.lostDiscards -= 1;
        throw new TypeError("Failed to fetch"); // never reached the server
      }
      end(body.project_id);
      return json({ id: 7, project_id: body.project_id });
    }
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** The requests made, as "GET /api/timers", in order. */
function requests(fetchMock: ReturnType<typeof mockServer>): string[] {
  return fetchMock.mock.calls.map(([input, init]) => `${init?.method ?? "GET"} ${String(input)}`);
}

function setup() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

async function renderApp() {
  window.history.pushState({}, "", "/next/time");
  render(<App />);
  await screen.findByRole("heading", { level: 2, name: "Acme" });
}

/** Unticks Build's box: its timer runs. */
async function untickBuild(user: ReturnType<typeof setup>) {
  await user.click(await screen.findByRole("checkbox", { name: "Timer running: Build" }));
  return screen.findByRole("dialog", { name: "Build – Acme" });
}

async function closed() {
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
}

beforeEach(() => {
  window.localStorage.clear();
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the stop dialog", () => {
  it("opens when a running project is unticked: its title, start and running time", async () => {
    mockServer(server());
    const user = setup();
    await renderApp();

    const dialog = await untickBuild(user);

    expect(dialog).toHaveTextContent(/Started 11:27 · running 1:02:0\d/);
    expect(within(dialog).getByRole("textbox", { name: "Comment" })).toHaveAttribute(
      "placeholder",
      COMMENT_PLACEHOLDER,
    );
    expect(dialog).toHaveTextContent("Stop: now");
    // Neither the project select nor the stop time until their buttons are pressed.
    expect(within(dialog).queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    expect(within(dialog).queryByLabelText("Stop time")).not.toBeInTheDocument();
    const buttons = within(dialog)
      .getAllByRole("button")
      .map((b) => b.textContent)
      .filter(Boolean);
    expect(buttons).toEqual(["Delete", "Cancel", "Save"]);
    expect(screen.getByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
  });

  it("gives the start's day when the timer started before today", async () => {
    mockServer(
      server({
        timers: [
          timer({ start_epoch: NOW_S - 50_400, start_local: "2026-02-28 22:30:00" }),
        ],
      }),
    );
    const user = setup();
    await renderApp();

    const dialog = await untickBuild(user);

    expect(dialog).toHaveTextContent(/Started 2026-02-28 22:30 · running 14:00:0\d/);
  });

  it("Cancel closes it and the timer runs on, its box ticked", async () => {
    const state = server();
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Comment" }), "Half done");

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await closed();
    expect(requests(fetchMock).filter((r) => r.startsWith("POST"))).toEqual([]);
    expect(state.stops).toEqual([]);
    expect(screen.getByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
    const rail = screen.getByRole("navigation", { name: "Main" });
    expect(within(rail).getByRole("list", { name: "Running timers" })).toHaveTextContent(
      "Acme / Build",
    );
  });

  it("Escape and the close button cancel too", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();

    await untickBuild(user);
    await user.keyboard("{Escape}");
    await closed();
    const dialog = await untickBuild(user);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await closed();

    expect(state.stops).toEqual([]);
    expect(screen.getByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
  });

  it("Save stops the timer now with the comment: Entry saved, the box unticked", async () => {
    const state = server();
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.type(within(dialog).getByRole("textbox", { name: "Comment" }), "Fixed the build");
    const before = requests(fetchMock).length;

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await closed();
    expect(state.stops).toEqual([
      {
        project_id: 11,
        comment: "Fixed the build",
        new_project_id: null,
        end_time: null,
        work_item_id: null,
        store_to_tracker: false,
        request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
    expect(await screen.findByText(SAVED_TEXT)).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Start timer: Build" })).not.toBeChecked();
    await waitFor(() =>
      expect(requests(fetchMock).slice(before)).toEqual(
        expect.arrayContaining([
          "POST /api/timers/stop",
          "GET /api/timers",
          "GET /api/time?span=Day",
        ]),
      ),
    );
  });

  it("sends no comment when it is left empty, and a new request id for each Save", async () => {
    const state = server({ refuse: { status: 409, detail: "No timer is running on Build" } });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);

    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await within(dialog).findByText("No timer is running on Build");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(state.stops).toHaveLength(2));

    expect(state.stops[0].comment).toBeNull();
    expect(state.stops[0].request_id).not.toBe(state.stops[1].request_id);
  });

  it("the move button shows the customer's projects; Save sends the one chosen", async () => {
    const state = server();
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);

    const move = within(dialog).getByRole("button", { name: "Log under a different project" });
    await user.click(move);

    expect(move).toHaveAttribute("aria-pressed", "true");
    const select = within(dialog).getByRole("combobox", { name: "Project" });
    await waitFor(() =>
      expect(within(select).getAllByRole("option").map((o) => o.textContent)).toEqual([
        "Build",
        "Support",
      ]),
    );
    expect(requests(fetchMock)).toContain("GET /api/timers/projects?project_id=11");
    expect(select).toHaveValue("11");

    await user.selectOptions(select, "Support");

    expect(screen.getByRole("dialog", { name: "Support – Acme" })).toBe(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops).toEqual([
      expect.objectContaining({ project_id: 11, new_project_id: 12, end_time: null }),
    ]);
  });

  it("hiding the project select again moves nothing", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    const move = within(dialog).getByRole("button", { name: "Log under a different project" });
    await user.click(move);
    const select = within(dialog).getByRole("combobox", { name: "Project" });
    await within(select).findByRole("option", { name: "Support" });
    await user.selectOptions(select, "Support");

    await user.click(move);

    expect(within(dialog).queryByRole("combobox", { name: "Project" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Build – Acme" })).toBe(dialog);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops[0].new_project_id).toBeNull();
  });

  it("the clock button shows the stop date and time, now on the user's clock; Save sends it", async () => {
    // 00:30 on Monday 2 March in Auckland, whatever this browser's own zone.
    const state = server({
      timezone: "Pacific/Auckland",
      timers: [timer({ start_local: "2026-03-02 00:10:00", start_epoch: NOW_S - 1_200 })],
    });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await waitFor(() => expect(dialog).toHaveTextContent("Started 00:10"));

    const clock = within(dialog).getByRole("button", { name: "Set a custom stop time" });
    await user.click(clock);

    expect(clock).toHaveAttribute("aria-pressed", "true");
    expect(within(dialog).getByLabelText("Stop date")).toHaveValue("2026-03-02");
    const input = within(dialog).getByLabelText("Stop time");
    expect(input).toHaveValue("00:30");
    expect(dialog).toHaveTextContent("Stop: 00:30");
    fireEvent.change(input, { target: { value: "00:15" } });
    expect(dialog).toHaveTextContent("Stop: 00:15");

    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops).toEqual([
      expect.objectContaining({ end_time: "2026-03-02T00:15", new_project_id: null }),
    ]);
  });

  it("stops now again when the stop time is hidden", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    const clock = within(dialog).getByRole("button", { name: "Set a custom stop time" });
    await user.click(clock);
    fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: "11:45" } });

    await user.click(clock);

    expect(dialog).toHaveTextContent("Stop: now");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops[0].end_time).toBeNull();
  });

  it("keeps itself open with the message when Save is refused, the box still ticked", async () => {
    const state = server({
      refuse: { status: 422, detail: "Stop time can't be before the timer's start" },
    });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    // A stop time the dialog takes; the server refuses it all the same.
    await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));
    fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: "12:00" } });

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    expect(
      await within(dialog).findByText("Stop time can't be before the timer's start"),
    ).toBeInTheDocument();
    expect(state.stops[0].end_time).toBe("2026-03-01T12:00");
    expect(screen.getByRole("dialog", { name: "Build – Acme" })).toBe(dialog);
    expect(screen.queryByText(SAVED_TEXT)).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
  });

  it("stops on an earlier day: the date is part of the stop time", async () => {
    // Started yesterday evening, forgotten overnight.
    const state = server({
      timers: [timer({ start_epoch: NOW_S - 50_400, start_local: "2026-02-28 22:30:00" })],
    });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));
    const date = within(dialog).getByLabelText("Stop date");
    expect(date).toHaveAttribute("type", "date");
    expect(date).toHaveAttribute("min", "2026-02-28");
    expect(date).not.toHaveAttribute("max");

    fireEvent.change(date, { target: { value: "2026-02-28" } });
    fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: "23:45" } });

    expect(dialog).toHaveTextContent("Stop: 2026-02-28 23:45");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops).toEqual([expect.objectContaining({ end_time: "2026-02-28T23:45" })]);
  });

  it("says so when the stop time is before the timer's start, and sends nothing", async () => {
    const state = server(); // started 2026-03-01 11:27:55
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));
    const date = within(dialog).getByLabelText("Stop date");
    const time = within(dialog).getByLabelText("Stop time");
    const save = within(dialog).getByRole("button", { name: "Save" });

    fireEvent.change(date, { target: { value: "2026-02-28" } });

    const message = within(dialog).getByRole("alert");
    expect(message).toHaveTextContent(`${BEFORE_START_TEXT} (2026-03-01 11:27)`);
    expect(time).toHaveAttribute("aria-invalid", "true");
    expect(time).toHaveAccessibleDescription(message.textContent!);
    expect(save).toBeDisabled();

    fireEvent.change(date, { target: { value: "2026-03-01" } });
    fireEvent.change(time, { target: { value: "11:27" } }); // 11:27:00, before 11:27:55
    expect(within(dialog).getByRole("alert")).toHaveTextContent(BEFORE_START_TEXT);
    expect(save).toBeDisabled();

    fireEvent.change(time, { target: { value: "11:28" } });
    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(time).not.toHaveAttribute("aria-invalid");
    expect(save).toBeEnabled();
    await user.click(save);
    await closed();
    expect(state.stops).toEqual([expect.objectContaining({ end_time: "2026-03-01T11:28" })]);
  });

  // Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in
  // summer time (00:00–00:59 UTC), then in winter time (01:00–01:59 UTC).
  it.each([
    { pass: "first", startUtc: "2026-10-25T00:45:00Z", stop: "02:30" },
    { pass: "second", startUtc: "2026-10-25T01:45:00Z", stop: "02:50" },
  ])(
    "takes a $stop stop after a 02:45 $pass-pass start in the repeated autumn hour",
    async ({ startUtc, stop }) => {
      vi.setSystemTime(new Date("2026-10-25T02:30:00Z")); // 03:30, winter time
      const state = server({
        timers: [
          timer({
            start_epoch: Date.parse(startUtc) / 1000,
            start_local: "2026-10-25 02:45:00",
          }),
        ],
      });
      mockServer(state);
      const user = setup();
      await renderApp();
      const dialog = await untickBuild(user);
      await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));
      expect(within(dialog).getByLabelText("Stop date")).toHaveValue("2026-10-25");

      fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: stop } });

      expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
      const save = within(dialog).getByRole("button", { name: "Save" });
      expect(save).toBeEnabled();
      await user.click(save);
      await closed();
      expect(state.stops).toEqual([expect.objectContaining({ end_time: `2026-10-25T${stop}` })]);
    },
  );

  it("refuses a stop before the start in either pass of the repeated autumn hour", async () => {
    vi.setSystemTime(new Date("2026-10-25T02:30:00Z")); // 03:30, winter time
    const state = server({
      timers: [
        timer({
          start_epoch: Date.parse("2026-10-25T02:10:00Z") / 1000, // 03:10, winter time
          start_local: "2026-10-25 03:10:00",
        }),
      ],
    });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));

    fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: "02:30" } });

    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      `${BEFORE_START_TEXT} (2026-10-25 03:10)`,
    );
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    expect(state.stops).toEqual([]);
  });

  it("takes a stop time later than now", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    await user.click(within(dialog).getByRole("button", { name: "Set a custom stop time" }));

    fireEvent.change(within(dialog).getByLabelText("Stop date"), {
      target: { value: "2026-03-02" },
    });
    fireEvent.change(within(dialog).getByLabelText("Stop time"), { target: { value: "09:00" } });

    expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent("Stop: 2026-03-02 09:00");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops).toEqual([expect.objectContaining({ end_time: "2026-03-02T09:00" })]);
  });

  it("offers the stop time only once the user's zone is known", async () => {
    let answerMe = () => {};
    const state = server({ meReady: new Promise<void>((resolve) => (answerMe = resolve)) });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);
    const clock = within(dialog).getByRole("button", { name: "Set a custom stop time" });

    expect(clock).toBeDisabled();
    // Not today on this browser's clock either: the start shows its day until the zone is known.
    expect(dialog).toHaveTextContent("Started 2026-03-01 11:27");

    answerMe();

    await waitFor(() => expect(clock).toBeEnabled());
    expect(dialog).toHaveTextContent("Started 11:27 ·");
    await user.click(clock);
    expect(within(dialog).getByLabelText("Stop time")).toHaveValue("12:30");
  });

  it("Save sends the same request id again after a network error; Delete keeps its own", async () => {
    const state = server({ lostStops: 1, lostDiscards: 2, refuse: undefined });
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);

    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    expect(await within(dialog).findByText(NETWORK_ERROR)).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(state.discards).toHaveLength(2));
    expect(await within(dialog).findByText(NETWORK_ERROR)).toBeInTheDocument(); // lost again
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(state.stops).toHaveLength(1));
    expect(await within(dialog).findByText(NETWORK_ERROR)).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await closed();
    expect(await screen.findByText(SAVED_TEXT)).toBeInTheDocument();
    const [discard, discardAgain] = state.discards.map((body) => body.request_id);
    const [stop, stopAgain] = state.stops.map((body) => body.request_id);
    expect(discardAgain).toBe(discard);
    expect(stopAgain).toBe(stop);
    expect(stop).not.toBe(discard);
  });

  it("Delete discards the timer: Entry deleted, the box unticked", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const dialog = await untickBuild(user);

    await user.click(within(dialog).getByRole("button", { name: "Delete" }));

    await closed();
    expect(state.discards).toEqual([
      { project_id: 11, request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
    ]);
    expect(state.stops).toEqual([]);
    expect(await screen.findByText(DELETED_TEXT)).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Start timer: Build" })).not.toBeChecked();
  });
});

describe("unticking a running project the running timers do not list", () => {
  it("loads the running timers again and opens the dialog from them", async () => {
    // /api/time says Build runs; /api/timers has not caught up with it yet.
    const state = server({ listed: false });
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));
    const box = screen.getByRole("checkbox", { name: "Timer running: Build" });
    state.listed = true;
    const asked = requests(fetchMock).filter((r) => r === "GET /api/timers").length;

    await user.click(box);

    const dialog = await screen.findByRole("dialog", { name: "Build – Acme" });
    expect(requests(fetchMock).filter((r) => r === "GET /api/timers").length).toBe(asked + 1);
    expect(dialog).toHaveTextContent(/Started 11:27 · running 1:02:\d\d/);
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await closed();
    expect(state.stops).toEqual([expect.objectContaining({ project_id: 11 })]);
  });

  it("opens the dialog once /api/timers answers again after it failed", async () => {
    const state = server({ timersStatus: 404 });
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));
    state.timersStatus = undefined;

    await user.click(screen.getByRole("checkbox", { name: "Timer running: Build" }));

    expect(await screen.findByRole("dialog", { name: "Build – Acme" })).toBeInTheDocument();
  });

  it("says the running timer could not be loaded when that fails too; the box stays ticked", async () => {
    const state = server({ timersStatus: 404 });
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));
    const asked = requests(fetchMock).filter((r) => r === "GET /api/timers").length;

    await user.click(screen.getByRole("checkbox", { name: "Timer running: Build" }));

    expect(await screen.findByText(TIMER_NOT_LOADED)).toBeInTheDocument();
    expect(requests(fetchMock).filter((r) => r === "GET /api/timers").length).toBe(asked + 1);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Timer running: Build" })).toBeChecked();
  });

  it("says so when the timer was stopped elsewhere, and the box unticks", async () => {
    const state = server({ listed: false });
    const fetchMock = mockServer(state);
    const user = setup();
    await renderApp();
    await waitFor(() => expect(requests(fetchMock)).toContain("GET /api/timers"));
    state.timers = []; // stopped in another tab

    await user.click(screen.getByRole("checkbox", { name: "Timer running: Build" }));

    expect(await screen.findByText("No timer is running on Build any more")).toBeInTheDocument();
    expect(await screen.findByRole("checkbox", { name: "Start timer: Build" })).not.toBeChecked();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("Stop in the running timers", () => {
  it("opens the dialog for that timer in the open rail", async () => {
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const rail = screen.getByRole("navigation", { name: "Main" });

    await user.click(await within(rail).findByRole("button", { name: "Stop Acme / Build" }));
    const dialog = await screen.findByRole("dialog", { name: "Build – Acme" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await closed();
    expect(state.stops).toEqual([expect.objectContaining({ project_id: 11 })]);
    await waitFor(() =>
      expect(within(rail).queryByRole("list", { name: "Running timers" })).not.toBeInTheDocument(),
    );
  });

  it("closes the collapsed rail's list and opens the dialog", async () => {
    window.localStorage.setItem(RAIL_COLLAPSED_KEY, "1");
    const state = server();
    mockServer(state);
    const user = setup();
    await renderApp();
    const rail = screen.getByRole("navigation", { name: "Main" });
    await user.click(await within(rail).findByRole("button", { name: "1 running timer" }));
    const list = await screen.findByRole("list", { name: "Running timers" });

    await user.click(within(list).getByRole("button", { name: "Stop Acme / Build" }));

    const dialog = await screen.findByRole("dialog", { name: "Build – Acme" });
    await waitFor(() =>
      expect(screen.queryByRole("list", { name: "Running timers" })).not.toBeInTheDocument(),
    );
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await closed();
    expect(state.stops).toEqual([]);
    expect(within(rail).getByRole("button", { name: "1 running timer" })).toBeInTheDocument();
  });
});
