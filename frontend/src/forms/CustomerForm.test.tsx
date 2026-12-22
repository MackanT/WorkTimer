import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, NETWORK_ERROR } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  BAD_EXPECTED,
  BAD_FROM,
  BAD_RATE,
  CustomerForm,
  DISABLED_CUSTOMERS_NOTE,
  ENABLE_NOTE,
  NAME_PLACEHOLDER,
  NEW_CURRENCY_NOTE,
} from "./CustomerForm";
import {
  BACK_TO_ADD_CUSTOMER,
  BACK_TO_TRACKERS,
  BACK_TO_UPDATE_CUSTOMER,
  FormHost,
  FormOpener,
} from "./FormHost";
import { HISTORY_AFTER, INVOICED_NOTE, NO_CHANGE, NOTHING_REPRICED } from "./RateSection";
import { ADD_A_TRACKER, MANAGE_TRACKERS, NO_TRACKERS } from "./TrackerFields";
import { ADD_TRACKER, LIST_TITLE } from "./TrackersList";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type CustomerDetails = components["schemas"]["CustomerDetails"];
type RatePlan = components["schemas"]["RatePlan"];
type Tracker = components["schemas"]["Tracker"];
type ListedCustomer = components["schemas"]["ListedCustomer"];

/** The user's zone: 14 hours ahead of UTC, so its today is often not UTC's. */
const ZONE = "Pacific/Kiritimati";

const ACME: TimeCustomer = { id: 1, name: "Acme", currency: "SEK", color: "#38bdf8", projects: [] };
const GLOBEX: TimeCustomer = { id: 2, name: "Globex", currency: "EUR", color: null, projects: [] };
/** Saved elsewhere (NiceGUI): expected work above 100, its tracker projects as typed there. */
const UMBRELLA: TimeCustomer = { id: 4, name: "Umbrella", currency: "SEK", color: null, projects: [] };

/** GET /api/customers/{id}, by id. */
const DETAILS: Record<number, CustomerDetails> = {
  1: {
    id: 1,
    name: "Acme",
    enabled: true,
    color: "#38bdf8",
    expected_work_pct: 40,
    currency: "SEK",
    tracker: "Board",
    tracker_project: "Web",
    extra_tracker_projects: ["Shared"],
    rates: [
      { valid_from: "2025-01-01", valid_to: "2026-05-31", wage: 1000 },
      { valid_from: "2026-06-01", valid_to: null, wage: 1100 },
    ],
  },
  2: {
    id: 2,
    name: "Globex",
    enabled: true,
    color: null,
    expected_work_pct: null,
    currency: "EUR",
    tracker: null,
    tracker_project: null,
    extra_tracker_projects: [],
    rates: [{ valid_from: "2025-01-01", valid_to: null, wage: 1250 }],
  },
  4: {
    id: 4,
    name: "Umbrella",
    enabled: true,
    color: null,
    expected_work_pct: 120,
    currency: "SEK",
    tracker: "Board",
    tracker_project: " Web ",
    extra_tracker_projects: ["Shared", "Shared", "Web"],
    rates: [{ valid_from: "2025-01-01", valid_to: null, wage: 900 }],
  },
};

/** GET /api/customers: Old is disabled, and rose. */
const LISTED: ListedCustomer[] = [
  { id: 1, name: "Acme", enabled: true, color: "#38bdf8" },
  { id: 2, name: "Globex", enabled: true, color: null },
  { id: 3, name: "Old", enabled: false, color: "#fb7185" },
  { id: 4, name: "Umbrella", enabled: true, color: null },
];

/** What GET /api/trackers says beside the name and type, which is all the section reads. */
const TRACKER_DETAILS = {
  address: "acme-org",
  has_token: true,
  token_expires: null,
  customers: [],
  disabled_customers: [],
  email: null,
};

const TRACKERS: Tracker[] = [
  { ...TRACKER_DETAILS, name: "Board", type: "devops", customers: ["Acme", "Umbrella"] },
  { ...TRACKER_DETAILS, name: "Demo board", type: "demo" },
  {
    ...TRACKER_DETAILS,
    name: "Jira",
    type: "jira",
    address: "acme.atlassian.net",
    email: "you@acme.invalid",
  },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Today in the user's zone, YYYY-MM-DD. */
function today(): string {
  return new Intl.DateTimeFormat("sv-SE", { timeZone: ZONE }).format(new Date());
}

interface Answers {
  /** POST /api/customers's answer. */
  add?: (body: Record<string, unknown>) => Response;
  /** PUT /api/customers/{id}'s answer. */
  update?: (body: Record<string, unknown>) => Response;
  /** GET /api/customers's customers (LISTED unless said). */
  listed?: typeof LISTED;
  /** GET /api/trackers's trackers (TRACKERS unless said); the tracker writes change them. */
  trackers?: Tracker[];
}

/** Acme's rates after a change: the first period, June's until `end`, and `added` after it. */
function acmeAfter(end: string | null, ...added: RatePlan["after"]): RatePlan["after"] {
  return [DETAILS[1].rates[0], { valid_from: "2026-06-01", valid_to: end, wage: 1100 }, ...added];
}

/** Acme's rate preview (POST /api/customers/1/rate-preview), by the rate asked. */
function acmePlan(body: { wage: number; valid_from: string }): RatePlan {
  const plan: RatePlan = {
    currency: "SEK",
    wage: body.wage,
    valid_from: body.valid_from,
    before: DETAILS[1].rates,
    after: DETAILS[1].rates, // 1 100 from any day since June: already the rate
    entries: 0,
    first_day: null,
    last_day: null,
    cost_before: 0,
    cost_after: 0,
  };
  if (body.wage === 1200) {
    // From 1 Jul 2026: two entries, 3.5 h, 350 SEK dearer.
    return {
      ...plan,
      after: acmeAfter("2026-06-30", { valid_from: "2026-07-01", valid_to: null, wage: 1200 }),
      entries: 2,
      first_day: "2026-07-01",
      last_day: "2026-07-15",
      cost_before: 3850,
      cost_after: 4200,
    };
  }
  if (body.wage === 1150) {
    // From a day no time is logged on or after.
    const before = new Date(`${body.valid_from}T12:00Z`);
    before.setUTCDate(before.getUTCDate() - 1);
    const end = before.toISOString().slice(0, 10);
    return { ...plan, after: acmeAfter(end, { valid_from: body.valid_from, valid_to: null, wage: 1150 }) };
  }
  return plan;
}

/** What the form asked, by method and path, with the JSON it sent. */
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** The user's trackers as the mock holds them: added, renamed and deleted. */
let trackers: Tracker[] = [];

function mockApi({ add, update, listed = LISTED, trackers: start = TRACKERS }: Answers = {}) {
  calls = [];
  trackers = [...start];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const path = decodeURIComponent(url.pathname);
      calls.push({ method, path, body });
      if (method === "GET") {
        if (path === "/api/me") {
          return json({ is_owner: true, long_timer_hours: 0, timezone: ZONE, user_key: 1 });
        }
        if (path === "/api/customers") return json({ customers: listed });
        if (path === "/api/trackers") return json({ trackers });
        if (path === "/api/trackers/Board/projects") {
          return json({ projects: ["Web", "Shared", "Infra"], live: true });
        }
        const details = DETAILS[Number(path.match(/^\/api\/customers\/(\d+)$/)?.[1])];
        if (details) return json(details);
      }
      if (method === "POST" && path === "/api/customers") {
        return add
          ? add(body)
          : json({ id: 9, name: body.name, enabled: true, tracker_restarts: false }, 201);
      }
      if (method === "POST" && path === "/api/customers/3/enable") {
        return json({ id: 3, name: "Old", enabled: true, tracker_restarts: true });
      }
      if (method === "PUT" && path.startsWith("/api/customers/")) {
        return update
          ? update(body)
          : json({
              id: 1,
              name: body.name,
              enabled: true,
              tracker_restarts: false,
              entries_repriced: body.rate ? acmePlan(body.rate).entries : 0,
            });
      }
      if (method === "POST" && path === "/api/customers/1/rate-preview") {
        return json(acmePlan(body));
      }
      if (method === "POST" && path === "/api/customers/1/rates/remove") {
        return json({ ...acmePlan({ wage: 1000, valid_from: body.valid_from }), entries: 3 });
      }
      if (method === "POST" && path === "/api/trackers") {
        const added: Tracker = {
          ...TRACKER_DETAILS,
          name: body.name,
          type: body.type,
          address: body.address,
          email: body.email,
        };
        trackers = [...trackers, added];
        return json(added, 201);
      }
      const deleted = trackers.find((t) => path === `/api/trackers/${t.name}/delete`);
      if (method === "POST" && deleted) {
        trackers = trackers.filter((t) => t !== deleted);
        return json({ name: deleted.name, customers: deleted.customers });
      }
      const renamed = trackers.find((t) => path === `/api/trackers/${t.name}`);
      if (method === "PUT" && renamed) {
        const saved = { ...renamed, name: body.name };
        trackers = trackers.map((t) => (t === renamed ? saved : t));
        return json(saved);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/rate-preview"));
}

/** The rates the form asked the preview of, in turn. */
function previews(): Record<string, unknown>[] {
  return calls.filter((call) => call.path.endsWith("/rate-preview")).map((call) => call.body!);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

async function renderForm(customer?: TimeCustomer) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <CustomerForm customer={customer} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(customer ? "Update customer" : "Add customer");
  const q = within(drawer);
  const form = {
    onClose,
    drawer,
    name: () => q.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement,
    expected: () =>
      q.getByRole("spinbutton", { name: "Expected work", hidden: true }) as HTMLInputElement,
    rate: () => q.getByRole("spinbutton", { name: "Rate (SEK/h)", hidden: true }),
    from: () => q.getByLabelText("From") as HTMLInputElement,
    custom: () => q.getByLabelText("Custom colour") as HTMLInputElement,
    tracker: () => q.getByRole("combobox", { name: "Tracker", hidden: true }),
    trackerToggle: () => q.getByRole("button", { name: /^Tracker/, hidden: true }),
    project: () => q.getByRole("combobox", { name: "Tracker project", hidden: true }),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    more: () => within(q.getByRole("group", { name: "More tracker projects", hidden: true })),
    newRate: () => q.getByRole("spinbutton", { name: "New rate", hidden: true }),
    status: () => q.getByRole("status", { hidden: true }),
    question: () => q.getByRole("alertdialog", { hidden: true }),
    queryQuestion: () => q.queryByRole("alertdialog", { hidden: true }),
    disabledList: () => q.queryByRole("group", { name: "Disabled customers", hidden: true }),
  };
  // Loaded: an add has today's date from the user's zone, an update its customer.
  if (customer) await waitFor(() => expect(form.name().value).toBe(customer.name));
  else await waitFor(() => expect(form.from().value).not.toBe(""));
  return form;
}

describe("Add customer", () => {
  it("starts empty with today in the user's zone; Add waits for a name and a rate", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    expect(form.drawer).toHaveTextContent("A new customer");
    expect(form.name().value).toBe("");
    expect(form.name()).toHaveAttribute("placeholder", NAME_PLACEHOLDER);
    expect(form.drawer).toHaveTextContent("Colour · none");
    expect(form.button("No colour")).toHaveAttribute("aria-pressed", "true");
    expect(form.expected().value).toBe("");
    expect(form.from().value).toBe(today());
    expect(form.drawer).toHaveTextContent(NEW_CURRENCY_NOTE);
    expect(form.trackerToggle()).toHaveAttribute("aria-expanded", "false");
    expect(form.trackerToggle()).toHaveTextContent("None");
    expect(form.button("Add")).toBeDisabled();

    await user.type(form.name(), "Hooli");
    expect(form.button("Add")).toBeDisabled();
    await user.type(form.rate(), "950");
    expect(form.button("Add")).toBeEnabled();
  });

  it("adds the customer with its colour, expected work, rate and From, notifies and closes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), " Hooli ");
    await user.click(form.button("Violet"));
    expect(form.button("Violet")).toHaveAttribute("aria-pressed", "true");
    expect(form.drawer).toHaveTextContent("Colour · Violet");
    await user.type(form.expected(), "40");
    await user.type(form.rate(), "1100");
    fireEvent.change(form.from(), { target: { value: "2026-03-01" } });
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/customers",
        body: {
          name: "Hooli",
          color: "#a78bfa",
          expected_work_pct: 40,
          tracker: null,
          tracker_project: null,
          extra_tracker_projects: [],
          wage: 1100,
          valid_from: "2026-03-01",
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([{ text: "Hooli added", intent: "success", sticky: false }]);
  });

  it("adds one on a tracker and says the tracker connection restarts", async () => {
    const user = userEvent.setup();
    mockApi({
      add: (body) => json({ id: 9, name: body.name, enabled: true, tracker_restarts: true }, 201),
    });
    const form = await renderForm();

    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");
    await user.click(form.trackerToggle());
    await user.selectOptions(form.tracker(), "Board");
    await user.click(form.project());
    await user.click(await screen.findByRole("option", { name: "Web", hidden: true }));
    await user.type(
      form.more().getByRole("combobox", { name: "Add a tracker project", hidden: true }),
      "Infra{Enter}",
    );
    expect(form.more().getAllByRole("listitem", { hidden: true })).toHaveLength(1);
    // The footer's Add, not the more tracker projects' one.
    await user.click(form.drawer.querySelector<HTMLButtonElement>("button[type=submit]")!);

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({
      tracker: "Board",
      tracker_project: "Web",
      extra_tracker_projects: ["Infra"],
    });
    expect(notifications.map((n) => n.text)).toEqual([
      "Hooli added · your tracker connection restarts",
    ]);
  });

  it("refuses an enabled customer's name as you type", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();
    await user.type(form.rate(), "950");

    await user.type(form.name(), "Acme");

    expect(form.drawer).toHaveTextContent(
      "Acme already exists. To change its rate, use Update customer in its menu.",
    );
    expect(form.name()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Add")).toBeDisabled();
    await user.type(form.name(), "s");
    expect(form.drawer).not.toHaveTextContent("already exists");
    expect(form.button("Add")).toBeEnabled();
  });

  it("offers to enable a disabled customer of that name instead", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "Old");

    expect(form.drawer).toHaveTextContent("Old is disabled. Enable it again?");
    expect(form.drawer).toHaveTextContent(ENABLE_NOTE);
    expect(form.queryButton("Add")).not.toBeInTheDocument();
    // Nothing else to fill in: it comes back as it was.
    expect(within(form.drawer).queryByLabelText("From")).toBeNull();
    expect(form.queryButton("No colour")).not.toBeInTheDocument();
    expect(form.disabledList()).toBeNull(); // the offer is its Enable

    await user.click(form.button("Enable Old"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/customers/3/enable",
        body: { request_id: expect.any(String) },
      },
    ]);
    expect(notifications.map((n) => n.text)).toEqual([
      "Old enabled again · your tracker connection restarts",
    ]);
  });

  it("sends Enable of another name after an Add whose answer was lost with a new request id", async () => {
    const user = userEvent.setup();
    mockApi({
      add: () => {
        throw new TypeError("Failed to fetch"); // perhaps added, but the answer never came
      },
    });
    const form = await renderForm();
    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");
    await user.click(form.button("Add"));
    expect(await within(form.drawer).findByText(NETWORK_ERROR)).toBeInTheDocument();
    await user.click(form.button("Add"));
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(await within(form.drawer).findByText(NETWORK_ERROR)).toBeInTheDocument();

    await user.clear(form.name());
    await user.type(form.name(), "Old");
    await user.click(form.button("Enable Old"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    const [add, addAgain, enable] = writes();
    expect([add.path, addAgain.path, enable.path]).toEqual([
      "/api/customers",
      "/api/customers",
      "/api/customers/3/enable",
    ]);
    // The retry of the same Add keeps its id; Enable is another request.
    expect(addAgain.body?.request_id).toBe(add.body?.request_id);
    expect(enable.body?.request_id).toEqual(expect.any(String));
    expect(enable.body?.request_id).not.toBe(add.body?.request_id);
  });

  it("keeps the form open with the server's refusal", async () => {
    const user = userEvent.setup();
    const refusal = "Hooli already exists. To change its rate, use Update customer in its menu.";
    mockApi({ add: () => json({ detail: refusal }, 409) });
    const form = await renderForm();

    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");
    await user.click(form.button("Add"));

    expect(await within(form.drawer).findByText(refusal)).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("says what is not a percentage or a whole rate", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();
    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");

    // Up to 999.99, as the column holds and NiceGUI takes.
    await user.type(form.expected(), "999.99");
    expect(form.drawer).not.toHaveTextContent(BAD_EXPECTED);
    expect(form.button("Add")).toBeEnabled();
    await user.clear(form.expected());
    await user.type(form.expected(), "1000");
    expect(form.drawer).toHaveTextContent(BAD_EXPECTED);
    expect(form.button("Add")).toBeDisabled();
    await user.clear(form.expected());
    expect(form.drawer).not.toHaveTextContent(BAD_EXPECTED);

    fireEvent.change(form.rate(), { target: { value: "10.5" } });
    expect(form.drawer).toHaveTextContent(BAD_RATE);
    expect(form.button("Add")).toBeDisabled();
  });

  it("takes a custom colour, and None again", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    fireEvent.change(form.custom(), { target: { value: "#12abcd" } });
    expect(form.drawer).toHaveTextContent("Colour · #12abcd");
    expect(form.button("No colour")).toHaveAttribute("aria-pressed", "false");

    await user.click(form.button("No colour"));
    expect(form.drawer).toHaveTextContent("Colour · none");
  });

  it("asks before closing once something is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "H");
    await user.click(form.button("Close"));

    expect(within(form.drawer).getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard your changes?",
    );
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it("closes at once when nothing is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.click(form.button("Close"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });
});

describe("Add customer: the disabled customers", () => {
  it("lists them under the form, each with Enable", async () => {
    mockApi({
      listed: [...LISTED, { id: 5, name: "Initech", enabled: false, color: null }],
    });
    const form = await renderForm();

    const list = form.disabledList();
    expect(list).not.toBeNull();
    expect(list).toHaveTextContent("Disabled customers");
    expect(list).toHaveTextContent(DISABLED_CUSTOMERS_NOTE);
    const rows = within(list!).getAllByRole("listitem", { hidden: true });
    expect(rows.map((row) => row.textContent)).toEqual(["OldEnable", "InitechEnable"]);
    expect(within(rows[1]).getByRole("button", { hidden: true })).toHaveAccessibleName(
      "Enable Initech",
    );
  });

  it("starts each row with the customer's colour dot, none without a colour", async () => {
    mockApi({
      listed: [...LISTED, { id: 5, name: "Initech", enabled: false, color: null }],
    });
    const form = await renderForm();

    const rows = within(form.disabledList()!).getAllByRole("listitem", { hidden: true });
    const dot = rows[0].querySelector("[data-dot]");
    expect(rows[0].firstElementChild).toBe(dot); // first in the row, before the name
    expect(dot).toHaveStyle({ backgroundColor: "#fb7185" });
    expect(dot).toHaveAttribute("aria-hidden", "true");
    expect(rows[1].querySelector("[data-dot]")).toBeNull();
  });

  it("enables one with a request id, notifies and closes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.click(form.button("Enable Old"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/customers/3/enable",
        body: { request_id: expect.any(String) },
      },
    ]);
    expect(notifications.map((n) => n.text)).toEqual([
      "Old enabled again · your tracker connection restarts",
    ]);
  });

  it("enables one though something is typed into the form", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();
    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");

    await user.click(form.button("Enable Old"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes().map((call) => call.path)).toEqual(["/api/customers/3/enable"]);
  });

  it("is left out when there are none", async () => {
    mockApi({ listed: LISTED.filter((c) => c.enabled) });
    const form = await renderForm();

    expect(form.disabledList()).toBeNull();
    expect(form.drawer).not.toHaveTextContent("Disabled customers");
  });

  it("is left out when updating", async () => {
    mockApi();
    const form = await renderForm(ACME);

    expect(form.disabledList()).toBeNull();
    expect(form.queryButton("Enable Old")).not.toBeInTheDocument();
  });
});

describe("Update customer", () => {
  it("shows its settings, its rate in its currency, and Save waits for a change", async () => {
    mockApi();
    const form = await renderForm(ACME);

    expect(form.drawer).toHaveTextContent("Acme");
    expect(form.button("Sky")).toHaveAttribute("aria-pressed", "true");
    expect(form.drawer).toHaveTextContent("Colour · Sky");
    expect(form.expected().value).toBe("40");
    expect(form.drawer).toHaveTextContent("1 100");
    expect(form.drawer).toHaveTextContent("SEK/h");
    expect(within(form.drawer).queryByRole("spinbutton", { name: "Rate (SEK/h)", hidden: true }))
      .toBeNull();
    expect(form.trackerToggle()).toHaveAttribute("aria-expanded", "true");
    expect(form.trackerToggle()).toHaveTextContent("DevOps · Board · Web · +1");
    expect(form.button("Save")).toBeDisabled();
  });

  it("shows another currency as it is, with the tracker folded away", async () => {
    mockApi();
    const form = await renderForm(GLOBEX);

    expect(form.drawer).toHaveTextContent("1 250");
    expect(form.drawer).toHaveTextContent("EUR/h");
    expect(form.trackerToggle()).toHaveAttribute("aria-expanded", "false");
    expect(form.trackerToggle()).toHaveTextContent("None");
  });

  it("updates the colour, everything else as it was", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("Teal"));
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/customers/1",
        body: {
          name: "Acme",
          color: "#2dd4bf",
          expected_work_pct: 40,
          tracker: "Board",
          tracker_project: "Web",
          extra_tracker_projects: ["Shared"],
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([{ text: "Acme updated", intent: "success", sticky: false }]);
  });

  it("leaves the colour out until one is picked, so the stored one stays", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.type(form.name(), " AB");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/customers/1",
        body: {
          name: "Acme AB",
          expected_work_pct: 40,
          tracker: "Board",
          tracker_project: "Web",
          extra_tracker_projects: ["Shared"],
          request_id: expect.any(String),
        },
      },
    ]);
  });

  it("saves a customer whose expected work is above 100", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(UMBRELLA);

    expect(form.expected().value).toBe("120");
    expect(form.drawer).not.toHaveTextContent(BAD_EXPECTED);
    await user.type(form.name(), " Corp");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ name: "Umbrella Corp", expected_work_pct: 120 });
  });

  it("counts tracker projects as the server stores them: untidy ones are no change", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(UMBRELLA);

    // " Web " is Web, and Shared twice (and Web among the more) is Shared once.
    expect(form.button("Save")).toBeDisabled();
    await user.click(form.button("Teal"));
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({
      color: "#2dd4bf",
      tracker: "Board",
      tracker_project: "Web",
      extra_tracker_projects: ["Shared"],
    });
  });

  it("is unchanged again when its colour is picked back", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("Teal"));
    expect(form.button("Save")).toBeEnabled();
    await user.click(form.button("Sky"));

    expect(form.button("Save")).toBeDisabled();
  });

  it("changes the tracker project and says the tracker connection restarts", async () => {
    const user = userEvent.setup();
    mockApi({
      update: (body) => json({ id: 1, name: body.name, enabled: true, tracker_restarts: true }),
    });
    const form = await renderForm(ACME);

    await user.click(form.project());
    await user.click(await screen.findByRole("option", { name: "Infra", hidden: true }));
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({
      tracker: "Board",
      tracker_project: "Infra",
      extra_tracker_projects: ["Shared"],
    });
    expect(notifications.map((n) => n.text)).toEqual([
      "Acme updated · your tracker connection restarts",
    ]);
  });

  it("removes and adds more tracker projects", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("Remove Shared"));
    await user.type(
      form.more().getByRole("combobox", { name: "Add a tracker project", hidden: true }),
      "Infra",
    );
    await user.click(form.more().getByRole("button", { name: "Add", hidden: true }));
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ tracker_project: "Web", extra_tracker_projects: ["Infra"] });
  });

  it("clears the colour and the expected work", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("No colour"));
    await user.clear(form.expected());
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ color: null, expected_work_pct: null });
  });

  it.each([
    ["Globex", "Another customer is named Globex."],
    ["Old", "A disabled customer is named Old."],
  ])("refuses another customer's name, %s", async (taken, message) => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.clear(form.name());
    await user.type(form.name(), taken);

    expect(form.drawer).toHaveTextContent(message);
    expect(form.name()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Save")).toBeDisabled();
    expect(form.queryButton(`Enable ${taken}`)).not.toBeInTheDocument();
  });

  it("keeps the form open with the server's refusal of a name", async () => {
    const user = userEvent.setup();
    mockApi({ update: () => json({ detail: "Another customer is named Initech." }, 409) });
    const form = await renderForm(ACME);

    await user.clear(form.name());
    await user.type(form.name(), "Initech");
    await user.click(form.button("Save"));

    expect(
      await within(form.drawer).findByText("Another customer is named Initech."),
    ).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
  });
});

describe("Update customer: the rate", () => {
  /** Opens Change rate and types `rate` from `from`; waits for its preview. */
  async function changeRate(
    form: Awaited<ReturnType<typeof renderForm>>,
    user: ReturnType<typeof userEvent.setup>,
    rate: string,
    from: string,
  ) {
    await user.click(form.button("Change rate"));
    await user.clear(form.newRate());
    await user.type(form.newRate(), rate);
    fireEvent.change(within(form.drawer).getByLabelText("From"), { target: { value: from } });
  }

  it("shows the rate in force since its day over the rate history", async () => {
    mockApi();
    const form = await renderForm(ACME);

    expect(form.drawer).toHaveTextContent("1 100 SEK/h");
    expect(form.drawer).toHaveTextContent("since 1 Jun 2026");
    expect(within(form.drawer).getByRole("table", { name: "Rate history", hidden: true }))
      .toHaveTextContent("1 Jan 202531 May 2026");
    expect(form.button("Remove the rate change on 1 Jun 2026")).toBeEnabled();
    expect(previews()).toEqual([]);
  });

  it("starts Change rate from the rate in force today: nothing changes, Save waits", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("Change rate"));

    expect(form.newRate()).toHaveValue(1100);
    expect(within(form.drawer).getByLabelText("From")).toHaveValue(today());
    await waitFor(() => expect(form.status()).toHaveTextContent(NO_CHANGE));
    expect(form.button("Save")).toBeDisabled();
  });

  it("asks the preview once the typing pauses and says what saving re-prices", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await changeRate(form, user, "1200", "2026-07-01");

    await waitFor(() =>
      expect(form.status()).toHaveTextContent(
        "Saving re-prices 2 entries (1 Jul 2026 – 15 Jul 2026): +350 SEK.",
      ),
    );
    expect(within(form.drawer).getByRole("table", { name: HISTORY_AFTER, hidden: true }))
      .toHaveTextContent("1 Jul 2026NEWongoing1 200 SEK/h");
    // Asked of the typed rate, not of each keystroke on the way.
    const wages = previews().map((body) => body.wage);
    expect(wages).toContain(1200);
    expect(wages).not.toContain(1);
    expect(wages).not.toContain(12);
    expect(wages).not.toContain(120);
    expect(form.button("Save")).toBeEnabled();
  });

  it("asks before saving a rate that re-prices entries, then saves it with the rest", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await user.click(form.button("Teal"));
    await changeRate(form, user, "1200", "2026-07-01");
    await waitFor(() => expect(form.status()).toHaveTextContent("+350 SEK"));

    await user.click(form.button("Save"));

    const question = form.question();
    expect(question).toHaveAccessibleName("Change the hourly rate of Acme?");
    expect(question).toHaveTextContent("New rate1 200 SEK/h from 1 Jul 2026");
    expect(question).toHaveTextContent("Re-priced2 entries, 1 Jul 2026 – 15 Jul 2026");
    expect(question).toHaveTextContent("Change+350 SEK");
    expect(question).toHaveTextContent(INVOICED_NOTE);
    expect(writes()).toEqual([]);
    expect(form.newRate()).toBeDisabled(); // the form waits for the answer

    await user.click(within(question).getByRole("button", { name: "Change rate", hidden: true }));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/customers/1",
        body: {
          name: "Acme",
          color: "#2dd4bf",
          expected_work_pct: 40,
          tracker: "Board",
          tracker_project: "Web",
          extra_tracker_projects: ["Shared"],
          rate: { wage: 1200, valid_from: "2026-07-01" },
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([
      { text: "Acme updated · 2 entries re-priced", intent: "success", sticky: false },
    ]);
  });

  it("saves nothing when the question is cancelled", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await changeRate(form, user, "1200", "2026-07-01");
    await waitFor(() => expect(form.status()).toHaveTextContent("+350 SEK"));

    await user.click(form.button("Save"));
    await user.click(within(form.question()).getByRole("button", { name: "Cancel", hidden: true }));

    expect(form.queryQuestion()).toBeNull();
    expect(writes()).toEqual([]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.button("Save")).toBeEnabled();
    expect(form.newRate()).toBeEnabled();
  });

  it("saves a rate that re-prices nothing without asking", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await changeRate(form, user, "1150", today());
    await waitFor(() => expect(form.status()).toHaveTextContent(NOTHING_REPRICED));

    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ rate: { wage: 1150, valid_from: today() } });
    expect(notifications.map((n) => n.text)).toEqual(["Acme updated"]);
  });

  it("Keep the rate saves the rest without a rate", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await changeRate(form, user, "1200", "2026-07-01");
    await user.click(form.button("Keep the rate"));
    await user.click(form.button("Teal"));

    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).not.toHaveProperty("rate");
  });

  it("waits for a rate and a day that are ones", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await user.click(form.button("Teal")); // something to save
    await changeRate(form, user, "1200", "2026-07-01");

    fireEvent.change(form.newRate(), { target: { value: "-5" } });
    expect(form.drawer).toHaveTextContent(BAD_RATE);
    expect(form.button("Save")).toBeDisabled();

    fireEvent.change(form.newRate(), { target: { value: "1200" } });
    fireEvent.change(within(form.drawer).getByLabelText("From"), { target: { value: "" } });
    expect(form.drawer).toHaveTextContent(BAD_FROM);
    expect(form.button("Save")).toBeDisabled();
  });

  it("asks before closing once a new rate is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);
    await changeRate(form, user, "1200", "2026-07-01");

    await user.click(form.button("Close"));

    expect(form.question()).toHaveAccessibleName("Discard your changes?");
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it("removes a change after asking, at once, and stays open", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(ACME);

    await user.click(form.button("Remove the rate change on 1 Jun 2026"));
    await waitFor(() => expect(form.question()).toHaveTextContent("the earlier rate"));
    expect(previews()).toEqual([{ wage: 1000, valid_from: "2026-06-01" }]);
    await user.click(within(form.question()).getByRole("button", { name: "Remove", hidden: true }));

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toEqual([
        "Rate change on 1 Jun 2026 removed · 3 entries re-priced",
      ]),
    );
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/customers/1/rates/remove",
        body: { valid_from: "2026-06-01", request_id: expect.any(String) },
      },
    ]);
    expect(form.onClose).not.toHaveBeenCalled();
    // Its rates load again.
    await waitFor(() =>
      expect(calls.filter((call) => call.path === "/api/customers/1")).toHaveLength(2),
    );
  });
});

/**
 * The customer form in the shell's FormHost, opened as its card's menu would,
 * so the TRACKER section's Trackers drawer opens in its place and comes back.
 */
async function renderHosted(customer?: TimeCustomer) {
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <FormHost>
          <FormOpener span="Week" range={{ start: "2026-03-02", end: "2026-03-08" }}>
            {(openForm) => (
              <button type="button" onClick={() => openForm({ kind: "customer", customer })}>
                Open the customer form
              </button>
            )}
          </FormOpener>
        </FormHost>
      </QueryClientProvider>
    </FluentProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Open the customer form" }));
  return openedCustomerForm(customer);
}

/** The customer form open now, once loaded (an add: today's date; an update: its name). */
async function openedCustomerForm(customer?: TimeCustomer) {
  const drawer = await findOverlay(customer ? "Update customer" : "Add customer");
  const q = within(drawer);
  const form = {
    drawer,
    name: () => q.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement,
    rate: () => q.getByRole("spinbutton", { name: "Rate (SEK/h)", hidden: true }),
    from: () => q.getByLabelText("From") as HTMLInputElement,
    tracker: () => q.getByRole("combobox", { name: "Tracker", hidden: true }) as HTMLSelectElement,
    trackerToggle: () => q.getByRole("button", { name: /^Tracker/, hidden: true }),
    project: () => q.getByRole("combobox", { name: "Tracker project", hidden: true }),
    /** The more tracker projects' chips, as their text. */
    chips: () =>
      within(q.getByRole("group", { name: "More tracker projects", hidden: true }))
        .getAllByRole("listitem", { hidden: true })
        .map((chip) => chip.textContent),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    question: () => q.queryByRole("alertdialog", { hidden: true }),
    /** The footer's Add or Save (a picked tracker's projects have an Add of their own). */
    submit: () => drawer.querySelector<HTMLButtonElement>('button[type="submit"]')!,
  };
  if (customer) await waitFor(() => expect(form.name().value).not.toBe(""));
  else await waitFor(() => expect(form.from().value).not.toBe(""));
  return form;
}

/** A drawer open now, by its title, with its buttons and fields. */
async function opened(title: string) {
  const drawer = await findOverlay(title);
  const q = within(drawer);
  return {
    drawer,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    row: (name: string) => q.findByRole("button", { name, hidden: true }),
    field: (label: string) => q.getByLabelText(label) as HTMLInputElement,
    question: () => q.getByRole("alertdialog", { hidden: true }),
  };
}

/** Add tracker's form filled in for an Azure DevOps tracker, then added. */
async function addDevOps(user: ReturnType<typeof userEvent.setup>, name: string) {
  const form = await opened("Add tracker");
  await user.type(form.field("Name"), name);
  await user.type(form.field("Organisation"), "hooli");
  await user.type(form.field("Personal access token"), "made-up-token");
  await user.click(form.button("Add"));
}

describe("the customer form's Trackers drawer", () => {
  it("Manage trackers opens the Trackers list; its back arrow returns with the edits kept", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted(ACME);

    await user.clear(form.name());
    await user.type(form.name(), "Acme AB");
    await user.click(form.button(MANAGE_TRACKERS));
    const list = await opened(LIST_TITLE);
    expect(await list.row("Board")).toBeInTheDocument();
    await user.click(list.button(BACK_TO_UPDATE_CUSTOMER));

    const again = await openedCustomerForm(ACME);
    expect(again.name()).toHaveValue("Acme AB");
    expect(again.trackerToggle()).toHaveAttribute("aria-expanded", "true");
    expect(again.tracker()).toHaveValue("Board");
    await waitFor(() => expect(again.submit()).toBeEnabled());
    expect(writes()).toEqual([]);
  });

  it("with no trackers, Add a tracker adds one that comes back picked, the customer not saved yet", async () => {
    const user = userEvent.setup();
    mockApi({ trackers: [] });
    const form = await renderHosted();

    await user.type(form.name(), "Hooli");
    await user.type(form.rate(), "950");
    await user.click(form.trackerToggle());
    expect(form.drawer).toHaveTextContent(NO_TRACKERS);
    await user.click(form.button(ADD_A_TRACKER));
    expect((await opened("Add tracker")).button(BACK_TO_ADD_CUSTOMER)).toBeInTheDocument();
    await addDevOps(user, "Hooli DevOps");

    const again = await openedCustomerForm();
    expect(again.name()).toHaveValue("Hooli");
    expect(again.rate()).toHaveValue(950);
    await waitFor(() => expect(again.tracker()).toHaveValue("Hooli DevOps"));
    expect(again.trackerToggle()).toHaveTextContent("DevOps · Hooli DevOps");
    expect(notifications.map((n) => n.text)).toEqual([
      "Hooli DevOps added and picked for this customer · your tracker connection restarts",
    ]);
    // The tracker is saved; the customer waits for Add.
    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/trackers"]);

    expect(again.submit()).toHaveTextContent("Add");
    await user.click(again.submit());
    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes()[1]).toMatchObject({
      method: "POST",
      path: "/api/customers",
      body: { name: "Hooli", tracker: "Hooli DevOps", tracker_project: null },
    });
  });

  it("a tracker added from its list is picked for a customer without one, back through the list", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted();

    await user.type(form.name(), "Hooli");
    await user.click(form.trackerToggle());
    await user.click(form.button(MANAGE_TRACKERS));
    await user.click((await opened(LIST_TITLE)).button(ADD_TRACKER));
    expect((await opened("Add tracker")).button(BACK_TO_TRACKERS)).toBeInTheDocument();
    await addDevOps(user, "Hooli DevOps");

    const list = await opened(LIST_TITLE);
    expect(await list.row("Hooli DevOps")).toBeInTheDocument(); // the list loaded again
    await user.click(list.button(BACK_TO_ADD_CUSTOMER));
    const again = await openedCustomerForm();
    expect(again.name()).toHaveValue("Hooli");
    await waitFor(() => expect(again.tracker()).toHaveValue("Hooli DevOps"));
  });

  it("a tracker added for a customer with one leaves its tracker, projects and edits as they were", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted(ACME);
    await waitFor(() => expect(form.project()).toHaveValue("Web"));

    await user.click(form.button(MANAGE_TRACKERS));
    await user.click((await opened(LIST_TITLE)).button(ADD_TRACKER));
    await addDevOps(user, "Hooli DevOps");
    const list = await opened(LIST_TITLE);
    expect(await list.row("Hooli DevOps")).toBeInTheDocument();
    // Not picked, so the notification does not say so.
    expect(notifications.map((n) => n.text)).toEqual([
      "Hooli DevOps added · your tracker connection restarts",
    ]);
    await user.click(list.button(BACK_TO_UPDATE_CUSTOMER));

    const again = await openedCustomerForm(ACME);
    await waitFor(() => expect(again.tracker()).toHaveValue("Board"));
    expect(again.project()).toHaveValue("Web");
    expect(again.chips()).toEqual(["Shared"]);
    // Still unchanged: Save waits, and ✕ closes at once without asking.
    expect(again.submit()).toBeDisabled();
    await user.click(again.button("Close"));
    expect(again.question()).toBeNull();
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/trackers"]);
  });

  it("a tracker added while one is chosen in the form leaves it chosen, the form still changed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted();
    await user.type(form.name(), "Hooli");
    await user.click(form.trackerToggle());
    await user.selectOptions(form.tracker(), "Jira");

    await user.click(form.button(MANAGE_TRACKERS));
    await user.click((await opened(LIST_TITLE)).button(ADD_TRACKER));
    await addDevOps(user, "Hooli DevOps");
    const list = await opened(LIST_TITLE);
    expect(await list.row("Hooli DevOps")).toBeInTheDocument();
    await user.click(list.button(BACK_TO_ADD_CUSTOMER));

    const again = await openedCustomerForm();
    expect(again.name()).toHaveValue("Hooli");
    await waitFor(() => expect(again.tracker()).toHaveValue("Jira"));
    expect(again.trackerToggle()).toHaveTextContent("Jira · Jira");
    // Changed as before: closing asks first.
    await user.click(again.button("Close"));
    expect(again.question()).toHaveAccessibleName("Discard your changes?");
    expect(writes().map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/trackers"]);
  });

  it("a renamed tracker stays picked under its new name; a deleted one is picked no more", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted();

    await user.click(form.trackerToggle());
    await user.selectOptions(form.tracker(), "Jira");
    await user.click(form.button(MANAGE_TRACKERS));
    await user.click(await (await opened(LIST_TITLE)).row("Jira"));
    const update = await opened("Update tracker");
    await user.clear(update.field("Name"));
    await user.type(update.field("Name"), "Acme Jira");
    await user.click(update.button("Save"));

    let list = await opened(LIST_TITLE);
    expect(await list.row("Acme Jira")).toBeInTheDocument();
    await user.click(list.button(BACK_TO_ADD_CUSTOMER));
    let again = await openedCustomerForm();
    await waitFor(() => expect(again.tracker()).toHaveValue("Acme Jira"));

    await user.click(again.button(MANAGE_TRACKERS));
    await user.click(await (await opened(LIST_TITLE)).row("Acme Jira"));
    const remove = await opened("Update tracker");
    await user.click(remove.button("Delete"));
    await user.click(within(remove.question()).getByRole("button", { name: "Delete", hidden: true }));

    list = await opened(LIST_TITLE);
    await waitFor(() => expect(within(list.drawer).queryByText("Acme Jira")).toBeNull());
    await user.click(list.button(BACK_TO_ADD_CUSTOMER));
    again = await openedCustomerForm();
    expect(again.tracker()).toHaveValue("");
    expect(again.trackerToggle()).toHaveTextContent("TrackerNone");
  });

  it("closing the drawer while the customer form has unsaved edits asks first", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderHosted(ACME);

    await user.type(form.name(), " AB");
    await user.click(form.button(MANAGE_TRACKERS));
    const list = await opened(LIST_TITLE);
    await user.click(list.button("Close"));

    expect(list.question()).toHaveAccessibleName("Discard your changes?");
    await user.click(list.button("Discard"));
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
  });
});
