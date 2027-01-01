import { FluentProvider, Toaster } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { CONNECTING_POLL_MS } from "../api/polling";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  ASSIGNEES,
  ContactsCard,
  DEFAULT_ASSIGNEE,
  FETCH_MEMBERS,
  TITLE as CARD_TITLE,
} from "./ContactsCard";
import {
  ADDED_ALREADY,
  CANCEL,
  CLOSE,
  FetchMembersDialog,
  IMPORT,
  LOAD_MEMBERS_ERROR,
  LOADING_MEMBERS,
  NO_MEMBERS,
} from "./FetchMembersDialog";

type Customer = components["schemas"]["ContactsCustomer"];
type People = components["schemas"]["CustomerPeople"];
type PeopleAdded = components["schemas"]["PeopleAdded"];
type TrackerMember = components["schemas"]["TrackerMember"];
type TrackerMembers = components["schemas"]["TrackerMembers"];

const MEMBERS = "/api/settings/work-items/contacts/members";
const PEOPLE = "/api/settings/work-items/contacts/people";

const SHOP: Customer = { customer_id: 6, customer: "Demo Webshop", tracker: "Demo tracker" };
const TITLE = "Members of Demo tracker";
const TEXT = "Tick the ones to add as assignees for Demo Webshop.";

/** The Demo's three people, Alex Demo an assignee already. */
const LISTED: TrackerMember[] = [
  { name: "Alex Demo", added: true },
  { name: "Robin Demo", added: false },
  { name: "Sam Demo", added: false },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function members(listed: TrackerMember[] = LISTED): Response {
  return json({ ...SHOP, members: listed } satisfies TrackerMembers);
}

/** The customer's lists once `names` are its assignees too. */
function peopleWith(names: string[]): People {
  return {
    ...SHOP,
    contacts: [],
    assignees: ["Alex Demo", ...names],
    default_assignee: "Alex Demo",
  };
}

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
}

interface Answers {
  /** GET …/members's answer, given how many times it was asked. */
  members?: (asked: number) => Response | Promise<Response>;
  /** POST …/people's answer, given the body sent. */
  add?: (body: Record<string, unknown>) => Response | Promise<Response>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(answers: Answers = {}) {
  calls = [];
  let asked = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      if (url.pathname === MEMBERS && method === "GET") {
        asked += 1;
        return answers.members ? answers.members(asked) : members();
      }
      if (url.pathname === PEOPLE && method === "POST") {
        if (answers.add) return answers.add(body);
        const names = body.names as string[];
        return json({ added: names.length, people: peopleWith(names) } satisfies PeopleAdded);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function asks(): Call[] {
  return calls.filter((call) => call.path === MEMBERS);
}

function imports(): Call[] {
  return calls.filter((call) => call.method === "POST");
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
});

/** The dialog for Demo Webshop, its members listed (unless `listed` is false). */
async function renderDialog(listed = true, client = createQueryClient()) {
  const onClose = vi.fn();
  const onImported = vi.fn();
  const view = render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>
        <FetchMembersDialog customer={SHOP} onImported={onImported} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const dialog = await findOverlay(TITLE);
  const q = within(dialog);
  const form = {
    view,
    onClose,
    onImported,
    dialog,
    q,
    box: (name: string) => q.getByRole("checkbox", { name, hidden: true }) as HTMLInputElement,
    boxes: () =>
      q
        .queryAllByRole("checkbox", { hidden: true })
        .map((box) => (box as HTMLInputElement).labels?.[0]?.textContent ?? ""),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    buttons: () => q.queryAllByRole("button", { hidden: true }).map((one) => one.textContent),
  };
  if (listed) await q.findByRole("checkbox", { name: "Sam Demo", hidden: true });
  return form;
}

describe("the members", () => {
  it("lists the tracker's people, the assignees already ticked and locked", async () => {
    mockApi();
    const form = await renderDialog();

    expect(form.dialog).toHaveAccessibleDescription(TEXT);
    expect(form.boxes()).toEqual(["Alex Demo", "Robin Demo", "Sam Demo"]);
    expect(form.box("Alex Demo")).toBeChecked();
    expect(form.box("Alex Demo")).toBeDisabled();
    expect(form.box("Alex Demo")).toHaveAccessibleDescription(ADDED_ALREADY);
    expect(form.box("Robin Demo")).not.toBeChecked();
    expect(form.box("Robin Demo")).toBeEnabled();
    expect(form.box("Robin Demo")).not.toHaveAccessibleDescription(ADDED_ALREADY);
    expect(form.buttons()).toEqual([CANCEL, IMPORT]);
    // Nothing ticked yet.
    expect(form.button(IMPORT)).toBeDisabled();
    expect(asks()).toEqual([
      { method: "GET", path: MEMBERS, query: { customer_id: "6" }, body: undefined },
    ]);
  });

  it("says it loads meanwhile", async () => {
    mockApi({ members: () => new Promise<Response>(() => {}) });
    const form = await renderDialog(false);

    expect(form.q.getByText(LOADING_MEMBERS)).toBeInTheDocument();
    expect(form.buttons()).toEqual([CANCEL]);
    await userEvent.setup().click(form.button(CANCEL));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("says No members found for a tracker that lists none", async () => {
    mockApi({ members: () => members([]) });
    const form = await renderDialog(false);

    expect(await form.q.findByText(NO_MEMBERS)).toBeInTheDocument();
    expect(form.boxes()).toEqual([]);
    expect(form.buttons()).toEqual([CLOSE]);
  });

  it("says why when the tracker is not connected", async () => {
    mockApi({ members: () => json({ detail: "Not connected to Demo tracker" }, 409) });
    const form = await renderDialog(false);

    expect(await form.q.findByText("Not connected to Demo tracker")).toBeInTheDocument();
    expect(form.q.getByText(LOAD_MEMBERS_ERROR)).toBeInTheDocument();
    expect(form.buttons()).toEqual([CLOSE]);
    await userEvent.setup().click(form.button(CLOSE));
    expect(form.onClose).toHaveBeenCalledOnce();
    // Not connected stays so: no asking again.
    expect(asks()).toHaveLength(1);
  });

  it("says it connects while the trackers do, and lists the members once they are there", async () => {
    mockApi({
      members: (asked) =>
        asked === 1 ? json({ detail: "Connecting to Demo tracker…" }, 409) : members(),
    });
    const form = await renderDialog(false);

    expect(await form.q.findByText("Connecting to Demo tracker…")).toBeInTheDocument();
    expect(form.q.queryByText(LOAD_MEMBERS_ERROR)).toBeNull();
    expect(form.buttons()).toEqual([CANCEL]);

    expect(
      await form.q.findByRole(
        "checkbox",
        { name: "Sam Demo", hidden: true },
        { timeout: CONNECTING_POLL_MS + 3000 },
      ),
    ).toBeInTheDocument();
    expect(form.q.queryByText("Connecting to Demo tracker…")).toBeNull();
    expect(asks()).toHaveLength(2);
  });

  it("asks again on each opening, in the same tab", async () => {
    mockApi();
    const client = createQueryClient();
    const first = await renderDialog(true, client);
    first.view.unmount();
    const again = await renderDialog(false, client);

    expect(await again.q.findByRole("checkbox", { name: "Sam Demo", hidden: true })).toBeEnabled();
    expect(asks()).toHaveLength(2);
  });
});

describe("Import selected", () => {
  it("adds the ticked ones as assignees, in the list's order, and closes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.click(form.box("Sam Demo"));
    await user.click(form.box("Robin Demo"));
    expect(form.button(IMPORT)).toBeEnabled();
    await user.click(form.button(IMPORT));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(texts()).toEqual(["Imported 2 member(s)"]);
    expect(notifications[0].intent).toBe("success");
    expect(form.onImported).toHaveBeenCalledWith(peopleWith(["Robin Demo", "Sam Demo"]));
    expect(imports()).toEqual([
      {
        method: "POST",
        path: PEOPLE,
        query: {},
        body: { customer_id: 6, field: "assignees", names: ["Robin Demo", "Sam Demo"] },
      },
    ]);
  });

  it("sends only what is ticked when it runs", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.click(form.box("Robin Demo"));
    await user.click(form.box("Sam Demo"));
    await user.click(form.box("Robin Demo"));
    await user.click(form.button(IMPORT));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(imports().map((call) => call.body?.names)).toEqual([["Sam Demo"]]);
    expect(texts()).toEqual(["Imported 1 member(s)"]);
  });

  it("counts what the API added: one added meanwhile is not counted", async () => {
    const user = userEvent.setup();
    mockApi({
      add: () =>
        json({ added: 1, people: peopleWith(["Robin Demo", "Sam Demo"]) } satisfies PeopleAdded),
    });
    const form = await renderDialog();

    await user.click(form.box("Robin Demo"));
    await user.click(form.box("Sam Demo"));
    await user.click(form.button(IMPORT));

    await waitFor(() => expect(texts()).toEqual(["Imported 1 member(s)"]));
  });

  it("stays open with the refusal's message, the ticks kept", async () => {
    const user = userEvent.setup();
    const refusal =
      "Your devops_contacts.yml could not be read, so nothing was saved: fix or remove it, " +
      "then save again";
    mockApi({ add: () => json({ detail: refusal }, 409) });
    const form = await renderDialog();

    await user.click(form.box("Sam Demo"));
    await user.click(form.button(IMPORT));

    expect(await form.q.findByText(refusal)).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.onImported).not.toHaveBeenCalled();
    expect(texts()).toEqual([]);
    expect(form.box("Sam Demo")).toBeChecked();
    expect(form.button(IMPORT)).toBeEnabled();
  });

  it("can't be closed while it runs", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => new Promise<Response>(() => {}) });
    const form = await renderDialog();

    await user.click(form.box("Sam Demo"));
    await user.click(form.button(IMPORT));

    await waitFor(() => expect(form.button(IMPORT)).toBeDisabled());
    expect(form.button(CANCEL)).toBeDisabled();
    expect(form.box("Robin Demo")).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(form.onClose).not.toHaveBeenCalled();
  });
});

describe("closing", () => {
  it("Cancel and Esc close it, importing nothing", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.click(form.button(CANCEL));
    expect(form.onClose).toHaveBeenCalledOnce();

    await user.keyboard("{Escape}");
    expect(form.onClose).toHaveBeenCalledTimes(2);
    expect(imports()).toEqual([]);
  });

  it("closes on a click beside it only while nothing is ticked", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();
    const backdrop = () => document.querySelector(".fui-DialogSurface__backdrop")!;

    await user.click(form.box("Sam Demo"));
    fireEvent.click(backdrop());
    expect(form.onClose).not.toHaveBeenCalled();

    await user.click(form.box("Sam Demo"));
    fireEvent.click(backdrop());
    expect(form.onClose).toHaveBeenCalledOnce();
  });
});

describe("in the Contacts and assignees card", () => {
  const CONTACTS = "/api/settings/work-items/contacts";

  /**
   * The card's API: the customers, Demo Webshop's lists (Alex Demo its one assignee), its
   * members and the import. The lists' second read waits for the test to answer it, with the
   * lists as they were before the import.
   */
  function mockCard() {
    calls = [];
    let reads = 0;
    let answerHeld: (response: Response) => void = () => {};
    const held: { signal?: AbortSignal } = {};
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (input, init) => {
        const url = new URL(String(input), "http://localhost");
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
        if (url.pathname === CONTACTS && method === "GET") {
          if (!url.searchParams.has("customer_id")) {
            return json({ customers: [SHOP], people: null });
          }
          reads += 1;
          if (reads === 2) {
            held.signal = init?.signal ?? undefined;
            return new Promise<Response>((resolve) => (answerHeld = resolve));
          }
          return json({ customers: [SHOP], people: peopleWith([]) });
        }
        if (url.pathname === MEMBERS && method === "GET") return members();
        if (url.pathname === PEOPLE && method === "POST") {
          const names = body.names as string[];
          return json({ added: names.length, people: peopleWith(names) } satisfies PeopleAdded);
        }
        return json({ detail: "Not found" }, 404);
      }),
    );
    return {
      reads: () => reads,
      held,
      /** The held read answers: the lists from before the import. */
      answer: () => answerHeld(json({ customers: [SHOP], people: peopleWith([]) })),
    };
  }

  /** The names the card's Assignees show as chips. */
  function assignees(): string[] {
    const card = screen.getByRole("region", { name: CARD_TITLE, hidden: true });
    const list = within(card).getByRole("group", { name: ASSIGNEES, hidden: true });
    return within(list)
      .queryAllByRole("button", { name: /^Remove /, hidden: true })
      .map((button) => button.getAttribute("aria-label")!.replace(/^Remove /, ""));
  }

  it("cancels a read of the lists on its way, so it can't put back the ones from before", async () => {
    const user = userEvent.setup();
    const api = mockCard();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <ContactsCard />
          <Toaster />
        </QueryClientProvider>
      </FluentProvider>,
    );
    await screen.findByRole("combobox", { name: DEFAULT_ASSIGNEE, hidden: true });
    expect(assignees()).toEqual(["Alex Demo"]);
    await user.click(screen.getByRole("button", { name: FETCH_MEMBERS, hidden: true }));
    const dialog = await findOverlay(TITLE);
    await user.click(await within(dialog).findByRole("checkbox", { name: "Sam Demo", hidden: true }));

    // The window gets the focus back: the card asks for the lists again, and that read waits.
    act(() => {
      window.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(api.reads()).toBe(2));
    await user.click(within(dialog).getByRole("button", { name: IMPORT, hidden: true }));

    await waitFor(() => expect(texts()).toEqual(["Imported 1 member(s)"]));
    await waitFor(() => expect(assignees()).toEqual(["Alex Demo", "Sam Demo"]));
    expect(api.held.signal?.aborted).toBe(true);
    // The read cancelled answers late, with the lists from before: they are not taken.
    await act(async () => {
      api.answer();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(assignees()).toEqual(["Alex Demo", "Sam Demo"]);
  });
});
