import { FluentProvider, Toaster } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  ADD,
  ASSIGNEES,
  ASSIGNEES_HELP,
  CONTACTS,
  CONTACTS_HELP,
  CONTACTS_PLACEHOLDER,
  ContactsCard,
  CUSTOMER,
  DEFAULT_ASSIGNEE,
  DEFAULT_HELP,
  FETCH_MEMBERS,
  INTRO,
  NO_CUSTOMERS,
  NO_DEFAULT,
  NONE_YET,
  TITLE,
} from "./ContactsCard";
import { IMPORT } from "./FetchMembersDialog";

type Customer = components["schemas"]["ContactsCustomer"];
type People = components["schemas"]["CustomerPeople"];
type ContactsSettings = components["schemas"]["ContactsSettings"];
type PeopleAdded = components["schemas"]["PeopleAdded"];
type TrackerMembers = components["schemas"]["TrackerMembers"];

const PATH = "/api/settings/work-items/contacts";
const PEOPLE = `${PATH}/people`;
const DEFAULT = `${PATH}/default-assignee`;
const MEMBERS = `${PATH}/members`;

const SHOP = 6;
const ACME = 9;

/** The user's customers linked to a tracker, in the Time Tracker's order. */
const CUSTOMERS: Customer[] = [
  { customer_id: SHOP, customer: "Demo Webshop", tracker: "Demo tracker" },
  { customer_id: ACME, customer: "Acme Analytics", tracker: "Acme Jira" },
];

/** The Demo's three people (src/trackers/demo.py's PEOPLE). */
const DEMO_PEOPLE = ["Alex Demo", "Robin Demo", "Sam Demo"];

interface Lists {
  contacts: string[];
  assignees: string[];
  default_assignee: string | null;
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
  query: Record<string, string>;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};
/** The server's devops_contacts.yml, by customer: what a test may change behind the card's back. */
let stored: Record<number, Lists> = {};

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

function reads(): Call[] {
  return calls.filter((call) => call.method === "GET");
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

interface Answers {
  /** The customers GET answers (else CUSTOMERS). */
  customers?: Customer[];
  /** A change's answer, instead of making it. */
  write?: (call: Call) => Response | undefined;
}

/**
 * The API, as the server keeps the contacts: each GET answers the customers
 * and, with customer_id, that customer's lists; a change makes it and answers
 * the lists after it, removing the default assignee from the Assignees
 * leaves no default, and a default must be one of the assignees.
 */
function mockApi(answers: Answers = {}) {
  calls = [];
  stored = {
    [SHOP]: {
      contacts: ["Kim Contact"],
      assignees: ["Alex Demo", "Robin Demo"],
      default_assignee: "Alex Demo",
    },
    [ACME]: { contacts: [], assignees: [], default_assignee: null },
  };
  const customers = answers.customers ?? CUSTOMERS;
  const people = (id: number): People => {
    const customer = customers.find((one) => one.customer_id === id)!;
    return { ...customer, ...structuredClone(stored[id]) };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const query = Object.fromEntries(url.searchParams);
      const call = { method, path: url.pathname, query, body };
      calls.push(call);
      const id = Number(query.customer_id ?? body?.customer_id);
      if (url.pathname === PATH && method === "GET") {
        if (query.customer_id === undefined) {
          return json({ customers, people: null } satisfies ContactsSettings);
        }
        if (!customers.some((one) => one.customer_id === id)) {
          return json({ detail: "No such customer" }, 404);
        }
        return json({ customers, people: people(id) } satisfies ContactsSettings);
      }
      if (url.pathname === MEMBERS && method === "GET") {
        const customer = customers.find((one) => one.customer_id === id)!;
        return json({
          ...customer,
          members: DEMO_PEOPLE.map((name) => ({
            name,
            added: stored[id].assignees.includes(name),
          })),
        } satisfies TrackerMembers);
      }
      const refused = answers.write?.(call);
      if (refused) return refused;
      if (url.pathname === PEOPLE && method === "POST") {
        const listed = stored[id][body.field as "contacts" | "assignees"];
        let added = 0;
        for (const name of body.names as string[]) {
          if (!listed.includes(name)) {
            listed.push(name);
            added += 1;
          }
        }
        return json({ added, people: people(id) } satisfies PeopleAdded);
      }
      if (url.pathname === PEOPLE && method === "DELETE") {
        const field = query.field as "contacts" | "assignees";
        stored[id][field] = stored[id][field].filter((name) => name !== query.name);
        if (field === "assignees" && stored[id].default_assignee === query.name) {
          stored[id].default_assignee = null;
        }
        return json(people(id));
      }
      if (url.pathname === DEFAULT && method === "PUT") {
        const name = (body.name as string | null) || null;
        if (name !== null && !stored[id].assignees.includes(name)) {
          return json({ detail: `${name} is not one of the assignees` }, 422);
        }
        stored[id].default_assignee = name;
        return json(people(id));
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

/**
 * The card on a page of its own, as a reload gives it: a new query cache. With
 * the shell's Toaster, as on every page of the app: Fluent's focus manager
 * (Tabster) lives while one of its users is on the page. Without it the Fetch
 * members dialog was its only user, and closing the dialog disposed it with
 * the aria-hidden it had put on the rest of the page (seen on a busy test
 * worker; src/board/DoneZone.test.tsx has the same).
 */
function renderCard() {
  return render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <ContactsCard />
        <Toaster />
      </QueryClientProvider>
    </FluentProvider>,
  );
}

function card(): HTMLElement {
  return screen.getByRole("region", { name: TITLE });
}

/** The card, the first customer's lists loaded. */
async function renderLoaded() {
  const view = renderCard();
  await within(card()).findByRole("combobox", { name: DEFAULT_ASSIGNEE });
  return view;
}

function select(name: string): HTMLSelectElement {
  return within(card()).getByRole("combobox", { name }) as HTMLSelectElement;
}

/** The texts a select offers, in order. */
function optionTexts(name: string): string[] {
  return [...select(name).options].map((option) => option.textContent ?? "");
}

/** One list: the group its label names. */
function list(name: string): HTMLElement {
  return within(card()).getByRole("group", { name });
}

/** The names a list shows as chips, in order. */
function chips(name: string): string[] {
  return within(list(name))
    .queryAllByRole("button", { name: /^Remove / })
    .map((button) => button.getAttribute("aria-label")!.replace(/^Remove /, ""));
}

function input(name: string): HTMLInputElement {
  return within(list(name)).getByRole("textbox", { name: `Add to ${name}` }) as HTMLInputElement;
}

function button(where: HTMLElement, name: string): HTMLElement {
  return within(where).getByRole("button", { name });
}

describe("the card", () => {
  it("opens on the first customer, with its lists, its default and nothing else to do", async () => {
    mockApi();
    await renderLoaded();

    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
    expect(card()).toHaveTextContent(INTRO);
    expect(select(CUSTOMER)).toHaveValue(String(SHOP));
    expect(optionTexts(CUSTOMER)).toEqual(["Demo Webshop", "Acme Analytics"]);

    expect(list(CONTACTS)).toHaveAccessibleDescription(CONTACTS_HELP);
    expect(chips(CONTACTS)).toEqual(["Kim Contact"]);
    expect(input(CONTACTS)).toHaveAttribute("placeholder", CONTACTS_PLACEHOLDER);
    expect(list(ASSIGNEES)).toHaveAccessibleDescription(ASSIGNEES_HELP);
    expect(chips(ASSIGNEES)).toEqual(["Alex Demo", "Robin Demo"]);
    expect(input(ASSIGNEES)).toHaveAttribute(
      "placeholder",
      "Name or e-mail, as Demo tracker knows them",
    );
    // Fetch members belongs to the Assignees alone.
    expect(button(list(ASSIGNEES), FETCH_MEMBERS)).toBeEnabled();
    expect(within(list(CONTACTS)).queryByRole("button", { name: FETCH_MEMBERS })).toBeNull();
    expect(button(list(CONTACTS), ADD)).toBeDisabled();

    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("Alex Demo");
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([NO_DEFAULT, "Alex Demo", "Robin Demo"]);
    expect(select(DEFAULT_ASSIGNEE)).toHaveAccessibleDescription(DEFAULT_HELP);

    // No Add customer, Delete customer or Reset contacts (decision 57's Q2, Q3).
    const buttons = within(card())
      .getAllByRole("button")
      .map((one) => one.textContent || one.getAttribute("aria-label"));
    expect(buttons).toEqual([
      "Remove Kim Contact",
      ADD,
      "Remove Alex Demo",
      "Remove Robin Demo",
      ADD,
      FETCH_MEMBERS,
    ]);
    expect(reads().map((call) => call.query)).toEqual([{}, { customer_id: String(SHOP) }]);
  });

  it("shows another customer's own lists, None added yet. where it has none", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select(CUSTOMER), String(ACME));

    await waitFor(() => expect(chips(ASSIGNEES)).toEqual([]));
    expect(within(list(CONTACTS)).getByText(NONE_YET)).toBeInTheDocument();
    expect(within(list(ASSIGNEES)).getByText(NONE_YET)).toBeInTheDocument();
    expect(input(ASSIGNEES)).toHaveAttribute(
      "placeholder",
      "Name or e-mail, as Acme Jira knows them",
    );
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("");
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([NO_DEFAULT]);
    expect(reads().at(-1)?.query).toEqual({ customer_id: String(ACME) });
  });

  it("says so when no customer is linked to a tracker", async () => {
    mockApi({ customers: [] });
    renderCard();

    expect(await within(card()).findByText(NO_CUSTOMERS)).toBeInTheDocument();
    expect(within(card()).queryByRole("combobox")).toBeNull();
  });

  it("says it loads, and shows the API's error when the customers do not load", async () => {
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
});

describe("adding and removing", () => {
  it("adds a name typed to its list, by Add or Enter, the input emptied", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(input(CONTACTS), "  Pat Contact ");
    expect(button(list(CONTACTS), ADD)).toBeEnabled();
    await user.click(button(list(CONTACTS), ADD));

    await waitFor(() => expect(chips(CONTACTS)).toEqual(["Kim Contact", "Pat Contact"]));
    expect(input(CONTACTS)).toHaveValue("");
    // The cursor stays in the input, for the next name.
    expect(input(CONTACTS)).toHaveFocus();
    expect(button(list(CONTACTS), ADD)).toBeDisabled();

    await user.type(input(ASSIGNEES), "Sam Demo{Enter}");

    await waitFor(() => expect(chips(ASSIGNEES)).toEqual(["Alex Demo", "Robin Demo", "Sam Demo"]));
    expect(input(ASSIGNEES)).toHaveValue("");
    // A new assignee can be the default.
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([
      NO_DEFAULT,
      "Alex Demo",
      "Robin Demo",
      "Sam Demo",
    ]);
    expect(writes()).toEqual([
      {
        method: "POST",
        path: PEOPLE,
        query: {},
        body: { customer_id: SHOP, field: "contacts", names: ["Pat Contact"] },
      },
      {
        method: "POST",
        path: PEOPLE,
        query: {},
        body: { customer_id: SHOP, field: "assignees", names: ["Sam Demo"] },
      },
    ]);
    // The chip says it: no toast.
    expect(texts()).toEqual([]);
  });

  it("offers no Add for spaces alone or a name the list has", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(input(CONTACTS), "   ");
    expect(button(list(CONTACTS), ADD)).toBeDisabled();
    await user.type(input(CONTACTS), "{Enter}");
    await user.type(input(ASSIGNEES), "Robin Demo{Enter}");
    expect(button(list(ASSIGNEES), ADD)).toBeDisabled();

    expect(writes()).toEqual([]);
    expect(input(ASSIGNEES)).toHaveValue("Robin Demo");
  });

  it("offers no Add for a name the list has in another letter case: one person", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(input(ASSIGNEES), "  robin DEMO {Enter}");
    expect(button(list(ASSIGNEES), ADD)).toBeDisabled();
    await user.type(input(CONTACTS), "KIM CONTACT{Enter}");
    expect(button(list(CONTACTS), ADD)).toBeDisabled();
    expect(writes()).toEqual([]);
    expect(chips(ASSIGNEES)).toEqual(["Alex Demo", "Robin Demo"]);
    expect(chips(CONTACTS)).toEqual(["Kim Contact"]);

    // Another name is another person, whatever its case.
    await user.clear(input(CONTACTS));
    await user.type(input(CONTACTS), "kim contacts");
    expect(button(list(CONTACTS), ADD)).toBeEnabled();
  });

  it("removes a person by their ✕: Removed <name>.", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.click(button(list(CONTACTS), "Remove Kim Contact"));

    await waitFor(() => expect(texts()).toEqual(["Removed Kim Contact."]));
    expect(notifications[0].intent).toBe("success");
    expect(chips(CONTACTS)).toEqual([]);
    expect(within(list(CONTACTS)).getByText(NONE_YET)).toBeInTheDocument();
    expect(writes()).toEqual([
      {
        method: "DELETE",
        path: PEOPLE,
        query: { customer_id: String(SHOP), field: "contacts", name: "Kim Contact" },
        body: undefined,
      },
    ]);
    // The default assignee is not a contact: it stays.
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("Alex Demo");
  });

  it("keeps the text typed while another customer shows", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(input(CONTACTS), "Rita Moss");
    await user.selectOptions(select(CUSTOMER), String(ACME));
    await waitFor(() => expect(chips(ASSIGNEES)).toEqual([]));

    expect(input(CONTACTS)).toHaveValue("Rita Moss");
    await user.click(button(list(CONTACTS), ADD));

    await waitFor(() => expect(chips(CONTACTS)).toEqual(["Rita Moss"]));
    expect(writes().map((call) => call.body)).toEqual([
      { customer_id: ACME, field: "contacts", names: ["Rita Moss"] },
    ]);
  });
});

describe("the default assignee", () => {
  it("is saved when chosen, None too", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select(DEFAULT_ASSIGNEE), "Robin Demo");

    await waitFor(() => expect(texts()).toEqual(["Default assignee saved for Demo Webshop."]));
    expect(notifications[0].intent).toBe("success");
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("Robin Demo");

    await user.selectOptions(select(DEFAULT_ASSIGNEE), "");

    await waitFor(() => expect(texts()).toHaveLength(2));
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("");
    expect(writes()).toEqual([
      { method: "PUT", path: DEFAULT, query: {}, body: { customer_id: SHOP, name: "Robin Demo" } },
      { method: "PUT", path: DEFAULT, query: {}, body: { customer_id: SHOP, name: null } },
    ]);
    expect(stored[SHOP].default_assignee).toBeNull();
  });

  it("is cleared by removing that person from the Assignees", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.click(button(list(ASSIGNEES), "Remove Alex Demo"));

    await waitFor(() => expect(texts()).toEqual(["Removed Alex Demo."]));
    expect(chips(ASSIGNEES)).toEqual(["Robin Demo"]);
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("");
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([NO_DEFAULT, "Robin Demo"]);
    // The API clears it: the card sends nothing more.
    expect(writes().map((call) => call.method)).toEqual(["DELETE"]);
  });

  it("says why when refused, and shows the lists as they are now", async () => {
    const user = userEvent.setup();
    mockApi({
      write: (call) => {
        if (call.path !== DEFAULT) return undefined;
        // Another tab took Robin Demo out meanwhile.
        stored[SHOP].assignees = ["Alex Demo"];
        return json({ detail: "Robin Demo is not one of Demo Webshop's assignees" }, 422);
      },
    });
    await renderLoaded();

    await user.selectOptions(select(DEFAULT_ASSIGNEE), "Robin Demo");

    await waitFor(() =>
      expect(texts()).toEqual(["Robin Demo is not one of Demo Webshop's assignees"]),
    );
    expect(notifications[0].intent).toBe("error");
    await waitFor(() => expect(chips(ASSIGNEES)).toEqual(["Alex Demo"]));
    expect(select(DEFAULT_ASSIGNEE)).toHaveValue("Alex Demo");
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([NO_DEFAULT, "Alex Demo"]);
  });
});

describe("a refused change", () => {
  it("is an error toast, the text typed kept", async () => {
    const user = userEvent.setup();
    const refusal =
      "Your devops_contacts.yml could not be read, so nothing was saved: fix or remove it, " +
      "then save again";
    mockApi({ write: () => json({ detail: refusal }, 409) });
    await renderLoaded();

    await user.type(input(CONTACTS), "Pat Contact{Enter}");

    await waitFor(() => expect(texts()).toEqual([refusal]));
    expect(notifications[0].intent).toBe("error");
    expect(input(CONTACTS)).toHaveValue("Pat Contact");
    expect(chips(CONTACTS)).toEqual(["Kim Contact"]);

    await user.click(button(list(ASSIGNEES), "Remove Robin Demo"));

    await waitFor(() => expect(texts()).toEqual([refusal, refusal]));
    expect(chips(ASSIGNEES)).toEqual(["Alex Demo", "Robin Demo"]);
  });
});

describe("Fetch members", () => {
  it("imports the ticked members into the shown customer's Assignees", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.click(button(list(ASSIGNEES), FETCH_MEMBERS));
    const dialog = await findOverlay("Members of Demo tracker");
    const q = within(dialog);
    const sam = await q.findByRole("checkbox", { name: "Sam Demo", hidden: true });
    // The two assignees already: ticked and locked.
    expect(q.getByRole("checkbox", { name: "Alex Demo", hidden: true })).toBeDisabled();
    expect(q.getByRole("checkbox", { name: "Robin Demo", hidden: true })).toBeChecked();
    await user.click(sam);
    await user.click(q.getByRole("button", { name: IMPORT, hidden: true }));

    await waitFor(() => expect(texts()).toEqual(["Imported 1 member(s)"]));
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    // Waited for: Fluent's focus manager gives the page back a moment after (up to 250 ms).
    await waitFor(() => expect(chips(ASSIGNEES)).toEqual(["Alex Demo", "Robin Demo", "Sam Demo"]));
    expect(optionTexts(DEFAULT_ASSIGNEE)).toEqual([
      NO_DEFAULT,
      "Alex Demo",
      "Robin Demo",
      "Sam Demo",
    ]);
    expect(writes()).toEqual([
      {
        method: "POST",
        path: PEOPLE,
        query: {},
        body: { customer_id: SHOP, field: "assignees", names: ["Sam Demo"] },
      },
    ]);
    expect(
      reads()
        .filter((call) => call.path === MEMBERS)
        .map((call) => call.query),
    ).toEqual([{ customer_id: String(SHOP) }]);
  });

  it("asks for the shown customer's members", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(select(CUSTOMER), String(ACME));
    await waitFor(() => expect(chips(ASSIGNEES)).toEqual([]));
    await user.click(button(list(ASSIGNEES), FETCH_MEMBERS));

    const dialog = await findOverlay("Members of Acme Jira");
    expect(
      await within(dialog).findByRole("checkbox", { name: "Alex Demo", hidden: true }),
    ).toBeEnabled();
    expect(dialog).toHaveTextContent("Tick the ones to add as assignees for Acme Analytics.");
    expect(reads().at(-1)).toMatchObject({ path: MEMBERS, query: { customer_id: String(ACME) } });
  });
});
