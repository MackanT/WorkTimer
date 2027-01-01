import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { useBoardTabs, useSyncStatus } from "../board/useBoard";
import { CONNECTING_POLL_MS } from "../settings/FormDefaultsCard";
import { PHONE_QUERY } from "../shell/nav";
import { setNotifier, type Notification } from "../shell/notify";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  AddWorkItemForm,
  BASE_BRANCH,
  BRANCH_ID_HINT,
  BRANCH_NAME,
  CONNECTING,
  CREATE_BRANCH,
  CUSTOMER_PLACEHOLDER,
  NO_CUSTOMERS,
  TAGS,
  type AddWorkItemFormProps,
} from "./AddWorkItemForm";
import { CHOOSE_IMAGE, INSERT_IMAGE, PICK_A_CUSTOMER, UPLOADING_IMAGE } from "./DescriptionField";
import { FormHost, FormOpener } from "./FormHost";

type NewWorkItem = components["schemas"]["NewWorkItem"];
type NewWorkItemChoices = components["schemas"]["NewWorkItemChoices"];
type NewWorkItemCustomer = components["schemas"]["NewWorkItemCustomer"];
type NewWorkItemDefaults = components["schemas"]["NewWorkItemDefaults"];
type NewWorkItemTag = components["schemas"]["NewWorkItemTag"];
type GitRepository = components["schemas"]["GitRepository"];
type WorkItemAdded = components["schemas"]["WorkItemAdded"];
type SyncStatus = components["schemas"]["SyncStatus"];

const SHOP = 6;
const HELP = 7;
const ACME = 8;
const TODAY = "2026-12-31";

/** GET /api/work-items/new's customers: the Demo's two, and a Jira one without a colour. */
const CUSTOMERS: NewWorkItemCustomer[] = [
  {
    customer_id: SHOP,
    customer: "Demo Webshop",
    color: "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    projects: ["Webshop", "Data Platform"],
    main_project: "Webshop",
  },
  {
    customer_id: HELP,
    customer: "Demo Helpdesk",
    color: "#a78bfa",
    tracker: "Demo board",
    kind: "demo",
    projects: ["Helpdesk"],
    main_project: "Helpdesk",
  },
  {
    customer_id: ACME,
    customer: "Acme",
    color: null,
    tracker: "Acme Jira",
    kind: "jira",
    projects: [],
    main_project: null,
  },
];

/** The working level's template (config_ui.yml's), {{contact}} by its alias. */
const STORY_TEMPLATE =
  "**Received Date:** {{today}}\n**Source:** {{source}}\n**Contact:** {{contact}}\n\n## Problem\n";
const FEATURE_TEMPLATE = "**Created Date:** {{today}}\n\n## Feature Description\n";

/** The story template filled with `source` and `contact`. */
function story(source = "", contact = ""): string {
  return `**Received Date:** ${TODAY}\n**Source:** ${source}\n**Contact:** ${contact}\n\n## Problem\n`;
}

const FEATURE = `**Created Date:** ${TODAY}\n\n## Feature Description\n`;

const NO_DEFAULTS: NewWorkItemDefaults = {
  state: null,
  priority: null,
  column: null,
  source: null,
  contact_person: null,
  branch_template: null,
};

/** The cached items a new one can go under, by project, on their level (0 the root). */
const ITEMS: Record<string, { id: number; type: string; title: string; level: number }[]> = {
  Webshop: [
    { id: 111, type: "Epic", title: "Search", level: 0 },
    { id: 112, type: "Feature", title: "Search suggestions", level: 1 },
    { id: 113, type: "User Story", title: "Suggest products while typing", level: 2 },
  ],
  "Data Platform": [{ id: 201, type: "Epic", title: "Lakehouse", level: 0 }],
  Acme: [{ id: 10040, type: "Epic", title: "ACME-100 Accounts", level: 0 }],
  Helpdesk: [],
};

/** The user's tags (Settings › Tags), the last with an icon outside the set. */
const USER_TAGS: NewWorkItemTag[] = [
  { name: "Bug", icon: "bug_report", color: "#b71c1c" },
  { name: "Feature", icon: "star", color: "#ffb300" },
  { name: "Customer", icon: "handshake", color: "#1976d2" },
];

/** The Webshop project's first repository (Data Platform has none, as on the Demo). */
const WEBSHOP_REPOSITORY: GitRepository = {
  id: "0000-webshop",
  name: "webshop",
  default_branch: "main",
  branches: ["main", "develop"],
};

/** The form defaults by type (Settings › Work items), any tracker. */
type DefaultsByType = Record<string, Partial<NewWorkItemDefaults>>;

/** A customer's choices for the project and type asked for, as the API resolves them. */
function choicesFor(
  customerId: number,
  asked: { project: string | null; type: string | null },
  defaults: DefaultsByType = {},
): NewWorkItemChoices {
  const customer = CUSTOMERS.find((one) => one.customer_id === customerId)!;
  const azure = customer.customer_id === SHOP;
  const types = azure ? ["Epic", "Feature", "User Story", "Task"] : ["Epic", "Story", "Sub-task"];
  const preferred = azure ? "User Story" : "Story";
  const project =
    asked.project !== null && customer.projects.includes(asked.project)
      ? asked.project
      : customer.main_project;
  const type = asked.type !== null && types.includes(asked.type) ? asked.type : preferred;
  const level = types.indexOf(type);
  const task = level === types.length - 1;
  const states = azure
    ? task
      ? ["New", "Active", "Closed"]
      : ["New", "Active", "Resolved", "Closed", "Removed"]
    : ["To Do", "In Progress", "Done"];
  const columns = azure && !task ? ["New", "Active", "Resolved", "Closed"] : [];
  const items = ITEMS[project ?? customer.customer] ?? [];
  return {
    customer_id: customerId,
    customer: customer.customer,
    tracker: customer.tracker,
    kind: customer.kind,
    projects: customer.projects,
    project,
    types: types.map((name) => ({ name, preferred: name === preferred })),
    type,
    states,
    columns,
    takes_parent: level > 0,
    parents: items.filter((item) => item.level < level).map(({ id, type, title }) => ({
      id,
      type,
      title,
    })),
    shows_source: type === preferred,
    assignees: azure ? ["Alex Demo", "Sam Demo"] : ["lena@acme.example"],
    contacts: azure ? ["Jane Buyer", "Joe Seller"] : [],
    default_assignee: azure ? "Sam Demo" : null,
    tags: USER_TAGS,
    defaults: { ...NO_DEFAULTS, ...defaults[type] },
    template: type === preferred ? STORY_TEMPLATE : type === "Feature" ? FEATURE_TEMPLATE : "",
    placeholders: type === preferred ? ["today", "source", "contact_person"] : [],
    today: TODAY,
    capabilities: {
      attachments: customerId !== HELP,
      staging: customerId === ACME,
      branches: azure,
    },
    status_is_column: !azure,
    repository: azure && project === "Webshop" ? WEBSHOP_REPOSITORY : null,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** An answer to come: `answer` gives it. */
function later() {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => (answer = resolve));
  return { response, answer: (r: Response) => answer(r) };
}

/** What the form asked, by method and path, with its query and the JSON it sent. */
interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
}

interface Answers {
  /** The trackers' state in GET /api/work-items/new's answers (ready unless said). */
  state?: NewWorkItem["state"];
  /**
   * How many of GET /api/work-items/new's first answers, of the customers and
   * of a customer's choices each, say the trackers connect (the customers'
   * state, a customer's 409 "Connecting to Demo board…"); ready after them.
   */
  connecting?: number;
  /** The customers it offers (CUSTOMERS unless said). */
  customers?: NewWorkItemCustomer[];
  /** The form defaults, by type. */
  defaults?: DefaultsByType;
  /** GET /api/work-items/new with a customer: else its choices. */
  choices?: (query: Record<string, string>) => Response | Promise<Response> | undefined;
  /**
   * POST /api/work-items's answer, given the body; else 201 with #1076, no
   * warnings, and a branch asked for made in webshop (addedFor).
   */
  add?: (body: Record<string, unknown>) => Response | Promise<Response>;
  /** POST /api/work-item-images's answer (the n-th); else a URL by its kind. */
  image?: (n: number) => Response | Promise<Response>;
  /** GET /api/tracker/sync's n-th answer. */
  sync?: (n: number) => SyncStatus;
}

/** The tracker's URL for the n-th image uploaded (an Azure DevOps attachment's shape). */
function imageUrl(n: number): string {
  return `https://demo.invalid/_apis/wit/attachments/0000000${n}-0000-4000-8000-000000000000`;
}

/**
 * The add's answer as the server makes it: #1076, no warnings, and a branch
 * asked for made in webshop, named as sent with the new id filled in.
 */
function addedFor(body: Record<string, unknown>): WorkItemAdded {
  const branch =
    body.branch === true
      ? { name: String(body.branch_name).replace(/\{\{id\}\}/g, "1076"), repository: "webshop" }
      : null;
  return { id: 1076, title: String(body.title), warnings: [], branch };
}

/** A staged image's URL (a Jira add's), by its number. */
function stagedUrl(n: number): string {
  return `/api/work-item-images/staged/${String(n).padStart(32, "0")}`;
}

const SYNCED: SyncStatus = {
  state: "ready",
  running: false,
  last_sync: "2026-12-31T10:00:00+01:00",
  last_full_sync: null,
  last_result: null,
};

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(answers: Answers = {}) {
  calls = [];
  const state = answers.state ?? "ready";
  const customers = state === "ready" ? (answers.customers ?? CUSTOMERS) : [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const query = Object.fromEntries(url.searchParams);
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, query, body });
      const count = calls.filter((call) => call.path === url.pathname).length;
      if (method === "GET" && url.pathname === "/api/work-items/new") {
        // The customers' request, or a customer's choices', and how many of its kind so far.
        const theCustomers = query.customer_id === undefined;
        const nth = asked(url.pathname).filter(
          (call) => (call.query.customer_id === undefined) === theCustomers,
        ).length;
        if (nth <= (answers.connecting ?? 0)) {
          return theCustomers
            ? json({ state: "connecting", customers: [], choices: null } satisfies NewWorkItem)
            : json({ detail: "Connecting to Demo board…" }, 409);
        }
        if (theCustomers) return json({ state, customers, choices: null });
        const own = answers.choices?.(query);
        if (own) return own;
        const choices = choicesFor(
          Number(query.customer_id),
          { project: query.project ?? null, type: query.type ?? null },
          answers.defaults,
        );
        return json({ state, customers, choices } satisfies NewWorkItem);
      }
      if (method === "POST" && url.pathname === "/api/work-items") {
        if (answers.add) return answers.add(body);
        return json(addedFor(body), 201);
      }
      if (method === "POST" && url.pathname === "/api/work-item-images") {
        if (answers.image) return answers.image(count);
        return json({ url: query.stage ? stagedUrl(count) : imageUrl(count) }, 201);
      }
      if (method === "GET" && url.pathname === "/api/tracker/sync") {
        return json(answers.sync ? answers.sync(count) : SYNCED);
      }
      if (method === "GET" && url.pathname === "/api/board") {
        return json({ state: "ready", syncing: false, tabs: [], combined_levels: [] });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

/** GET /api/work-items/new with a customer: its choices as choicesFor gives them, `change`d. */
function changed(change: (choices: NewWorkItemChoices) => Partial<NewWorkItemChoices>) {
  return (query: Record<string, string>) => {
    const choices = choicesFor(Number(query.customer_id), {
      project: query.project ?? null,
      type: query.type ?? null,
    });
    return json({
      state: "ready",
      customers: CUSTOMERS,
      choices: { ...choices, ...change(choices) },
    } satisfies NewWorkItem);
  };
}

function asked(path: string, method = "GET"): Call[] {
  return calls.filter((call) => call.method === method && call.path === path);
}

/** How often the customers the form offers were asked for (GET /api/work-items/new alone). */
function customerRequests(): number {
  return asked("/api/work-items/new").filter((call) => !("customer_id" in call.query)).length;
}

/** The choices asked for: each customer's request's query. */
function choiceRequests(): Record<string, string>[] {
  return asked("/api/work-items/new")
    .map((call) => call.query)
    .filter((query) => query.customer_id !== undefined);
}

function adds(): Call[] {
  return asked("/api/work-items", "POST");
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
});

/** The phone layout (below 700 px) for this test. */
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

/** The Board's sync check and its tabs, as the page has them while the form is open. */
function BoardProbe() {
  useSyncStatus();
  useBoardTabs();
  return null;
}

/** The form with `props`; `name` is the drawer's (its title). */
async function renderForm(
  props: Omit<AddWorkItemFormProps, "onClose"> = {},
  name = "New User Story",
  { board = false } = {},
) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        {board && <BoardProbe />}
        <AddWorkItemForm {...props} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(name);
  return { onClose, drawer, ...inside(drawer) };
}

/** The form for Demo Webshop, its choices in. */
async function renderShop(props: Omit<AddWorkItemFormProps, "onClose"> = {}, name?: string) {
  const form = await renderForm({ customerId: SHOP, ...props }, name);
  await form.q.findByRole("combobox", { name: "Work item type", hidden: true });
  return form;
}

function inside(drawer: HTMLElement) {
  const q = within(drawer);
  return {
    q,
    select: (name: string) => q.getByRole("combobox", { name, hidden: true }) as HTMLSelectElement,
    findSelect: async (name: string) =>
      (await q.findByRole("combobox", { name, hidden: true })) as HTMLSelectElement,
    querySelect: (name: string) => q.queryByRole("combobox", { name, hidden: true }),
    input: (name: string) => q.getByRole("textbox", { name, hidden: true }) as HTMLInputElement,
    /** The fields' labels, in order. */
    labels: () =>
      [...drawer.querySelectorAll("label.fui-Field__label")].map((label) =>
        (label.textContent ?? "").replace(/\s*\*$/, ""),
      ),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    checkbox: (name: string) => q.getByRole("checkbox", { name, hidden: true }),
    queryCheckbox: (name: string) => q.queryByRole("checkbox", { name, hidden: true }),
    group: (name: string) => q.getByRole("group", { name, hidden: true }),
    queryGroup: (name: string) => q.queryByRole("group", { name, hidden: true }),
    textarea: () =>
      q.getByRole("textbox", { name: "Description", hidden: true }) as HTMLTextAreaElement,
    picker: () => q.getByLabelText<HTMLInputElement>(CHOOSE_IMAGE),
    footer: () => drawer.ownerDocument.querySelector(".fui-DrawerFooter")?.textContent ?? "",
  };
}

/** The texts a select offers, in order. */
function optionTexts(select: HTMLSelectElement): string[] {
  return [...select.options].map((option) => option.textContent ?? "");
}

/** A free-entry field's input (a combobox you can type into). */
function freeField(drawer: HTMLElement, name: string): HTMLInputElement {
  return within(drawer).getByRole("combobox", { name, hidden: true }) as HTMLInputElement;
}

/** Picks `option` from a free-entry field's list. */
async function pick(user: ReturnType<typeof userEvent.setup>, field: HTMLElement, option: string) {
  await user.click(field);
  await user.click(await screen.findByRole("option", { name: option, hidden: true }));
}

/** Types `text` in place of a free-entry field's value, as a name the list doesn't have. */
async function typeInto(
  user: ReturnType<typeof userEvent.setup>,
  field: HTMLInputElement,
  text: string,
) {
  await user.clear(field);
  await user.type(field, text);
  await user.keyboard("{Escape}");
}

/** A small PNG, as a file picked or pasted. */
const shot = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

describe("opening it", () => {
  it("takes the presets: the customer, its project, the type and the parent", async () => {
    mockApi();
    const form = await renderForm(
      { customerId: SHOP, project: "Webshop", type: "Task", parent: 113 },
      "New Task",
    );

    expect(await form.findSelect("Work item type")).toHaveValue("Task");
    expect(choiceRequests()).toEqual([{ customer_id: "6", project: "Webshop", type: "Task" }]);
    expect(form.select("Customer").selectedOptions[0]).toHaveTextContent("Demo Webshop");
    expect(form.select("Tracker project")).toHaveValue("Webshop");
    expect(form.select("Parent")).toHaveValue("113");
    expect(form.select("Parent").selectedOptions[0]).toHaveTextContent(
      "User Story #113: Suggest products while typing",
    );
    expect(optionTexts(form.select("Parent"))).toEqual([
      "No parent",
      "Epic #111: Search",
      "Feature #112: Search suggestions",
      "User Story #113: Suggest products while typing",
    ]);
  });

  it("has the header's NEW WORK ITEM · <type>, the customer's badge and the title typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ project: "Data Platform" });

    expect(form.drawer).toHaveTextContent("New work item · User Story");
    const badge = form.drawer.querySelector("[data-badge]");
    // Its project too: the customer has two.
    expect(badge).toHaveTextContent("Demo Webshop · Data Platform");
    expect(badge?.querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#a3e635" });
    expect(form.q.getByRole("heading", { name: "New User Story", hidden: true })).toBeVisible();

    await user.type(form.input("Title"), "Search by colour");
    expect(
      form.q.getByRole("heading", { name: "Search by colour", hidden: true }),
    ).toBeInTheDocument();
  });

  it("names the customer alone, without a dot, when it has one project and no colour", async () => {
    mockApi();
    const form = await renderForm({ customerId: ACME }, "New Story");
    await form.findSelect("Work item type");

    const badge = form.drawer.querySelector("[data-badge]");
    expect(badge).toHaveTextContent(/^Acme$/);
    expect(badge?.querySelector("[data-dot]")).toBeNull();
    expect(form.querySelect("Tracker project")).toBeNull();
  });

  it("starts with Customer empty and required without one, the rest waiting for it", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm({}, "New work item");

    const customer = await form.findSelect("Customer");
    expect(customer).toHaveValue("");
    expect(customer.selectedOptions[0]).toHaveTextContent(CUSTOMER_PLACEHOLDER);
    expect(customer).toBeRequired();
    expect(optionTexts(customer)).toEqual([
      CUSTOMER_PLACEHOLDER,
      "Demo Webshop",
      "Demo Helpdesk",
      "Acme",
    ]);
    expect(form.labels()).toEqual(["Customer", "Title"]);
    expect(form.drawer.querySelector("[data-badge]")).toBeNull();
    expect(choiceRequests()).toEqual([]);
    expect(form.button("Add")).toBeDisabled();
    // An image waits for the customer.
    await user.click(form.button(INSERT_IMAGE));
    expect(await form.q.findByText(PICK_A_CUSTOMER)).toBeInTheDocument();

    await user.selectOptions(customer, "Acme");

    expect(await form.findSelect("Work item type")).toHaveValue("Story");
    expect(choiceRequests()).toEqual([{ customer_id: "8" }]);
    expect(form.drawer.querySelector("[data-badge]")).toHaveTextContent("Acme");
    await findOverlay("New Story");
  });

  it("opens from a FormOpener with the presets", async () => {
    const user = userEvent.setup();
    mockApi();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <FormHost page="/board">
            <FormOpener>
              {(openForm) => (
                <button
                  onClick={() =>
                    openForm({ kind: "addWorkItem", customerId: SHOP, type: "Task", parent: 113 })
                  }
                >
                  Add task
                </button>
              )}
            </FormOpener>
          </FormHost>
        </QueryClientProvider>
      </FluentProvider>,
    );

    await user.click(await screen.findByRole("button", { name: "Add task" }));

    const drawer = await findOverlay("New Task");
    expect(await inside(drawer).findSelect("Parent")).toHaveValue("113");
    expect(choiceRequests()).toEqual([{ customer_id: "6", type: "Task" }]);
    await user.click(inside(drawer).button("Cancel"));
    await waitFor(() => expect(anyOverlay()).toBeNull());
  });

  it("is full screen at a phone's width", async () => {
    stubPhone();
    mockApi();
    const form = await renderShop();

    expect(form.drawer.style.width).toBe("100vw");
  });
});

describe("the fields", () => {
  it("are Azure's on the working level, in the mockup's order", async () => {
    mockApi();
    const form = await renderShop();

    expect(form.labels()).toEqual([
      "Customer",
      "Tracker project",
      "Work item type",
      "Title",
      "Parent",
      "Assigned To",
      "State",
      "Priority",
      "Initial board column",
      "Source",
      "Contact person",
    ]);
    expect(optionTexts(form.select("Work item type"))).toEqual([
      "Epic",
      "Feature",
      "User Story",
      "Task",
    ]);
    expect(optionTexts(form.select("State"))).toEqual([
      "New",
      "Active",
      "Resolved",
      "Closed",
      "Removed",
    ]);
    expect(optionTexts(form.select("Priority"))).toEqual([
      "1 · Critical",
      "2 · High",
      "3 · Medium",
      "4 · Low",
    ]);
    expect(optionTexts(form.select("Initial board column"))).toEqual([
      "Not set",
      "New",
      "Active",
      "Resolved",
      "Closed",
    ]);
  });

  it("start on the first state, priority 2, no column and the default assignee", async () => {
    mockApi();
    const form = await renderShop();

    expect(form.select("State")).toHaveValue("New");
    expect(form.select("Priority")).toHaveValue("2");
    expect(form.select("Initial board column")).toHaveValue("");
    expect(form.select("Parent")).toHaveValue("");
    expect(freeField(form.drawer, "Assigned To")).toHaveValue("Sam Demo");
    expect(form.drawer).toHaveTextContent("Your default assignee for Demo Webshop.");
    expect(freeField(form.drawer, "Source")).toHaveValue("");
    expect(freeField(form.drawer, "Contact person")).toHaveValue("");
    expect(form.input("Title")).toHaveValue("");
    expect(form.footer()).toContain("Added to Demo board, project Webshop.");
  });

  it("leave out the board column, Source and Contact person on the task level", async () => {
    mockApi();
    const form = await renderShop({ type: "Task" }, "New Task");

    expect(form.labels()).toEqual([
      "Customer",
      "Tracker project",
      "Work item type",
      "Title",
      "Parent",
      "Assigned To",
      "State",
      "Priority",
    ]);
  });

  it("leave out Parent at the root", async () => {
    mockApi();
    const form = await renderShop({ type: "Epic" }, "New Epic");

    expect(form.querySelect("Parent")).toBeNull();
    expect(form.querySelect("Source")).toBeNull();
    expect(form.select("Initial board column")).toBeInTheDocument();
  });

  it("are Jira's: Status, no project and no board column", async () => {
    mockApi();
    const form = await renderForm({ customerId: ACME }, "New Story");
    await form.findSelect("Work item type");

    expect(form.labels()).toEqual([
      "Customer",
      "Work item type",
      "Title",
      "Parent",
      "Assigned To",
      "Status",
      "Priority",
      "Source",
      "Contact person",
    ]);
    expect(optionTexts(form.select("Status"))).toEqual(["To Do", "In Progress", "Done"]);
    // No default assignee: Unassigned.
    expect(freeField(form.drawer, "Assigned To")).toHaveValue("");
    expect(freeField(form.drawer, "Assigned To")).toHaveAttribute("placeholder", "Unassigned");
    expect(form.footer()).toContain("Added to Acme Jira.");
  });

  it("follow another type: its states, columns and parents, a parent it lacks dropped", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ type: "Task", parent: 113 }, "New Task");
    await user.selectOptions(form.select("State"), "Active");

    await user.selectOptions(form.select("Work item type"), "Feature");

    await waitFor(() => expect(form.select("Initial board column")).toBeInTheDocument());
    expect(choiceRequests().at(-1)).toEqual({
      customer_id: "6",
      project: "Webshop",
      type: "Feature",
    });
    // Active is one of a Feature's states too; #113, a story, can't be its parent.
    expect(form.select("State")).toHaveValue("Active");
    expect(form.select("Parent")).toHaveValue("");
    expect(optionTexts(form.select("Parent"))).toEqual(["No parent", "Epic #111: Search"]);
  });

  it("follow another project: its parents, the type kept", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ type: "Feature", parent: 111 }, "New Feature");

    await user.selectOptions(form.select("Tracker project"), "Data Platform");

    await waitFor(() =>
      expect(optionTexts(form.select("Parent"))).toEqual(["No parent", "Epic #201: Lakehouse"]),
    );
    expect(choiceRequests().at(-1)).toEqual({
      customer_id: "6",
      project: "Data Platform",
      type: "Feature",
    });
    expect(form.select("Work item type")).toHaveValue("Feature");
    expect(form.select("Parent")).toHaveValue("");
    expect(form.drawer.querySelector("[data-badge]")).toHaveTextContent(
      "Demo Webshop · Data Platform",
    );
  });

  it("follow another customer: its type where it has it, its states and its assignee", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ type: "Epic" }, "New Epic");
    await user.selectOptions(form.select("State"), "Active");

    await user.selectOptions(form.select("Customer"), "Acme");

    await waitFor(() => expect(form.select("Status")).toBeInTheDocument());
    // The type is kept where the new customer has it; the project is its own.
    expect(choiceRequests().at(-1)).toEqual({ customer_id: "8", type: "Epic" });
    expect(form.select("Work item type")).toHaveValue("Epic");
    expect(form.select("Status")).toHaveValue("To Do");
    expect(freeField(form.drawer, "Assigned To")).toHaveValue("");
    expect(form.querySelect("Tracker project")).toBeNull();
  });

  it("say why a customer's choices can't be had, and Add waits", async () => {
    const user = userEvent.setup();
    mockApi({ choices: () => json({ detail: "Not connected to Demo board" }, 409) });
    const form = await renderForm({ customerId: SHOP }, "New work item");

    expect(await form.q.findByText("Not connected to Demo board")).toBeInTheDocument();
    expect(form.querySelect("Work item type")).toBeNull();
    await user.type(form.input("Title"), "Ship it");
    expect(form.button("Add")).toBeDisabled();
  });

  it("say so while the trackers connect, and when no customer's is connected", async () => {
    mockApi({ state: "connecting" });
    const connecting = await renderForm({}, "New work item");
    expect(await connecting.q.findByText(CONNECTING)).toBeInTheDocument();
    expect(optionTexts(connecting.select("Customer"))).toEqual([CUSTOMER_PLACEHOLDER]);
  });

  it("ask again while the trackers connect, and offer the customers once they are", async () => {
    mockApi({ connecting: 1 });
    const form = await renderForm({}, "New work item");
    expect(await form.q.findByText(CONNECTING)).toBeInTheDocument();
    expect(optionTexts(form.select("Customer"))).toEqual([CUSTOMER_PLACEHOLDER]);

    await waitFor(
      () =>
        expect(optionTexts(form.select("Customer"))).toEqual([
          CUSTOMER_PLACEHOLDER,
          "Demo Webshop",
          "Demo Helpdesk",
          "Acme",
        ]),
      { timeout: CONNECTING_POLL_MS + 3000 },
    );
    expect(form.q.queryByText(CONNECTING)).toBeNull();
    expect(customerRequests()).toBe(2);
    expect(choiceRequests()).toEqual([]);
  });

  it("show a preset customer's form once the trackers connect, then ask no more", async () => {
    mockApi({ connecting: 1 });
    const form = await renderForm({ customerId: SHOP }, "New work item");
    expect(await form.q.findByText(CONNECTING)).toBeInTheDocument();
    // The customer's own choices were refused the same way.
    expect(await form.q.findByText("Connecting to Demo board…")).toBeInTheDocument();
    expect(form.querySelect("Work item type")).toBeNull();

    // Without being reopened: asked again, the same customer and its choices.
    expect(
      await form.q.findByRole(
        "combobox",
        { name: "Work item type", hidden: true },
        { timeout: CONNECTING_POLL_MS + 3000 },
      ),
    ).toHaveValue("User Story");
    await findOverlay("New User Story");
    expect(form.q.queryByText("Connecting to Demo board…")).toBeNull();
    // The customers' answer, asked again beside it, may come a moment later.
    await waitFor(() => expect(form.q.queryByText(CONNECTING)).toBeNull());
    expect(form.select("Customer")).toHaveValue(String(SHOP));
    expect(customerRequests()).toBe(2);
    expect(choiceRequests()).toEqual([{ customer_id: "6" }, { customer_id: "6" }]);

    // Connected: no more asking, a whole interval later.
    await act(() => new Promise((resolve) => setTimeout(resolve, CONNECTING_POLL_MS + 500)));
    expect(customerRequests()).toBe(2);
    expect(choiceRequests()).toHaveLength(2);
  });

  it("say so when no customer's tracker is connected", async () => {
    mockApi({ customers: [] });
    const form = await renderForm({}, "New work item");
    expect(await form.q.findByText(NO_CUSTOMERS)).toBeInTheDocument();
  });

  it("name State Status where the status is the column, as on the Demo Helpdesk", async () => {
    mockApi();
    const form = await renderForm({ customerId: HELP }, "New Story");
    await form.findSelect("Work item type");

    expect(form.select("Status")).toHaveValue("To Do");
    expect(form.querySelect("State")).toBeNull();
    expect(form.querySelect("Initial board column")).toBeNull();
  });

  it("name it State where the choices say the status is not the column", async () => {
    mockApi({ choices: changed(() => ({ status_is_column: false })) });
    const form = await renderForm({ customerId: ACME }, "New Story");
    await form.findSelect("Work item type");

    expect(form.select("State")).toHaveValue("To Do");
    expect(form.querySelect("Status")).toBeNull();
  });
});

describe("the form defaults", () => {
  const DEFAULTS: DefaultsByType = {
    "User Story": {
      state: "Active",
      priority: 1,
      column: "Resolved",
      source: "Email",
      contact_person: "Jane Buyer",
    },
    Feature: { priority: 4 },
    Story: { state: "In Progress" },
  };

  it("apply on opening, the template filled with their source and contact", async () => {
    mockApi({ defaults: DEFAULTS });
    const form = await renderShop();

    expect(form.select("State")).toHaveValue("Active");
    expect(form.select("Priority")).toHaveValue("1");
    expect(form.select("Initial board column")).toHaveValue("Resolved");
    expect(freeField(form.drawer, "Source")).toHaveValue("Email");
    expect(freeField(form.drawer, "Contact person")).toHaveValue("Jane Buyer");
    expect(form.textarea()).toHaveValue(story("Email", "Jane Buyer"));
  });

  it("apply again when the type changes, over what was chosen", async () => {
    const user = userEvent.setup();
    mockApi({ defaults: DEFAULTS });
    const form = await renderShop();
    await user.selectOptions(form.select("Priority"), "3");

    await user.selectOptions(form.select("Work item type"), "Feature");
    await waitFor(() => expect(form.select("Priority")).toHaveValue("4"));
    // A Feature has no state or column default: the story's stay, being a Feature's too.
    expect(form.select("State")).toHaveValue("Active");
    expect(form.select("Initial board column")).toHaveValue("Resolved");

    await user.selectOptions(form.select("Priority"), "2");
    await user.selectOptions(form.select("Work item type"), "User Story");
    await waitFor(() => expect(form.select("Priority")).toHaveValue("1"));
  });

  it("apply when the customer changes, a state its type lacks going to its own", async () => {
    const user = userEvent.setup();
    mockApi({ defaults: DEFAULTS });
    const form = await renderShop();

    await user.selectOptions(form.select("Customer"), "Acme");

    await waitFor(() => expect(form.select("Status")).toHaveValue("In Progress"));
    // No priority default for a Story: the one before stays.
    expect(form.select("Priority")).toHaveValue("1");
    expect(form.querySelect("Initial board column")).toBeNull();
  });

  it("don't reapply when only the project changes", async () => {
    const user = userEvent.setup();
    mockApi({ defaults: DEFAULTS });
    const form = await renderShop();
    await user.selectOptions(form.select("Priority"), "3");

    await user.selectOptions(form.select("Tracker project"), "Data Platform");

    await waitFor(() => expect(choiceRequests()).toHaveLength(2));
    await waitFor(() => expect(form.drawer).toHaveTextContent("Demo Webshop · Data Platform"));
    expect(form.select("Priority")).toHaveValue("3");
  });
});

describe("the description", () => {
  it("starts as the type's template, today filled in", async () => {
    mockApi();
    const form = await renderShop();

    expect(form.textarea()).toHaveValue(story());
  });

  it("has its Source and Contact lines follow those fields, picked or typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();

    await pick(user, freeField(form.drawer, "Source"), "Teams");
    expect(form.textarea()).toHaveValue(story("Teams"));
    // Typed on after the one picked: no longer an option, the text holds.
    await user.type(freeField(form.drawer, "Source"), "-chat");
    await user.keyboard("{Escape}");
    expect(freeField(form.drawer, "Source")).toHaveValue("Teams-chat");
    expect(form.textarea()).toHaveValue(story("Teams-chat"));

    await typeInto(user, freeField(form.drawer, "Contact person"), "Pat Visitor");
    expect(form.textarea()).toHaveValue(story("Teams-chat", "Pat Visitor"));
  });

  it("keeps following them once typed into", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.textarea(), "Search is slow.");

    await pick(user, freeField(form.drawer, "Contact person"), "Jane Buyer");

    expect(form.textarea()).toHaveValue(`${story("", "Jane Buyer")}Search is slow.`);
  });

  it("takes another type's template while not typed into, none for a type without one", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();

    await user.selectOptions(form.select("Work item type"), "Feature");
    await waitFor(() => expect(form.textarea()).toHaveValue(FEATURE));

    await user.selectOptions(form.select("Work item type"), "Task");
    await waitFor(() => expect(form.querySelect("Initial board column")).toBeNull());
    expect(form.textarea()).toHaveValue("");
  });

  it("is kept for another type once typed into", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.textarea(), "More.");

    await user.selectOptions(form.select("Work item type"), "Feature");

    await waitFor(() => expect(form.querySelect("Source")).toBeNull());
    expect(form.textarea()).toHaveValue(`${story()}More.`);
  });

  it("writes the old **Source:** line for a template without {{source}}", async () => {
    const user = userEvent.setup();
    const old = "## Problem\n**Source:**\n**Contact:**\n";
    mockApi({
      choices: (query) =>
        json({
          state: "ready",
          customers: CUSTOMERS,
          choices: { ...choicesFor(Number(query.customer_id), { project: null, type: null }), template: old },
        } satisfies NewWorkItem),
    });
    const form = await renderShop();
    expect(form.textarea()).toHaveValue(old);

    await pick(user, freeField(form.drawer, "Source"), "Call");

    expect(form.textarea()).toHaveValue("## Problem\n**Source:** Call\n**Contact:**\n");
  });
});

describe("images in the description", () => {
  it("upload at once to a tracker that takes them, in the project", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ type: "Epic" }, "New Epic");

    await user.upload(form.picker(), shot());

    await waitFor(() => expect(form.textarea()).toHaveValue(`![image](${imageUrl(1)})`));
    expect(asked("/api/work-item-images", "POST")[0].query).toEqual({
      customer_id: "6",
      project: "Webshop",
      name: "shot.png",
    });
  });

  it("are staged for Jira, which keeps them on an existing item only", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm({ customerId: ACME, type: "Epic" }, "New Epic");
    await form.findSelect("Work item type");

    await user.upload(form.picker(), shot());

    await waitFor(() => expect(form.textarea()).toHaveValue(`![image](${stagedUrl(1)})`));
    expect(asked("/api/work-item-images", "POST")[0].query).toEqual({
      customer_id: "8",
      stage: "true",
      name: "shot.png",
    });
  });

  it("have no Insert image on a tracker without attachments", async () => {
    mockApi();
    const form = await renderForm({ customerId: HELP }, "New Story");
    await form.findSelect("Work item type");

    expect(form.queryButton(INSERT_IMAGE)).toBeNull();
  });

  it("make Add wait while one uploads", async () => {
    const user = userEvent.setup();
    const image = later();
    mockApi({ image: () => image.response });
    const form = await renderShop({ type: "Epic" }, "New Epic");
    await user.type(form.input("Title"), "Search");
    expect(form.button("Add")).toBeEnabled();

    fireEvent.paste(form.textarea(), { clipboardData: { files: [shot()], getData: () => "" } });

    expect(await form.q.findByText(UPLOADING_IMAGE)).toBeInTheDocument();
    expect(form.button("Add")).toBeDisabled();
    await act(async () => image.answer(json({ url: imageUrl(1) }, 201)));
    await waitFor(() => expect(form.button("Add")).toBeEnabled());
    expect(form.textarea()).toHaveValue(`![image](${imageUrl(1)})`);
  });
});

describe("the tags", () => {
  /** The chip of the tag `name`. */
  function chip(form: ReturnType<typeof inside>, name: string) {
    return within(form.group(TAGS)).getByRole("button", { name, hidden: true });
  }

  it("are the user's, as chips with their icons in their colours, none pressed", async () => {
    mockApi();
    const form = await renderShop();

    const chips = within(form.group(TAGS)).getAllByRole("button", { hidden: true });
    expect(chips.map((one) => one.textContent)).toEqual(["Bug", "Feature", "Customer"]);
    for (const one of chips) expect(one).toHaveAttribute("aria-pressed", "false");
    // An icon outside the set shows as the plain tag.
    expect(chips.map((one) => one.querySelector("svg")?.getAttribute("data-icon"))).toEqual([
      "bug",
      "star",
      "tag",
    ]);
    expect(chips[0].querySelector("[data-tag-colour]")).toHaveStyle({ color: "#b71c1c" });
    expect(chips[2].querySelector("[data-tag-colour]")).toHaveStyle({ color: "#1976d2" });
  });

  it("are pressed and let go by a click, which counts as a change", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    const bug = chip(form, "Bug");

    await user.click(bug);
    expect(bug).toHaveAttribute("aria-pressed", "true");
    expect(bug).toHaveStyle({ borderColor: "#b71c1c" });
    await user.click(bug);
    expect(bug).toHaveAttribute("aria-pressed", "false");

    // Pressed and let go: still a change, so Cancel asks.
    await user.click(form.button("Cancel"));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard unsaved changes?",
    );
  });

  it("go with the create as a list, in the tags' order", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await user.click(chip(form, "Customer"));
    await user.click(chip(form, "Bug"));

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({ tags: ["Bug", "Customer"], branch: false });
  });

  it("show none while the user has none", async () => {
    mockApi({ choices: changed(() => ({ tags: [] })) });
    const form = await renderShop();

    expect(form.queryGroup(TAGS)).toBeNull();
  });
});

describe("Create a git branch too", () => {
  const MADE_IN = "Made in webshop, the project's first repository, once the item exists.";

  it("is offered where the project has a repository, its fields once ticked", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();

    const tick = form.checkbox(CREATE_BRANCH);
    expect(tick).not.toBeChecked();
    expect(form.labels()).not.toContain(BRANCH_NAME);
    expect(form.drawer).not.toHaveTextContent(MADE_IN);

    await user.click(tick);

    expect(tick).toBeChecked();
    // The default template, {{id}} left for the new item's.
    expect(form.input(BRANCH_NAME)).toHaveValue("story/{{id}}");
    expect(form.drawer).toHaveTextContent(BRANCH_ID_HINT);
    expect(form.select(BASE_BRANCH)).toHaveValue("main");
    expect(optionTexts(form.select(BASE_BRANCH))).toEqual(["main", "develop"]);
    expect(form.drawer).toHaveTextContent(MADE_IN);

    await user.click(tick);
    expect(form.labels()).not.toContain(BRANCH_NAME);
  });

  it("is not offered without a repository, nor on a tracker without branches", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ project: "Data Platform" });

    expect(form.queryCheckbox(CREATE_BRANCH)).toBeNull();
    await user.selectOptions(form.select("Customer"), "Acme");
    await waitFor(() => expect(form.select("Status")).toBeInTheDocument());
    expect(form.queryCheckbox(CREATE_BRANCH)).toBeNull();
  });

  it("names the branch after the title and the type until it is typed into", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.click(form.checkbox(CREATE_BRANCH));

    await user.type(form.input("Title"), "Sök på färg, snabbt!");
    expect(form.input(BRANCH_NAME)).toHaveValue("story/{{id}}-sok-pa-farg-snabbt");

    await user.selectOptions(form.select("Work item type"), "Feature");
    await waitFor(() =>
      expect(form.input(BRANCH_NAME)).toHaveValue("feature/{{id}}-sok-pa-farg-snabbt"),
    );

    await user.clear(form.input(BRANCH_NAME));
    await user.type(form.input(BRANCH_NAME), "fix/colour-search");
    await user.type(form.input("Title"), " now");
    expect(form.input(BRANCH_NAME)).toHaveValue("fix/colour-search");
    expect(form.drawer).not.toHaveTextContent(BRANCH_ID_HINT);
  });

  it("starts from the tracker's branch template among the form defaults", async () => {
    const user = userEvent.setup();
    mockApi({ defaults: { "User Story": { branch_template: "feat/{{id}}_{{title}}" } } });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.checkbox(CREATE_BRANCH));

    expect(form.input(BRANCH_NAME)).toHaveValue("feat/{{id}}_ship-it");
  });

  it("goes with the create, and a toast names the branch the add answers", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await user.click(form.checkbox(CREATE_BRANCH));
    await user.selectOptions(form.select(BASE_BRANCH), "develop");

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({
      branch: true,
      branch_name: "story/{{id}}-ship-it",
      branch_source: "develop",
    });
    expect(notifications).toEqual([
      { text: "Added #1076: Ship it", intent: "success", sticky: false },
      { text: "Branch story/1076-ship-it made in webshop", intent: "success", sticky: false },
    ]);
  });

  it("goes as typed, the name it suggests shown while it is empty", async () => {
    const user = userEvent.setup();
    mockApi();
    const typed = await renderShop();
    await user.type(typed.input("Title"), "Log in faster");
    await user.click(typed.checkbox(CREATE_BRANCH));
    await user.clear(typed.input(BRANCH_NAME));
    expect(typed.input(BRANCH_NAME)).toHaveAttribute("placeholder", "story/{{id}}-log-in-faster");
    await user.type(typed.input(BRANCH_NAME), "fix/{{{{id}}-login");

    await user.click(typed.button("Add"));

    await waitFor(() => expect(typed.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({
      branch_name: "fix/{{id}}-login",
      branch_source: "main",
    });
    expect(notifications.map((n) => n.text)).toContain("Branch fix/1076-login made in webshop");
  });

  it("sends the suggested name for one emptied", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "Log in faster");
    await user.click(form.checkbox(CREATE_BRANCH));
    await user.clear(form.input(BRANCH_NAME));

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({ branch_name: "story/{{id}}-log-in-faster" });
    expect(notifications.map((n) => n.text)).toContain(
      "Branch story/1076-log-in-faster made in webshop",
    );
  });

  it("is named as the answer names it, not as the form shows it", async () => {
    const user = userEvent.setup();
    mockApi({
      add: (body) =>
        json(
          {
            ...addedFor(body),
            branch: { name: "story/1076-ship-it-2", repository: "webshop-infra" },
          } satisfies WorkItemAdded,
          201,
        ),
    });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await user.click(form.checkbox(CREATE_BRANCH));

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      ["Added #1076: Ship it", "success"],
      ["Branch story/1076-ship-it-2 made in webshop-infra", "success"],
    ]);
  });

  it.each([
    ["a warning says why", ["its branch could not be made: Demo board says “main exists”"]],
    ["nothing says why", []],
  ])("is not said to be made where the answer names none: %s", async (_, warnings) => {
    const user = userEvent.setup();
    mockApi({
      add: (body) =>
        json({ ...addedFor(body), warnings, branch: null } satisfies WorkItemAdded, 201),
    });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await user.click(form.checkbox(CREATE_BRANCH));

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      ["Added #1076: Ship it", "success"],
      ...warnings.map((warning) => [`#1076 was created, but ${warning}`, "warning"]),
    ]);
  });

  it("made but not linked: said to be made, then the tracker's warning", async () => {
    const user = userEvent.setup();
    const unlinked =
      "its branch was created but not linked: TF401019: The work item could not be updated";
    mockApi({
      add: (body) => json({ ...addedFor(body), warnings: [unlinked] } satisfies WorkItemAdded, 201),
    });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await user.click(form.checkbox(CREATE_BRANCH));

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      ["Added #1076: Ship it", "success"],
      ["Branch story/1076-ship-it made in webshop", "success"],
      [`#1076 was created, but ${unlinked}`, "warning"],
    ]);
  });

  it("is not asked for where the project chosen has no repository", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ type: "Feature" }, "New Feature");
    await user.type(form.input("Title"), "Lakehouse search");
    await user.click(form.checkbox(CREATE_BRANCH));

    await user.selectOptions(form.select("Tracker project"), "Data Platform");

    await waitFor(() => expect(form.queryCheckbox(CREATE_BRANCH)).toBeNull());
    await user.click(form.button("Add"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({ project: "Data Platform", branch: false });
    expect(adds()[0].body).not.toHaveProperty("branch_name");
    expect(adds()[0].body).not.toHaveProperty("branch_source");
    expect(notifications.map((n) => n.text)).toEqual(["Added #1076: Lakehouse search"]);
  });

  it("keeps a base branch the next repository has, else takes its default", async () => {
    const user = userEvent.setup();
    const platform: GitRepository = {
      id: "0000-platform",
      name: "platform",
      default_branch: "trunk",
      branches: ["trunk", "develop"],
    };
    mockApi({
      choices: changed((choices) =>
        choices.project === "Data Platform" ? { repository: platform } : {},
      ),
    });
    const form = await renderShop();
    await user.click(form.checkbox(CREATE_BRANCH));
    expect(form.select(BASE_BRANCH)).toHaveValue("main");

    await user.selectOptions(form.select("Tracker project"), "Data Platform");
    await waitFor(() => expect(form.select(BASE_BRANCH)).toHaveValue("trunk"));
    expect(form.drawer).toHaveTextContent("Made in platform, the project's first repository");
    await user.selectOptions(form.select(BASE_BRANCH), "develop");

    await user.selectOptions(form.select("Tracker project"), "Webshop");
    await waitFor(() => expect(form.drawer).toHaveTextContent(MADE_IN));
    expect(form.select(BASE_BRANCH)).toHaveValue("develop");
  });
});

describe("Add", () => {
  it("is enabled once a title is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    expect(form.button("Add")).toBeDisabled();

    await user.type(form.input("Title"), "   ");
    expect(form.button("Add")).toBeDisabled();
    await user.type(form.input("Title"), "Ship it");
    expect(form.button("Add")).toBeEnabled();
  });

  it("sends what the form shows, none as null", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "  Ship it ");

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds().map((call) => call.body)).toEqual([
      {
        customer_id: SHOP,
        project: "Webshop",
        type: "User Story",
        title: "Ship it",
        description: story(),
        state: "New",
        priority: 2,
        assignee: "Sam Demo",
        parent: null,
        column: null,
        tags: [],
        branch: false,
      },
    ]);
  });

  it("sends the fields chosen and typed, a name the list lacks among them", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop({ project: "Data Platform", type: "Feature" }, "New Feature");
    await user.type(form.input("Title"), "Lakehouse search");
    await user.selectOptions(form.select("Parent"), "Epic #201: Lakehouse");
    await user.selectOptions(form.select("State"), "Active");
    await user.selectOptions(form.select("Priority"), "1 · Critical");
    await user.selectOptions(form.select("Initial board column"), "Closed");
    await typeInto(user, freeField(form.drawer, "Assigned To"), "pat@example.com");
    await user.clear(form.textarea());

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toEqual({
      customer_id: SHOP,
      project: "Data Platform",
      type: "Feature",
      title: "Lakehouse search",
      description: null,
      state: "Active",
      priority: 1,
      assignee: "pat@example.com",
      parent: 201,
      column: "Closed",
      tags: [],
      branch: false,
    });
  });

  it("sends Unassigned as no assignee, and Jira's add without a project", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");
    await pick(user, freeField(form.drawer, "Assigned To"), "Unassigned");
    expect(freeField(form.drawer, "Assigned To")).toHaveValue("");
    await user.selectOptions(form.select("Customer"), "Acme");
    await waitFor(() => expect(form.select("Status")).toBeInTheDocument());

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(adds()[0].body).toMatchObject({
      customer_id: ACME,
      project: null,
      type: "Story",
      state: "To Do",
      assignee: null,
      column: null,
    });
  });

  it("says what was added, and each step that failed, then closes", async () => {
    const user = userEvent.setup();
    mockApi({
      add: (body) =>
        json(
          {
            id: 1076,
            title: String(body.title),
            warnings: [
              "its board column could not be set: Closed is not a column a new item can start in",
              "its image shot.png could not be uploaded to Demo board",
            ],
            branch: null,
          } satisfies WorkItemAdded,
          201,
        ),
    });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications).toEqual([
      { text: "Added #1076: Ship it", intent: "success", sticky: false },
      {
        text: "#1076 was created, but its board column could not be set: Closed is not a column a new item can start in",
        intent: "warning",
        sticky: false,
      },
      {
        text: "#1076 was created, but its image shot.png could not be uploaded to Demo board",
        intent: "warning",
        sticky: false,
      },
    ]);
  });

  it("names no id when the tracker's answer had none", async () => {
    const user = userEvent.setup();
    mockApi({
      add: () =>
        json(
          {
            id: null,
            title: "Ship it",
            warnings: ["its id was not in Demo board's answer, so nothing after the create ran"],
            branch: null,
          } satisfies WorkItemAdded,
          201,
        ),
    });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => n.text)).toEqual([
      "Added: Ship it",
      "It was created, but its id was not in Demo board's answer, so nothing after the create ran",
    ]);
  });

  it("has the Board load again once the sync the add started has ended", async () => {
    const user = userEvent.setup();
    // The sync status before the add, then once its sync has ended.
    mockApi({
      sync: (n) => (n === 1 ? SYNCED : { ...SYNCED, last_sync: "2026-12-31T10:05:00+01:00" }),
    });
    const onClose = vi.fn();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <BoardProbe />
          <AddWorkItemForm customerId={SHOP} onClose={onClose} />
        </QueryClientProvider>
      </FluentProvider>,
    );
    const form = inside(await findOverlay("New User Story"));
    await waitFor(() => expect(asked("/api/board")).toHaveLength(1));
    await user.type(form.input("Title"), "Ship it");
    expect(asked("/api/tracker/sync")).toHaveLength(1);

    await user.click(form.button("Add"));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    await waitFor(() => expect(asked("/api/tracker/sync")).toHaveLength(2));
    await waitFor(() => expect(asked("/api/board")).toHaveLength(2));
  });

  it("keeps the drawer open while it runs", async () => {
    const user = userEvent.setup();
    const added = later();
    mockApi({ add: () => added.response });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Add"));

    await waitFor(() => expect(form.button("Add")).toBeDisabled());
    expect(form.button("Cancel")).toBeDisabled();
    expect(form.button("Close")).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.queryByRole("alertdialog", { hidden: true })).toBeNull();

    await act(async () =>
      added.answer(json({ id: 1076, title: "Ship it", warnings: [], branch: null }, 201)),
    );
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
  });

  it("keeps the drawer open with the tracker's refusal, the form as it was", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => json({ detail: "Demo board says “Title is too long”" }, 409) });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Add"));

    expect(await form.q.findByText("Demo board says “Title is too long”")).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.input("Title")).toHaveValue("Ship it");
    expect(form.button("Add")).toBeEnabled();
    expect(notifications).toEqual([]);
  });

  it("keeps the drawer open with a value the choices lack", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => json({ detail: "'Gone' is not a state of User Story" }, 422) });
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Add"));

    expect(await form.q.findByText("'Gone' is not a state of User Story")).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
  });
});

describe("unsaved changes", () => {
  it("close at once with nothing changed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();

    await user.click(form.button("Cancel"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("make Cancel ask, Keep editing keeping them, Discard closing", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.type(form.input("Title"), "Ship it");

    await user.click(form.button("Cancel"));

    const question = form.q.getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Discard unsaved changes?");
    expect(question).toHaveTextContent("The new work item hasn’t been added yet.");
    await user.click(within(question).getByRole("button", { name: "Keep editing", hidden: true }));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.input("Title")).toHaveValue("Ship it");

    await user.click(form.button("Cancel"));
    await user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledOnce();
    expect(adds()).toEqual([]);
  });

  it("keep Esc and ✕ from closing: they ask the same", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderShop();
    await user.selectOptions(form.select("Priority"), "4");

    await user.keyboard("{Escape}");
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard unsaved changes?",
    );
    await user.click(form.button("Keep editing"));

    await user.click(form.button("Close"));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveTextContent(
      "The new work item hasn’t been added yet.",
    );
  });

  it("count a customer picked", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm({}, "New work item");

    await user.selectOptions(await form.findSelect("Customer"), "Demo Webshop");
    await user.click(form.button("Cancel"));

    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard unsaved changes?",
    );
  });
});
