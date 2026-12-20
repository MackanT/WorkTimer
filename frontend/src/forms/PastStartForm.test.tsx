import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  IN_THE_FUTURE_TEXT,
  PAST_START_INTRO,
  PAST_START_TITLE,
  PastStartForm,
  PICK_TIME_TEXT,
} from "./PastStartForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type RunningTimer = components["schemas"]["RunningTimer"];

/** Sunday 1 March 2026, 12:30 in Stockholm (00:30 on Monday in Auckland). */
const NOW = new Date("2026-03-01T11:30:00Z");

const CHECKOUT = { id: 11, name: "Checkout", hours: 1, bonus: 100, running: false };
const SHOP: TimeCustomer = {
  id: 1,
  name: "Shop AB",
  currency: "SEK",
  color: "#a3e635",
  projects: [CHECKOUT],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Checkout's timer, as GET /api/timers lists it once it runs from `startLocal` (Stockholm). */
function runningTimer(startLocal: string): RunningTimer {
  return {
    id: 70,
    customer_id: 1,
    customer_name: "Shop AB",
    project_id: 11,
    project_name: "Checkout",
    start_epoch: Date.parse(`${startLocal.replace(" ", "T")}+01:00`) / 1000,
    start_local: startLocal,
    long: false,
    since_yesterday: false,
    warnings: [],
  };
}

interface Server {
  zone?: string;
  /** GET /api/me waits for this, when given. */
  meAnswered?: Promise<void>;
  /** Checkout's timer runs (GET /api/timers lists it). */
  running?: boolean;
  /** POST /api/timers/start's answer; by default the timer, from the time sent. */
  start?: (body: Record<string, unknown>) => Response;
}

/** The starts the form posted, with the JSON it sent; how often the timers were asked. */
let posts: Record<string, unknown>[] = [];
let timerLoads = 0;
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(server: Server = {}) {
  posts = [];
  timerLoads = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (url.pathname === "/api/me") {
        await server.meAnswered;
        return json({
          user_key: 1,
          is_owner: true,
          timezone: server.zone ?? "Europe/Stockholm",
          long_timer_hours: 9,
          version: "6.6.0",
        });
      }
      if (url.pathname === "/api/timers" && method === "GET") {
        timerLoads += 1;
        return json({ timers: server.running ? [runningTimer("2026-03-01 09:00:00")] : [] });
      }
      if (url.pathname === "/api/timers/start" && method === "POST") {
        posts.push(body);
        if (server.start) return server.start(body);
        return json(runningTimer(`${String(body.start_time).replace("T", " ")}:00`), 201);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
});

function setup() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

async function renderForm() {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <PastStartForm customer={SHOP} project={CHECKOUT} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(PAST_START_TITLE);
  const q = within(drawer);
  const field = (label: string) => q.getByLabelText(label) as HTMLInputElement;
  return {
    onClose,
    drawer,
    date: () => field("Date"),
    time: () => field("Time"),
    /** The line that says why Start is disabled, if one shows. */
    problem: () => q.queryByRole("alert", { hidden: true }),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
  };
}

type Form = Awaited<ReturnType<typeof renderForm>>;

/** The form once it shows now on the user's clock: Start can go. */
async function ready(form: Form, time = "12:30") {
  await waitFor(() => expect(form.time().value).toBe(time));
  await waitFor(() => expect(form.button("Start")).toBeEnabled());
}

describe("Start from past time", () => {
  it("is titled with the project and its customer, with the customer's dot", async () => {
    mockApi();
    const form = await renderForm();

    expect(form.drawer).toHaveTextContent("Checkout – Shop AB");
    expect(form.drawer.querySelectorAll("[data-dot]")).toHaveLength(1);
    expect(form.drawer).toHaveTextContent(PAST_START_INTRO);
  });

  it("starts at now, on the user's clock", async () => {
    mockApi();
    const form = await renderForm();

    await ready(form);
    expect(form.date().value).toBe("2026-03-01");
    expect(form.problem()).toBeNull();
  });

  it("takes now from the user's zone, not the browser's", async () => {
    mockApi({ zone: "Pacific/Auckland" });
    const form = await renderForm();

    await ready(form, "00:30");
    expect(form.date().value).toBe("2026-03-02"); // already Monday there
  });

  it("waits for the user's zone: no time and Start disabled until it is known", async () => {
    let answer: () => void = () => {};
    mockApi({ meAnswered: new Promise<void>((resolve) => (answer = resolve)) });
    const form = await renderForm();

    expect([form.date().value, form.time().value]).toEqual(["", ""]);
    expect(form.button("Start")).toBeDisabled();
    expect(form.problem()).toBeNull();

    answer();
    await ready(form);
  });

  it("starts the timer an hour ago, and the running timers load again", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    await ready(form);
    const loadsBefore = timerLoads;

    fireEvent.change(form.time(), { target: { value: "11:30" } });
    await user.click(form.button("Start"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts).toEqual([
      {
        project_id: 11,
        start_time: "2026-03-01T11:30",
        request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      },
    ]);
    expect(timerLoads).toBeGreaterThan(loadsBefore); // the row and the rail show it
    expect(notifications).toEqual([
      { text: "Timer started on Checkout from 11:30", intent: "success", sticky: false },
    ]);
  });

  it("says the day when the start is not today", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    await ready(form);

    fireEvent.change(form.date(), { target: { value: "2026-02-28" } });
    fireEvent.change(form.time(), { target: { value: "23:45" } });
    await user.click(form.button("Start"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts[0]).toMatchObject({ start_time: "2026-02-28T23:45" });
    expect(notifications).toEqual([
      {
        text: "Timer started on Checkout from 23:45, 28 Feb 2026",
        intent: "success",
        sticky: false,
      },
    ]);
  });

  it("refuses a time more than 2 minutes ahead before sending", async () => {
    mockApi();
    const form = await renderForm();
    await ready(form);

    fireEvent.change(form.time(), { target: { value: "12:33" } });

    expect(form.problem()).toHaveTextContent(IN_THE_FUTURE_TEXT);
    expect(IN_THE_FUTURE_TEXT).toBe("That is in the future. Pick a time up to now.");
    expect(form.time()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Start")).toBeDisabled();
    fireEvent.submit(form.drawer.querySelector("form")!);
    expect(posts).toEqual([]);

    // 2 minutes ahead is still fine.
    fireEvent.change(form.time(), { target: { value: "12:32" } });
    expect(form.problem()).toBeNull();
    expect(form.button("Start")).toBeEnabled();
  });

  it("lets a time a little ahead go once now has caught up", async () => {
    mockApi();
    const form = await renderForm();
    await ready(form);
    fireEvent.change(form.time(), { target: { value: "12:33" } });
    expect(form.button("Start")).toBeDisabled();

    await act(() => vi.advanceTimersByTimeAsync(61_000)); // 12:31:01

    expect(form.problem()).toBeNull();
    expect(form.button("Start")).toBeEnabled();
  });

  it("reads the time in the user's zone for the 2-minute check", async () => {
    mockApi({ zone: "Pacific/Auckland" });
    const form = await renderForm();
    await ready(form, "00:30");

    // 12:33 on Sunday is 11 hours ago in Auckland, not ahead.
    fireEvent.change(form.date(), { target: { value: "2026-03-01" } });
    fireEvent.change(form.time(), { target: { value: "12:33" } });
    expect(form.button("Start")).toBeEnabled();

    fireEvent.change(form.date(), { target: { value: "2026-03-02" } });
    fireEvent.change(form.time(), { target: { value: "00:33" } });
    expect(form.problem()).toHaveTextContent(IN_THE_FUTURE_TEXT);
  });

  // Sunday 25 October 2026 in Stockholm: 02:00–02:59 happens twice, first in summer
  // time (00:00–00:59 UTC), then in winter time (01:00–01:59 UTC). A typed start is the
  // later of its two times up to 2 minutes ahead of now, as the server reads it (decision 47).
  it.each([
    { now: "2026-10-25T01:40:00Z", shown: "02:40", pass: "second", reading: "10 minutes ago" },
    { now: "2026-10-25T01:29:00Z", shown: "02:29", pass: "second", reading: "a minute ahead" },
    { now: "2026-10-25T00:50:00Z", shown: "02:50", pass: "first", reading: "20 minutes ago" },
  ])(
    "starts from 02:30 typed at $shown in the $pass pass of the autumn hour ($reading)",
    async ({ now, shown }) => {
      vi.setSystemTime(new Date(now));
      const user = setup();
      mockApi();
      const form = await renderForm();
      await ready(form, shown);
      expect(form.date().value).toBe("2026-10-25");

      fireEvent.change(form.time(), { target: { value: "02:30" } });
      expect(form.problem()).toBeNull();
      await user.click(form.button("Start"));

      await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
      // The wall time, as today: the server reads it the same way.
      expect(posts).toEqual([expect.objectContaining({ start_time: "2026-10-25T02:30" })]);
      expect(notifications).toEqual([
        { text: "Timer started on Checkout from 02:30", intent: "success", sticky: false },
      ]);
    },
  );

  it("refuses 02:30 typed before the autumn change, ahead in both passes", async () => {
    vi.setSystemTime(new Date("2026-10-24T23:50:00Z")); // 01:50, summer time
    mockApi();
    const form = await renderForm();
    await ready(form, "01:50");

    fireEvent.change(form.date(), { target: { value: "2026-10-25" } });
    fireEvent.change(form.time(), { target: { value: "02:30" } });

    expect(form.problem()).toHaveTextContent(IN_THE_FUTURE_TEXT);
    expect(form.button("Start")).toBeDisabled();
    fireEvent.submit(form.drawer.querySelector("form")!);
    expect(posts).toEqual([]);
  });

  it("asks for both a date and a time", async () => {
    mockApi();
    const form = await renderForm();
    await ready(form);

    fireEvent.change(form.time(), { target: { value: "" } });

    expect(form.problem()).toHaveTextContent(PICK_TIME_TEXT);
    expect(form.button("Start")).toBeDisabled();
  });

  it("says so, with Start disabled, while the project's timer runs", async () => {
    mockApi({ running: true });
    const form = await renderForm();

    await waitFor(() =>
      expect(form.problem()).toHaveTextContent(
        "A timer already runs on Checkout. Stop it first.",
      ),
    );
    await waitFor(() => expect(form.time().value).toBe("12:30"));
    expect(form.button("Start")).toBeDisabled();
    expect(form.time()).not.toHaveAttribute("aria-invalid");
  });

  it("keeps the form open with a refusal, and shows a timer started elsewhere", async () => {
    const user = setup();
    let running = false;
    mockApi({
      start: () => {
        running = true; // another tab started it meanwhile
        return json({ detail: "A timer is already running on Checkout" }, 409);
      },
    });
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/timers") && running) {
        return json({ timers: [runningTimer("2026-03-01 12:00:00")] });
      }
      return answer(input, init);
    });
    const form = await renderForm();
    await ready(form);

    await user.click(form.button("Start"));

    expect(
      await within(form.drawer).findByText("A timer is already running on Checkout"),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(form.problem()).toHaveTextContent("A timer already runs on Checkout."),
    );
    expect(form.button("Start")).toBeDisabled();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("sends a lost request's id again on the next try", async () => {
    const user = setup();
    let lose = true;
    mockApi();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (String(input).includes("/api/timers/start") && lose) {
        lose = false;
        posts.push(JSON.parse(String(init?.body)));
        throw new TypeError("Failed to fetch");
      }
      return answer(input, init);
    });
    const form = await renderForm();
    await ready(form);

    await user.click(form.button("Start"));
    await within(form.drawer).findByText(/Could not reach WorkTimer/);
    await user.click(form.button("Start"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(posts).toHaveLength(2);
    expect(posts[1].request_id).toBe(posts[0].request_id);
  });

  it("closes at once without changes, and asks first with some", async () => {
    const user = setup();
    mockApi();
    const form = await renderForm();
    await ready(form);

    fireEvent.change(form.time(), { target: { value: "11:30" } });
    await user.click(form.button("Close"));
    expect(within(form.drawer).getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard your changes?",
    );
    expect(form.onClose).not.toHaveBeenCalled();

    await user.click(form.button("Keep editing"));
    fireEvent.change(form.time(), { target: { value: "12:30" } }); // back to now
    await user.click(form.button("Close"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });
});
