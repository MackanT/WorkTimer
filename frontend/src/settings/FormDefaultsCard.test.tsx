import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { CONNECTING_POLL_MS } from "../api/polling";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  BRANCH_HELP,
  BRANCH_PLACEHOLDER,
  FormDefaultsCard,
  INTRO,
  NO_DEFAULT,
  NO_TRACKERS,
  NOT_SAVED,
  SAVE,
  TITLE,
  UNDO,
} from "./FormDefaultsCard";

type Settings = components["schemas"]["FormDefaultsSettings"];
type Tracker = components["schemas"]["FormDefaultsTracker"];
type Defaults = components["schemas"]["FormDefaults"];

const PATH = "/api/settings/work-items/form-defaults";
const DEMO = "Demo board";
const JIRA = "Jira board";
const SOURCES = ["Teams", "Email", "Call", "In person", "Other"];
const AGILE_STATES = ["New", "Active", "Resolved", "Closed", "Removed"];
const AGILE_COLUMNS = ["New", "Active", "Resolved", "Closed"];
const TASK_STATES = ["New", "Active", "Closed", "Removed"];
const JIRA_STATES = ["To Do", "In Progress", "Done"];

/** Every field's label, in the card's order, on a tracker with a column and branches. */
const LABELS = [
  "Tracker",
  "Work item type",
  "State",
  "Priority",
  "Initial board column",
  "Source",
  "Contact person",
  "Branch name template",
];

function defaults(values: Partial<Defaults> = {}): Defaults {
  return {
    state: null,
    priority: null,
    column: null,
    source: null,
    contact_person: null,
    branch_template: null,
    ...values,
  };
}

/** The user's trackers as the API answers them: an Azure-like one and a Jira. */
function trackers(): Tracker[] {
  return [
    {
      tracker: DEMO,
      kind: "devops",
      board_column: true,
      branches: true,
      status_is_column: false,
      types: [
        {
          type: "*",
          label: "All types",
          states: AGILE_STATES,
          columns: AGILE_COLUMNS,
          defaults: defaults({ priority: 3, source: "Email" }),
        },
        {
          type: "User Story",
          label: "User Story",
          states: AGILE_STATES,
          columns: AGILE_COLUMNS,
          defaults: defaults({
            state: "Active",
            column: "Resolved",
            contact_person: "Kim Contact",
            branch_template: "feat/{{id}}-{{title}}",
          }),
        },
        // The task level: no columns to start in.
        { type: "Task", label: "Task", states: TASK_STATES, columns: [], defaults: defaults() },
      ],
    },
    {
      tracker: JIRA,
      kind: "jira",
      board_column: false,
      branches: false,
      status_is_column: true,
      types: [
        { type: "*", label: "All types", states: JIRA_STATES, columns: [], defaults: defaults() },
        {
          type: "Story",
          label: "Story",
          states: JIRA_STATES,
          columns: [],
          defaults: defaults({ state: "To Do" }),
        },
      ],
    },
  ];
}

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
/** The server's tracker_defaults.yml as GET answers it: a test may change it behind the card. */
let stored: Settings;

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

interface Answers {
  /** The settings as GET answers them, before any save (else trackers() on "ready"). */
  settings?: () => Settings;
  /** A save's answer, instead of saving what it sends. */
  write?: (call: Call) => Response | undefined;
  /** A GET's answer, instead of the settings as stored: held back, for one. */
  read?: (settings: Settings) => Promise<Response> | undefined;
}

/** The settings with one tracker + type's stored defaults changed: another tab's save. */
function storedWith(tracker: string, type: string, changes: Partial<Defaults>): Settings {
  return {
    ...stored,
    trackers: stored.trackers.map((one) =>
      one.tracker !== tracker
        ? one
        : {
            ...one,
            types: one.types.map((it) =>
              it.type === type ? { ...it, defaults: { ...it.defaults, ...changes } } : it,
            ),
          },
    ),
  };
}

/**
 * The API, as the server keeps the defaults: each save changes only the
 * fields it sends of its tracker + type's entry (a field left out keeps what
 * is stored; null or "" clears it; a column sent for Jira, or a branch
 * template for a tracker without branches, is cleared) and answers the whole
 * entry, and every GET answers them as saved. The store outlives a render, as
 * the user's file does.
 */
function mockApi(answers: Answers = {}) {
  calls = [];
  stored = answers.settings
    ? answers.settings()
    : { state: "ready", sources: SOURCES, trackers: trackers() };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const call = { method, path, body };
      calls.push(call);
      if (path !== PATH) return json({ detail: "Not found" }, 404);
      if (method === "GET") return (await answers.read?.(stored)) ?? json(stored);
      const refused = answers.write?.(call);
      if (refused) return refused;
      const tracker = stored.trackers.find((one) => one.tracker === body.tracker)!;
      const before = tracker.types.find((it) => it.type === body.type)!.defaults;
      const text = (value: unknown) =>
        typeof value === "string" && value.trim() !== "" ? value.trim() : null;
      // Each field sent, else as stored.
      const sent = <K extends keyof Defaults>(key: K, value: () => Defaults[K]): Defaults[K] =>
        key in body ? value() : before[key];
      const saved = defaults({
        state: sent("state", () => text(body.state)),
        priority: sent("priority", () => body.priority ?? null),
        column: sent("column", () => (tracker.board_column ? text(body.column) : null)),
        source: sent("source", () => text(body.source)),
        contact_person: sent("contact_person", () => text(body.contact_person)),
        branch_template: sent("branch_template", () =>
          tracker.branches ? text(body.branch_template) : null,
        ),
      });
      stored = storedWith(tracker.tracker, body.type, saved);
      return json(saved);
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

/** The card on a page of its own, as a reload gives it: a new query cache (`client`). */
function renderCard(client: QueryClient = createQueryClient()) {
  return render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>
        <FormDefaultsCard />
      </QueryClientProvider>
    </FluentProvider>,
  );
}

function card(): HTMLElement {
  return screen.getByRole("region", { name: TITLE });
}

/** The card, its trackers loaded. */
async function renderLoaded(client?: QueryClient) {
  const view = renderCard(client);
  await within(card()).findByRole("combobox", { name: "Tracker" });
  return view;
}

/** A select (a native one), by its label. */
function select(name: string): HTMLSelectElement {
  const found = within(card()).getByRole("combobox", { name });
  expect(found.tagName).toBe("SELECT");
  return found as HTMLSelectElement;
}

/** A field with choices that takes anything typed (Fluent's Combobox's input). */
function freeField(name: string): HTMLInputElement {
  const found = within(card()).getByRole("combobox", { name });
  expect(found.tagName).toBe("INPUT");
  return found as HTMLInputElement;
}

function textbox(name: string): HTMLInputElement {
  return within(card()).getByRole("textbox", { name }) as HTMLInputElement;
}

function button(name: string): HTMLElement {
  return within(card()).getByRole("button", { name });
}

/** The fields' labels, in order. */
function labels(): string[] {
  return [...card().querySelectorAll("label.fui-Field__label")].map(
    (label) => label.textContent ?? "",
  );
}

/** The texts a select offers, in order. */
function optionTexts(field: HTMLSelectElement): string[] {
  return [...field.options].map((option) => option.textContent ?? "");
}

/** A free-entry field's list, opened (the native selects' options are options too). */
async function openList(user: ReturnType<typeof userEvent.setup>, field: HTMLElement) {
  await user.click(field);
  await waitFor(() => expect(field).toHaveAttribute("aria-expanded", "true"));
  return within(document.getElementById(field.getAttribute("aria-controls") ?? "")!);
}

/** The options a free-entry field's list shows. */
async function listed(user: ReturnType<typeof userEvent.setup>, field: HTMLElement) {
  const list = await openList(user, field);
  const names = list.getAllByRole("option").map((option) => option.textContent ?? "");
  await user.keyboard("{Escape}");
  return names;
}

/** Types `text` in place of a free-entry field's value. */
async function typeInto(
  user: ReturnType<typeof userEvent.setup>,
  field: HTMLInputElement,
  text: string,
) {
  await user.clear(field);
  await user.type(field, text);
  await user.keyboard("{Escape}");
}

/** Picks `option` from a free-entry field's list. */
async function pick(user: ReturnType<typeof userEvent.setup>, field: HTMLElement, option: string) {
  const list = await openList(user, field);
  await user.click(list.getByRole("option", { name: option }));
}

/** The state field's label: "Status" where the tracker's status is its board column. */
function stateLabel(): "State" | "Status" {
  return within(card()).queryByRole("combobox", { name: "Status" }) ? "Status" : "State";
}

/** What each field shows, by label. */
function shown(): Record<string, string> {
  const values: Record<string, string> = {
    [stateLabel()]: freeField(stateLabel()).value,
    Priority: select("Priority").value,
    Source: freeField("Source").value,
    "Contact person": textbox("Contact person").value,
  };
  if (within(card()).queryByRole("combobox", { name: "Initial board column" })) {
    values["Initial board column"] = select("Initial board column").value;
  }
  if (within(card()).queryByRole("textbox", { name: "Branch name template" })) {
    values["Branch name template"] = textbox("Branch name template").value;
  }
  return values;
}

describe("the card", () => {
  it("opens on the first tracker and All types, with their defaults as stored", async () => {
    mockApi();
    await renderLoaded();

    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
    expect(card()).toHaveTextContent(INTRO);
    expect(labels()).toEqual(LABELS);
    expect(select("Tracker")).toHaveValue(DEMO);
    expect(optionTexts(select("Tracker"))).toEqual([DEMO, JIRA]);
    expect(select("Work item type")).toHaveValue("*");
    expect(optionTexts(select("Work item type"))).toEqual(["All types", "User Story", "Task"]);
    expect(shown()).toEqual({
      State: "",
      Priority: "3",
      "Initial board column": "",
      Source: "Email",
      "Contact person": "",
      "Branch name template": "",
    });
    // Each field can be left without a default.
    expect(freeField("State")).toHaveAttribute("placeholder", NO_DEFAULT);
    expect(textbox("Contact person")).toHaveAttribute("placeholder", NO_DEFAULT);
    expect(textbox("Branch name template")).toHaveAttribute("placeholder", BRANCH_PLACEHOLDER);
    expect(textbox("Branch name template")).toHaveAccessibleDescription(BRANCH_HELP);
    expect(optionTexts(select("Priority"))).toEqual([
      NO_DEFAULT,
      "1 · Critical",
      "2 · High",
      "3 · Medium",
      "4 · Low",
    ]);
    // Nothing changed yet.
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
    expect(card()).not.toHaveTextContent(NOT_SAVED);
    expect(calls).toEqual([{ method: "GET", path: PATH, body: undefined }]);
  });

  it("shows a type's own defaults, and its states and columns to choose from", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select("Work item type"), "User Story");

    expect(shown()).toEqual({
      State: "Active",
      Priority: "",
      "Initial board column": "Resolved",
      Source: "",
      "Contact person": "Kim Contact",
      "Branch name template": "feat/{{id}}-{{title}}",
    });
    expect(optionTexts(select("Initial board column"))).toEqual([NO_DEFAULT, ...AGILE_COLUMNS]);
    expect(await listed(user, freeField("State"))).toEqual([NO_DEFAULT, ...AGILE_STATES]);
    expect(await listed(user, freeField("Source"))).toEqual([NO_DEFAULT, ...SOURCES]);
  });

  it("hides Initial board column where the type has none, and on Jira the branch template too", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    // The task level: no column to start in.
    await user.selectOptions(select("Work item type"), "Task");
    expect(labels()).toEqual(LABELS.filter((label) => label !== "Initial board column"));

    // Jira: its status is its column, and it makes no branches. Back on All types.
    await user.selectOptions(select("Tracker"), JIRA);
    expect(select("Work item type")).toHaveValue("*");
    expect(optionTexts(select("Work item type"))).toEqual(["All types", "Story"]);
    expect(labels()).toEqual([
      "Tracker",
      "Work item type",
      "Status",
      "Priority",
      "Source",
      "Contact person",
    ]);
    await user.selectOptions(select("Work item type"), "Story");
    expect(shown()).toEqual({ Status: "To Do", Priority: "", Source: "", "Contact person": "" });
  });

  it("says Status for State where the tracker's status is its board column, as the add form", async () => {
    const user = userEvent.setup();
    // The flag decides, not the kind: the Demo Helpdesk is a Demo tracker, its status its column.
    const settings = () => {
      const listed = trackers();
      listed[0].status_is_column = true;
      return { state: "ready" as const, sources: SOURCES, trackers: listed };
    };
    mockApi({ settings });
    await renderLoaded();

    expect(labels()).toEqual(LABELS.map((label) => (label === "State" ? "Status" : label)));
    expect(within(card()).queryByRole("combobox", { name: "State" })).toBeNull();
    expect(freeField("Status")).toHaveAttribute("placeholder", NO_DEFAULT);
    await pick(user, freeField("Status"), "Active");
    expect(freeField("Status")).toHaveValue("Active");
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (All types)"]));
    expect(writes().map((call) => call.body)).toEqual([
      { tracker: DEMO, type: "*", state: "Active" },
    ]);
    expect(stateLabel()).toBe("Status");
  });

  it("says so without a tracker", async () => {
    mockApi({ settings: () => ({ state: "none", sources: SOURCES, trackers: [] }) });
    renderCard();

    expect(await within(card()).findByText(NO_TRACKERS)).toBeInTheDocument();
    expect(within(card()).queryByRole("combobox")).toBeNull();
    expect(within(card()).queryByRole("button")).toBeNull();
  });

  it("says it loads, and shows the API's error when the defaults do not load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => json({ detail: "Not found" }, 404)),
    );
    renderCard();

    expect(within(card()).getByText("Loading…")).toBeInTheDocument();
    expect(await within(card()).findByText("Not found")).toBeInTheDocument();
    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
  });

  it("shows nothing of its own once signed out: the banner says it", async () => {
    mockApi();
    markSignedOut();
    renderCard();

    await waitFor(() => expect(within(card()).queryByText("Loading…")).toBeNull());
    expect(within(card()).queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks again while the trackers connect, and the choices follow", async () => {
    let asked = 0;
    const connecting: Settings = {
      state: "connecting",
      sources: SOURCES,
      trackers: trackers().map((one) => ({
        ...one,
        types: one.types.map((it) => ({ ...it, states: [], columns: [] })),
      })),
    };
    mockApi();
    const ready = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      asked += 1;
      return asked === 1 ? json(connecting) : ready(input, init);
    });
    await renderLoaded();

    // No columns to start in yet.
    expect(labels()).not.toContain("Initial board column");

    expect(
      await within(card()).findByRole(
        "combobox",
        { name: "Initial board column" },
        { timeout: CONNECTING_POLL_MS + 3000 },
      ),
    ).toBeInTheDocument();
    expect(optionTexts(select("Initial board column"))).toEqual([NO_DEFAULT, ...AGILE_COLUMNS]);
    expect(asked).toBe(2); // ready: no more asking
  });

  it("keeps a stored value the choices lack", async () => {
    const user = userEvent.setup();
    const settings = () => {
      const listed = trackers();
      listed[0].types[1].defaults = defaults({ state: "Parked", column: "Gone" });
      return { state: "ready" as const, sources: SOURCES, trackers: listed };
    };
    mockApi({ settings });
    await renderLoaded();

    await user.selectOptions(select("Work item type"), "User Story");

    expect(shown()).toMatchObject({ State: "Parked", "Initial board column": "Gone" });
    expect(optionTexts(select("Initial board column"))).toEqual([
      NO_DEFAULT,
      ...AGILE_COLUMNS,
      "Gone",
    ]);
  });
});

describe("saving", () => {
  it("saves that tracker + type's entry alone, says so, and it is there after a reload", async () => {
    const user = userEvent.setup();
    mockApi();
    const view = await renderLoaded();

    await user.selectOptions(select("Work item type"), "Task");
    await typeInto(user, freeField("State"), "Waiting"); // a state the list doesn't have
    await user.selectOptions(select("Priority"), "1");
    await pick(user, freeField("Source"), "Call");
    await user.type(textbox("Contact person"), "  Pat Visitor ");
    await user.type(textbox("Branch name template"), "task/{{{{id}}");

    expect(card()).toHaveTextContent(NOT_SAVED);
    expect(button(UNDO)).toBeEnabled();
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (Task)"]));
    expect(notifications[0].intent).toBe("success");
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: PATH,
        // Only the fields changed: the task level has no column to start in.
        body: {
          tracker: DEMO,
          type: "Task",
          state: "Waiting",
          priority: 1,
          source: "Call",
          contact_person: "Pat Visitor",
          branch_template: "task/{{id}}",
        },
      },
    ]);
    // As saved: nothing changed any more.
    const saved = {
      State: "Waiting",
      Priority: "1",
      Source: "Call",
      "Contact person": "Pat Visitor",
      "Branch name template": "task/{{id}}",
    };
    expect(shown()).toEqual(saved);
    expect(button(SAVE)).toBeDisabled();
    expect(card()).not.toHaveTextContent(NOT_SAVED);
    // The other entries as they were.
    await user.selectOptions(select("Work item type"), "*");
    expect(shown()).toMatchObject({ State: "", Priority: "3", Source: "Email" });

    // A reload: the card asks again, and the entry is there.
    view.unmount();
    await renderLoaded();
    await user.selectOptions(select("Work item type"), "Task");
    expect(shown()).toEqual(saved);
  });

  it("sends a field emptied as none, and names All types in its toast", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select("Priority"), "");
    await pick(user, freeField("Source"), NO_DEFAULT);
    await user.selectOptions(select("Initial board column"), "Active");
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (All types)"]));
    // Priority and Source emptied, the column picked; the fields left as they were not sent.
    expect(writes().map((call) => call.body)).toEqual([
      { tracker: DEMO, type: "*", priority: null, column: "Active", source: null },
    ]);
    expect(shown()).toMatchObject({ Priority: "", Source: "", "Initial board column": "Active" });
  });

  it("sends Jira's entry without a column or a branch template", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select("Tracker"), JIRA);
    await user.selectOptions(select("Work item type"), "Story");
    await pick(user, freeField("Status"), "Done");
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Jira board (Story)"]));
    expect(writes().map((call) => call.body)).toEqual([
      { tracker: JIRA, type: "Story", state: "Done" },
    ]);
  });

  it("sends only the fields changed: a State another tab saved survives a Priority saved here", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    // Another tab saves a State for Demo board's All types; this card still shows none.
    stored = storedWith(DEMO, "*", { state: "Active" });
    await user.selectOptions(select("Priority"), "1");
    // A field typed into and back to what the card shows is no change: not sent.
    await user.type(textbox("Contact person"), "Kim");
    await user.clear(textbox("Contact person"));
    expect(shown()).toMatchObject({ State: "", Priority: "1", "Contact person": "" });
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (All types)"]));
    expect(writes().map((call) => call.body)).toEqual([{ tracker: DEMO, type: "*", priority: 1 }]);
    // The card shows the entry the answer gives: the other tab's State kept.
    expect(shown()).toEqual({
      State: "Active",
      Priority: "1",
      "Initial board column": "",
      Source: "Email",
      "Contact person": "",
      "Branch name template": "",
    });
    expect(button(SAVE)).toBeDisabled();
  });

  it("shows another tab's values in the fields not edited when the card reads again", async () => {
    const user = userEvent.setup();
    const client = createQueryClient();
    mockApi();
    await renderLoaded(client);

    await user.selectOptions(select("Priority"), "4");
    stored = storedWith(DEMO, "*", { state: "Resolved", priority: 2 });
    await act(() => client.refetchQueries());

    // The stored State shows; the Priority edited stays as edited, and is what Save sends.
    await waitFor(() => expect(freeField("State")).toHaveValue("Resolved"));
    expect(shown()).toMatchObject({ State: "Resolved", Priority: "4", Source: "Email" });
    await user.click(button(SAVE));
    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (All types)"]));
    expect(writes().map((call) => call.body)).toEqual([{ tracker: DEMO, type: "*", priority: 4 }]);
    expect(shown()).toMatchObject({ State: "Resolved", Priority: "4" });
  });

  it("is not undone by a read that was on its way when Save was pressed", async () => {
    const user = userEvent.setup();
    const client = createQueryClient();
    let hold: Promise<void> | null = null;
    mockApi({
      // While held, a GET takes the settings as they are then, and answers once released.
      read: (settings) => {
        if (!hold) return undefined;
        const answer = hold.then(() => json(settings));
        hold = null;
        return answer;
      },
    });
    await renderLoaded(client);

    let release = () => {};
    hold = new Promise<void>((resolve) => (release = resolve));
    // A read on its way (as a tab's focus starts one), with Priority 3.
    void client.refetchQueries();
    await waitFor(() => expect(calls.filter((call) => call.method === "GET")).toHaveLength(2));
    await user.selectOptions(select("Priority"), "1");
    await user.click(button(SAVE));
    await waitFor(() => expect(texts()).toEqual(["Defaults saved for Demo board (All types)"]));
    expect(shown()).toMatchObject({ Priority: "1" });

    // The read from before the save answers Priority 3: the card keeps the saved one.
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(shown()).toMatchObject({ Priority: "1" });
    expect(button(SAVE)).toBeDisabled();
  });

  it("takes spaces around a value as no change", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(textbox("Contact person"), "  ");

    expect(textbox("Contact person")).toHaveValue("  ");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
  });

  it("puts the stored defaults back on Undo changes, and drops edits on another type", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select("Priority"), "4");
    await user.type(textbox("Contact person"), "Kim");
    await user.click(button(UNDO));

    expect(shown()).toMatchObject({ Priority: "3", "Contact person": "" });
    expect(button(SAVE)).toBeDisabled();

    await user.selectOptions(select("Priority"), "4");
    await user.selectOptions(select("Work item type"), "User Story");
    await user.selectOptions(select("Work item type"), "*");
    expect(shown()).toMatchObject({ Priority: "3" });
    expect(button(SAVE)).toBeDisabled();
    expect(writes()).toEqual([]);
  });

  it("keeps the edits and says why when the save is refused", async () => {
    const user = userEvent.setup();
    const refusal =
      "Your tracker_defaults.yml could not be read, so nothing was saved: fix or remove it, " +
      "then save again";
    mockApi({ write: () => json({ detail: refusal }, 409) });
    await renderLoaded();

    await user.selectOptions(select("Priority"), "1");
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual([refusal]));
    expect(notifications[0].intent).toBe("error");
    expect(shown()).toMatchObject({ Priority: "1" });
    expect(button(SAVE)).toBeEnabled();
    expect(card()).toHaveTextContent(NOT_SAVED);
  });
});
