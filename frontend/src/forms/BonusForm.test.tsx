import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  BAD_PERCENT,
  BonusForm,
  CHANGE_BONUS,
  HISTORY,
  INTRO,
  INVOICED_NOTE,
  KEEP_BONUS,
  NO_BONUS_TODAY,
  NO_BONUS_YET,
  NOTHING_CHANGES,
  REMOVE_NOTE,
  SUB,
  TITLE,
} from "./BonusForm";
import { DISCARD_TITLE } from "./FormDrawer";

type Bonus = components["schemas"]["Bonus"];
type BonusPeriod = components["schemas"]["BonusPeriod"];
type BonusPlan = components["schemas"]["BonusPlan"];

/** The user's zone: 14 hours ahead of UTC, so its today is often not UTC's. */
const ZONE = "Pacific/Kiritimati";

/** Days from a `YYYY-MM-DD` day, as one. */
function addDays(day: string, days: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026". */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/** Today in the user's zone. */
const TODAY = new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE }).format(new Date());
const RAISED = addDays(TODAY, -60);
const FIRST = addDays(TODAY, -182);
const PAST = addDays(TODAY, -10);

/** The seed's bonus: 8 % from 182 days ago, 10 % from 60 days ago; newest first. */
const PERIODS: BonusPeriod[] = [
  { valid_from: RAISED, valid_to: null, percent: 10 },
  { valid_from: FIRST, valid_to: addDays(RAISED, -1), percent: 8 },
];
const SEEDED: Bonus = { current: { percent: 10, valid_from: RAISED }, periods: PERIODS };

/** 15 % from ten days ago: 26 entries re-priced, in two currencies. */
const RAISE: BonusPlan = {
  percent: 15,
  valid_from: PAST,
  before: PERIODS,
  after: [
    { valid_from: PAST, valid_to: null, percent: 15 },
    { valid_from: RAISED, valid_to: addDays(PAST, -1), percent: 10 },
    PERIODS[1],
  ],
  entries: 26,
  first_day: PAST,
  last_day: TODAY,
  amounts: [
    { currency: "EUR", entries: 4, before: 400, after: 440.4 },
    { currency: "SEK", entries: 22, before: 6100, after: 9150 },
  ],
};

/** 12 % from a later day: nothing tracked since then. */
const LATER = addDays(TODAY, 5);
const FROM_LATER: BonusPlan = {
  percent: 12,
  valid_from: LATER,
  before: PERIODS,
  after: [
    { valid_from: LATER, valid_to: null, percent: 12 },
    { valid_from: RAISED, valid_to: addDays(LATER, -1), percent: 10 },
    PERIODS[1],
  ],
  entries: 0,
  first_day: null,
  last_day: null,
  amounts: [],
};

/** 12 % from today, on which nothing is tracked yet: nothing re-priced. */
const FROM_TODAY: BonusPlan = {
  percent: 12,
  valid_from: TODAY,
  before: PERIODS,
  after: [
    { valid_from: TODAY, valid_to: null, percent: 12 },
    { valid_from: RAISED, valid_to: addDays(TODAY, -1), percent: 10 },
    PERIODS[1],
  ],
  entries: 0,
  first_day: null,
  last_day: null,
  amounts: [],
};

/** The line under the fields for a change from LATER: when it starts, and what before keeps. */
const STARTS_LATER = `Starts on ${dayText(LATER)}. Time tracked before then keeps 10 %.`;

/** The change on the 60th day removed: 8 % takes its days, 30 entries cheaper. */
const REMOVED: BonusPlan = {
  percent: 8,
  valid_from: RAISED,
  before: PERIODS,
  after: [{ valid_from: FIRST, valid_to: null, percent: 8 }],
  entries: 30,
  first_day: RAISED,
  last_day: TODAY,
  amounts: [{ currency: "SEK", entries: 30, before: 8000, after: 6400 }],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

interface Answers {
  /** GET /api/bonus's answer at first; a save or a removal changes it. */
  bonus?: Bonus;
  /** POST /api/bonus/preview's answer to a body. */
  preview?: (body: { percent: number; valid_from: string }) => Response;
  /** POST /api/bonus's answer (else the preview's plan, saved). */
  save?: () => Response;
}

/** The plan the preview mock answers for `body`: RAISE, FROM_LATER, FROM_TODAY or a refusal. */
function previewOf(body: { percent: number; valid_from: string }): Response {
  if (body.valid_from <= RAISED) {
    return json({ detail: `Pick a date after ${dayText(RAISED)}, when 10 % started.` }, 409);
  }
  if (body.percent === 10) return json({ detail: "Your bonus is 10 % already." }, 409);
  if (body.valid_from === LATER) return json({ ...FROM_LATER, percent: body.percent });
  if (body.valid_from === TODAY) return json({ ...FROM_TODAY, percent: body.percent });
  return json({ ...RAISE, percent: body.percent, valid_from: body.valid_from });
}

/** The bonus after `plan`: its periods, and the one covering today. */
function bonusAfter(plan: BonusPlan): Bonus {
  const covering = plan.after.find(
    (p) => p.valid_from <= TODAY && (p.valid_to === null || TODAY <= p.valid_to),
  );
  return {
    current: covering ? { percent: covering.percent, valid_from: covering.valid_from } : null,
    periods: plan.after,
  };
}

function mockApi(answers: Answers = {}) {
  calls = [];
  let bonus = answers.bonus ?? SEEDED;
  const preview = answers.preview ?? previewOf;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (path === "/api/me") {
        return json({ is_owner: true, long_timer_hours: 0, timezone: ZONE, user_key: 1 });
      }
      if (method === "GET" && path === "/api/bonus") return json(bonus);
      if (method === "POST" && path === "/api/bonus/preview") return preview(body);
      if (method === "POST" && path === "/api/bonus") {
        if (answers.save) return answers.save();
        const answer = preview(body);
        if (!answer.ok) return answer;
        const plan = (await answer.json()) as BonusPlan;
        bonus = bonusAfter(plan);
        return json(plan);
      }
      if (method === "POST" && path === "/api/bonus/remove") {
        bonus = bonusAfter(REMOVED);
        return json(REMOVED);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
});

async function renderDrawer() {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <BonusForm onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(TITLE);
  const q = within(drawer);
  return {
    drawer,
    onClose,
    q,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    /** A button in the footer (the header's ✕ is named Close too). */
    footerButton: (name: string) =>
      within(drawer.querySelector("footer") as HTMLElement).getByRole("button", {
        name,
        hidden: true,
      }),
    /** The history's rows, each as its text, once the bonus is in. */
    rows: async () =>
      within(await q.findByRole("table", { name: HISTORY, hidden: true }))
        .getAllByRole("row", { hidden: true })
        .slice(1)
        .map((row) => row.textContent),
    percent: () => q.getByRole("spinbutton", { name: "New bonus", hidden: true }),
    from: () => q.getByLabelText("From"),
    status: () => q.findByRole("status", { hidden: true }),
    question: () => q.findByRole("alertdialog", { hidden: true }),
  };
}

/** The requests sent to `path` with `method`. */
function sent(method: string, path: string): Call[] {
  return calls.filter((call) => call.method === method && call.path === path);
}

describe("the Bonus drawer", () => {
  it("shows the current bonus since its day, what it is, and its history newest first", async () => {
    mockApi();
    const drawer = await renderDrawer();

    expect(await drawer.rows()).toEqual([
      `${dayText(RAISED)}Now10 %`,
      `${dayText(FIRST)}${dayText(addDays(RAISED, -1))}8 %`,
    ]);
    expect(drawer.drawer).toHaveTextContent(SUB);
    expect(drawer.drawer).toHaveTextContent(`10 % since ${dayText(RAISED)}`);
    expect(drawer.drawer).toHaveTextContent(INTRO);
    // ✕ on each change after the first.
    expect(drawer.button(`Remove the bonus change on ${dayText(RAISED)}`)).toBeEnabled();
    expect(drawer.queryButton(`Remove the bonus change on ${dayText(FIRST)}`)).toBeNull();
    expect(drawer.button(CHANGE_BONUS)).toBeEnabled();
    await userEvent.click(drawer.footerButton("Close"));
    expect(drawer.onClose).toHaveBeenCalledOnce();
  });

  it("says No bonus yet without periods, and lists no history", async () => {
    mockApi({ bonus: { current: null, periods: [] } });
    const drawer = await renderDrawer();

    await waitFor(() => expect(drawer.drawer).toHaveTextContent(NO_BONUS_YET));
    expect(drawer.drawer).not.toHaveTextContent("since");
    expect(drawer.q.queryByRole("table", { hidden: true })).toBeNull();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
  });

  it("says No bonus today when no period covers today, and a later one is in the history", async () => {
    const later = addDays(TODAY, 20);
    mockApi({
      bonus: {
        current: null,
        periods: [
          { valid_from: later, valid_to: null, percent: 12 },
          { valid_from: FIRST, valid_to: addDays(TODAY, -1), percent: 8 },
        ],
      },
    });
    const drawer = await renderDrawer();

    expect(await drawer.rows()).toEqual([
      `${dayText(later)}Now12 %`,
      `${dayText(FIRST)}${dayText(addDays(TODAY, -1))}8 %`,
    ]);
    expect(drawer.drawer).toHaveTextContent(NO_BONUS_TODAY);
    expect(drawer.drawer).not.toHaveTextContent("since");
  });
});

describe("Change bonus", () => {
  it("opens New bonus and From, today, and Keep the bonus closes them", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();

    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));
    expect(drawer.percent()).toHaveValue(null);
    expect(drawer.percent()).toHaveFocus();
    expect(drawer.from()).toHaveValue(TODAY);
    // No removing while a change is typed; Save waits for what is typed.
    expect(drawer.queryButton(`Remove the bonus change on ${dayText(RAISED)}`)).toBeNull();
    expect(drawer.button("Save")).toBeDisabled();

    await user.click(drawer.button(KEEP_BONUS));
    expect(drawer.q.queryByRole("spinbutton", { name: "New bonus", hidden: true })).toBeNull();
    expect(drawer.button(CHANGE_BONUS)).toBeEnabled();
    expect(drawer.footerButton("Close")).toBeEnabled();
  });

  it("says what saving re-prices as you type, per currency", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "15");
    fireEvent.change(drawer.from(), { target: { value: PAST } });

    await waitFor(async () =>
      expect((await drawer.status()).textContent).toBe(
        `Saving re-prices 26 entries (${dayText(PAST)} – ${dayText(TODAY)}): ` +
          "+40 EUR and +3 050 SEK bonus.",
      ),
    );
    expect(sent("POST", "/api/bonus/preview").at(-1)?.body).toEqual({
      percent: 15,
      valid_from: PAST,
    });
    expect(drawer.button("Save")).toBeEnabled();
    // Nothing is saved while you type.
    expect(sent("POST", "/api/bonus")).toEqual([]);
  });

  it("says when a change from a later day starts, and the bonus time before then keeps", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "12");
    fireEvent.change(drawer.from(), { target: { value: LATER } });

    await waitFor(async () => expect((await drawer.status()).textContent).toBe(STARTS_LATER));
    expect(drawer.drawer).not.toHaveTextContent(NOTHING_CHANGES);
    expect(drawer.button("Save")).toBeEnabled();
  });

  it("says nothing tracked since then changes for a day up to today with no time on it", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "12"); // From is today

    await waitFor(async () => expect((await drawer.status()).textContent).toBe(NOTHING_CHANGES));
    expect(drawer.drawer).not.toHaveTextContent("Starts on");
  });

  it("says time before a later first bonus has none", async () => {
    const user = userEvent.setup();
    mockApi({
      bonus: { current: null, periods: [] },
      preview: (body) =>
        json({
          ...FROM_LATER,
          percent: body.percent,
          before: [],
          after: [{ valid_from: LATER, valid_to: null, percent: body.percent }],
        }),
    });
    const drawer = await renderDrawer();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "12");
    fireEvent.change(drawer.from(), { target: { value: LATER } });

    await waitFor(async () =>
      expect((await drawer.status()).textContent).toBe(
        `Starts on ${dayText(LATER)}. Time tracked before then has no bonus.`,
      ),
    );
  });

  it("says the refusal's message, and Save stays off", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "15");
    fireEvent.change(drawer.from(), { target: { value: RAISED } });

    await waitFor(async () =>
      expect(await drawer.status()).toHaveTextContent(
        `Pick a date after ${dayText(RAISED)}, when 10 % started.`,
      ),
    );
    expect(drawer.button("Save")).toBeDisabled();

    fireEvent.change(drawer.from(), { target: { value: PAST } });
    await user.clear(drawer.percent());
    await user.type(drawer.percent(), "10");
    await waitFor(async () =>
      expect(await drawer.status()).toHaveTextContent("Your bonus is 10 % already."),
    );
    expect(drawer.button("Save")).toBeDisabled();
  });

  it("says a percent outside 0 to 100 is none, and asks nothing", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));

    await user.type(drawer.percent(), "101");

    expect(drawer.drawer).toHaveTextContent(BAD_PERCENT);
    expect(drawer.button("Save")).toBeDisabled();
    await new Promise((resolve) => setTimeout(resolve, 400)); // past the typing pause
    expect(sent("POST", "/api/bonus/preview")).toEqual([]);
  });

  it("saves at once when nothing tracked changes, and marks the history", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));
    await user.type(drawer.percent(), "12");
    fireEvent.change(drawer.from(), { target: { value: LATER } });
    await waitFor(async () => expect(await drawer.status()).toHaveTextContent(STARTS_LATER));

    await user.click(drawer.button("Save"));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: `Bonus 12 % from ${dayText(LATER)} saved`, intent: "success", sticky: false },
      ]),
    );
    expect(drawer.q.queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(sent("POST", "/api/bonus")).toEqual([
      {
        method: "POST",
        path: "/api/bonus",
        body: { percent: 12, valid_from: LATER, request_id: expect.any(String) },
      },
    ]);
    // The drawer stays: New bonus and From close, the history marks what the save changed.
    expect(drawer.q.queryByRole("spinbutton", { name: "New bonus", hidden: true })).toBeNull();
    expect(await drawer.rows()).toEqual([
      `${dayText(LATER)}NEWNow12 %`,
      `${dayText(RAISED)}CHANGED${dayText(addDays(LATER, -1))}10 %`,
      `${dayText(FIRST)}${dayText(addDays(RAISED, -1))}8 %`,
    ]);
    // The current bonus is still today's.
    expect(drawer.drawer).toHaveTextContent(`10 % since ${dayText(RAISED)}`);

    // Change bonus again takes the marks away.
    await user.click(drawer.button(CHANGE_BONUS));
    expect(await drawer.rows()).toEqual([
      `${dayText(LATER)}Now12 %`,
      `${dayText(RAISED)}${dayText(addDays(LATER, -1))}10 %`,
      `${dayText(FIRST)}${dayText(addDays(RAISED, -1))}8 %`,
    ]);
  });

  it("asks in the footer before a save that re-prices, then saves", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));
    await user.type(drawer.percent(), "15");
    fireEvent.change(drawer.from(), { target: { value: PAST } });
    await waitFor(async () =>
      expect(await drawer.status()).toHaveTextContent(/^Saving re-prices 26 entries/),
    );

    await user.click(drawer.button("Save"));
    let question = await drawer.question();
    expect(question).toHaveAccessibleName("Change your bonus to 15 %?");
    expect(question).toHaveTextContent(`New bonus15 % from ${dayText(PAST)}`);
    expect(question).toHaveTextContent(
      `Re-priced26 entries, ${dayText(PAST)} – ${dayText(TODAY)}`,
    );
    expect(question.textContent).toContain("Change+40 EUR and +3 050 SEK bonus");
    expect(question).toHaveTextContent(INVOICED_NOTE);
    expect(sent("POST", "/api/bonus")).toEqual([]);

    // Cancel: back to the form as it was.
    await user.click(within(question).getByRole("button", { name: "Cancel", hidden: true }));
    expect(drawer.q.queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(drawer.percent()).toHaveValue(15);
    expect(sent("POST", "/api/bonus")).toEqual([]);

    await user.click(drawer.button("Save"));
    question = await drawer.question();
    await user.click(within(question).getByRole("button", { name: CHANGE_BONUS, hidden: true }));

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toEqual([
        `Bonus 15 % from ${dayText(PAST)} saved · 26 entries re-priced`,
      ]),
    );
    expect(sent("POST", "/api/bonus").map((call) => call.body)).toEqual([
      { percent: 15, valid_from: PAST, request_id: expect.any(String) },
    ]);
    expect(await drawer.rows()).toEqual([
      `${dayText(PAST)}NEWNow15 %`,
      `${dayText(RAISED)}CHANGED${dayText(addDays(PAST, -1))}10 %`,
      `${dayText(FIRST)}${dayText(addDays(RAISED, -1))}8 %`,
    ]);
    // The new bonus covers today: it is the current one now.
    await waitFor(() =>
      expect(drawer.drawer).toHaveTextContent(`15 % since ${dayText(PAST)}`),
    );
    expect(drawer.q.queryByRole("alertdialog", { hidden: true })).toBeNull();
  });

  it("shows a refused save in the form, which stays as typed", async () => {
    const user = userEvent.setup();
    mockApi({ save: () => json({ detail: "Your bonus is 15 % already." }, 409) });
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));
    await user.type(drawer.percent(), "12");
    fireEvent.change(drawer.from(), { target: { value: LATER } });
    await waitFor(async () => expect(await drawer.status()).toHaveTextContent(STARTS_LATER));

    await user.click(drawer.button("Save"));

    expect(await drawer.q.findByText("Your bonus is 15 % already.")).toBeInTheDocument();
    expect(drawer.percent()).toHaveValue(12);
    expect(notifications).toEqual([]);
  });

  it("asks before closing while a change is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();
    await waitFor(() => expect(drawer.button(CHANGE_BONUS)).toBeEnabled());
    await user.click(drawer.button(CHANGE_BONUS));
    await user.type(drawer.percent(), "12");

    await user.click(drawer.button("Close"));

    expect(await drawer.question()).toHaveAccessibleName(DISCARD_TITLE);
    expect(drawer.onClose).not.toHaveBeenCalled();
  });
});

describe("removing a change", () => {
  it("asks in the footer, then removes it at once and the drawer stays", async () => {
    const user = userEvent.setup();
    mockApi();
    const drawer = await renderDrawer();
    await drawer.rows();

    await user.click(drawer.button(`Remove the bonus change on ${dayText(RAISED)}`));
    let question = await drawer.question();
    expect(question).toHaveAccessibleName(`Remove the bonus change on ${dayText(RAISED)}?`);
    expect(question).toHaveTextContent(`From ${dayText(RAISED)}8 %, the earlier bonus`);
    expect(question).toHaveTextContent(REMOVE_NOTE);

    // Cancel removes nothing.
    await user.click(within(question).getByRole("button", { name: "Cancel", hidden: true }));
    expect(sent("POST", "/api/bonus/remove")).toEqual([]);

    await user.click(drawer.button(`Remove the bonus change on ${dayText(RAISED)}`));
    question = await drawer.question();
    await user.click(within(question).getByRole("button", { name: "Remove", hidden: true }));

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toEqual([
        `Bonus change on ${dayText(RAISED)} removed · 30 entries re-priced`,
      ]),
    );
    expect(sent("POST", "/api/bonus/remove").map((call) => call.body)).toEqual([
      { valid_from: RAISED, request_id: expect.any(String) },
    ]);
    await waitFor(async () => expect(await drawer.rows()).toEqual([`${dayText(FIRST)}Now8 %`]));
    expect(drawer.drawer).toHaveTextContent(`8 % since ${dayText(FIRST)}`);
    expect(drawer.q.queryByRole("alertdialog", { hidden: true })).toBeNull();
    // The first period has no ✕.
    expect(drawer.queryButton(`Remove the bonus change on ${dayText(FIRST)}`)).toBeNull();
  });
});
