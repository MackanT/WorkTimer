import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import type { BoardTab, BoardTabs } from "../board/useBoard";
import { setNotifier, type Notification } from "../shell/notify";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { CHOOSE_IMAGE, INSERT_IMAGE, UPLOADING_IMAGE } from "./DescriptionField";
import { FormHost, FormOpener } from "./FormHost";
import { WorkItemForm } from "./WorkItemForm";

type WorkItemDetail = components["schemas"]["WorkItemDetail"];
type WorkItemUpdated = components["schemas"]["WorkItemUpdated"];
type WorkItemBranches = components["schemas"]["WorkItemBranches"];

const SHOP = 6;
const HELP = 7;
const ACME = 8;

function tab(key: string, customerId: number, more: Partial<BoardTab> = {}): BoardTab {
  const [customer, project = null] = key.split(" · ");
  return {
    key,
    label: key,
    customer_id: customerId,
    customer,
    project,
    color: "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types: ["Task", "User Story", "Feature", "Epic"],
    preferred_type: "User Story",
    moves_state: ["Task"],
    ...more,
  };
}

/** GET /api/board: Webshop's two projects, the Helpdesk and a Jira customer without a colour. */
const TABS: BoardTabs = {
  state: "ready",
  syncing: false,
  tabs: [
    tab("Demo Webshop · Data Platform", SHOP, { color: "#a3e635" }),
    tab("Demo Webshop · Webshop", SHOP, { color: "#a3e635" }),
    tab("Demo Helpdesk", HELP, { color: "#a78bfa", moves_state: [] }),
    tab("Acme", ACME, { color: null, kind: "jira", tracker: "Acme Jira", moves_state: [] }),
  ],
  combined_levels: ["Epics", "Features", "Working items", "Tasks"],
};

/** Webshop's story in the Done half of Active (Azure's fields, on the Demo). */
const STORY: WorkItemDetail = {
  customer_id: SHOP,
  customer: "Demo Webshop",
  project: "Webshop",
  id: 113,
  type: "User Story",
  title: "Suggest products while typing",
  parent: { id: 112, type: "Feature", title: "Search suggestions" },
  state: "Active",
  column: "Active",
  done_half: true,
  assignee: "Sam Demo",
  priority: 2,
  description: "Suggest products while typing.",
  tracker: "Demo board",
  kind: "demo",
  connected: true,
  branches: true,
  message: null,
  state_options: ["New", "Active", "Resolved", "Closed", "Removed"],
  column_options: ["New", "Active", "Resolved", "Closed"],
  // The template's default assignee comes first for a customer the contacts list doesn't name.
  assignee_options: ["unassigned", "Alex Demo", "Sam Demo"],
};

/** A Jira item: its status is its column, no board columns offered. */
const JIRA: WorkItemDetail = {
  ...STORY,
  customer_id: ACME,
  customer: "Acme",
  project: null,
  id: 102,
  type: "Story",
  title: "ACME-119 Reset a password",
  parent: null,
  state: "In Review",
  column: "In Review",
  done_half: false,
  assignee: null,
  priority: 3,
  tracker: "Acme Jira",
  kind: "jira",
  branches: false,
  state_options: ["To Do", "In Progress", "In Review", "Done"],
  column_options: [],
  assignee_options: ["lena@acme.example"],
};

/** The Demo's Jira-like Helpdesk: its kind is the Demo's, its status still its column. */
const HELPDESK: WorkItemDetail = {
  ...JIRA,
  customer_id: HELP,
  customer: "Demo Helpdesk",
  project: "Helpdesk",
  title: "HELP-119 Reset a password",
  tracker: "Demo board",
  kind: "demo",
};

/** An Azure task: the task level, no board column. */
const TASK: WorkItemDetail = {
  ...STORY,
  id: 104,
  type: "Task",
  title: "Build the summary component",
  parent: { id: 103, type: "User Story", title: "Show the order summary" },
  state: "Active",
  column: null,
  done_half: false,
  tracker: "Granvik DevOps",
  kind: "devops",
  state_options: ["New", "Active", "Closed"],
  column_options: [],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** What the form asked, by method and path, with the JSON it sent (an image: its query). */
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
  query?: Record<string, string>;
}

interface Answers {
  /** GET /api/work-items/{customer_id}/{item_id}'s answer. */
  detail?: () => Response;
  /** PATCH's answer, given the body sent. */
  update?: (body: Record<string, unknown>) => Response;
  /** POST /api/work-item-images's answer (the n-th image); else its URL in the tracker. */
  image?: (n: number) => Response | Promise<Response>;
  /** POST …/branches's answer, given the body sent; else the branch made and linked. */
  branch?: (body: Record<string, unknown>) => Response;
}

/** GET …/branches: what a branch for the item can be made of (the Demo Webshop's). */
const BRANCHES: WorkItemBranches = {
  repositories: [
    { id: "repo-shop", name: "webshop", default_branch: "main", branches: ["main", "develop"] },
    { id: "repo-infra", name: "webshop-infra", default_branch: "main", branches: ["main"] },
  ],
  suggested: "story/113-suggest-products-while-typing",
  message: null,
};

/** The tracker's URL for the n-th image uploaded (an Azure DevOps attachment's shape). */
function imageUrl(n: number): string {
  return `https://demo.invalid/_apis/wit/attachments/0000000${n}-0000-4000-8000-000000000000`;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** An update's answer: what was sent, by the keys sent, and the item as it is now. */
function updated(
  detail: WorkItemDetail,
  body: Record<string, unknown>,
  more: Partial<WorkItemUpdated> = {},
) {
  return json({
    sent: Object.keys(body) as WorkItemUpdated["sent"],
    warning: null,
    message: `#${detail.id} updated`,
    item: { ...detail, ...body },
    ...more,
  } satisfies WorkItemUpdated);
}

function mockApi(detail: WorkItemDetail, answers: Answers = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      // JSON; an image's body is the image itself.
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (method === "POST" && url.pathname === "/api/work-item-images") {
        calls.push({ method, path: url.pathname, query: Object.fromEntries(url.searchParams) });
        const n = calls.filter((call) => call.path === url.pathname).length;
        return answers.image ? answers.image(n) : json({ url: imageUrl(n) }, 201);
      }
      calls.push({ method, path: url.pathname, body });
      if (method === "GET" && url.pathname === "/api/board") return json(TABS);
      const own = `/api/work-items/${detail.customer_id}/${detail.id}`;
      if (url.pathname === own && method === "GET") {
        return answers.detail ? answers.detail() : json(detail);
      }
      if (url.pathname === own && method === "PATCH") {
        return answers.update ? answers.update(body) : updated(detail, body);
      }
      if (url.pathname === `${own}/branches` && method === "GET") return json(BRANCHES);
      if (url.pathname === `${own}/branches` && method === "POST") {
        if (answers.branch) return answers.branch(body);
        return json(
          { name: body.name, repository: "webshop", warning: null, message: "Branch made" },
          201,
        );
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

/** The times the item's detail was asked for. */
function details(): Call[] {
  const detail = /^\/api\/work-items\/\d+\/\d+$/;
  return calls.filter((call) => call.method === "GET" && detail.test(call.path));
}

/** The times the board's tabs were asked for (GET /api/board): loaded again by invalidateBoard. */
function boards(): Call[] {
  return calls.filter((call) => call.method === "GET" && call.path === "/api/board");
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

/** The form for `detail`, loaded; `name` is the drawer's (its title, once loaded). */
async function renderForm(detail: WorkItemDetail, name = detail.title) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <WorkItemForm item={{ customerId: detail.customer_id, id: detail.id }} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(name);
  return { onClose, drawer, ...inside(drawer) };
}

function inside(drawer: HTMLElement) {
  const q = within(drawer);
  return {
    q,
    select: (name: string) => q.getByRole("combobox", { name, hidden: true }) as HTMLSelectElement,
    querySelect: (name: string) => q.queryByRole("combobox", { name, hidden: true }),
    selects: () =>
      q
        .getAllByRole("combobox", { hidden: true })
        .map((select) => select.getAttribute("aria-label") ?? labelOf(select)),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    textarea: () =>
      q.getByRole("textbox", { name: "Description", hidden: true }) as HTMLTextAreaElement,
    comment: () =>
      q.getByRole("textbox", { name: "Add a comment", hidden: true }) as HTMLTextAreaElement,
    tab: (name: string) =>
      within(q.getByRole("tablist", { name: "Description", hidden: true })).getByRole("tab", {
        name,
        hidden: true,
      }),
    picker: () => q.getByLabelText<HTMLInputElement>(CHOOSE_IMAGE),
    sends: () => drawer.ownerDocument.querySelector(".fui-DrawerFooter")?.textContent ?? "",
  };
}

/** A select's label, as its Field gives it. */
function labelOf(select: HTMLElement): string {
  const ids = (select.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
  const byIds = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
  if (byIds) return byIds.trim();
  return document.querySelector(`label[for="${select.id}"]`)?.textContent?.trim() ?? "";
}

/** The texts a select offers, in order. */
function optionTexts(select: HTMLSelectElement): string[] {
  return [...select.options].map((option) => option.textContent ?? "");
}

describe("the header", () => {
  it("has the priority dot, id and type, the customer's badge, the title and Open in", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    expect(form.q.getByRole("img", { name: "Priority: High", hidden: true })).toBeInTheDocument();
    expect(form.drawer).toHaveTextContent("#113 · User Story");
    // Its project's tab: Webshop, not the customer's first tab.
    const badge = form.drawer.querySelector("[data-badge]");
    expect(badge).toHaveTextContent("Demo Webshop · Webshop");
    expect(badge?.querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#a3e635" });
    expect(form.q.getByRole("heading", { name: STORY.title, hidden: true })).toBeInTheDocument();
    const open = form.q.getByRole("link", { name: "Open in Demo", hidden: true });
    expect(open).toHaveAttribute("href", "/api/work-items/6/113/open");
    expect(open).toHaveAttribute("target", "_blank");
  });

  it("names Jira, has no dot without a colour, and none without a priority", async () => {
    const item = { ...JIRA, priority: null };
    mockApi(item);
    const form = await renderForm(item);

    expect(form.q.getByRole("link", { name: "Open in Jira", hidden: true })).toBeInTheDocument();
    expect(form.drawer.querySelector("[data-badge]")).toHaveTextContent("Acme");
    expect(form.drawer.querySelector("[data-badge] [data-dot]")).toBeNull();
    expect(form.q.queryByRole("img", { name: /^Priority/, hidden: true })).toBeNull();
    // No priority: the field says None until one is chosen.
    expect(form.select("Priority").selectedOptions[0]).toHaveTextContent("None");
  });

  it("says Open in its tracker when the customer has none any more", async () => {
    const item = { ...STORY, kind: null, tracker: null };
    mockApi(item);
    const form = await renderForm(item);

    const open = form.q.getByRole("link", { name: "Open in its tracker", hidden: true });
    expect(open).toBeInTheDocument();
  });
});

describe("the fields", () => {
  it("are Azure's State, Board column, Assigned To and Priority, with their values", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    expect(form.selects()).toEqual(["State", "Board column", "Assigned To", "Priority"]);
    expect(form.select("State").value).toBe("Active");
    expect(optionTexts(form.select("State"))).toEqual(STORY.state_options);
    expect(form.select("Board column").value).toBe("Active");
    expect(optionTexts(form.select("Board column"))).toEqual(STORY.column_options);
    expect(form.select("Priority").value).toBe("2");
    expect(optionTexts(form.select("Priority"))).toEqual([
      "1 · Critical",
      "2 · High",
      "3 · Medium",
      "4 · Low",
    ]);
  });

  it("are Jira's Status, Assigned To and Priority", async () => {
    mockApi(JIRA);
    const form = await renderForm(JIRA);

    expect(form.selects()).toEqual(["Status", "Assigned To", "Priority"]);
    expect(form.select("Status").value).toBe("In Review");
    expect(optionTexts(form.select("Status"))).toEqual(JIRA.state_options);
  });

  it("are Jira's on the Demo's Helpdesk, whose status is its column", async () => {
    mockApi(HELPDESK);
    const form = await renderForm(HELPDESK);

    expect(form.selects()).toEqual(["Status", "Assigned To", "Priority"]);
    expect(form.q.getByRole("link", { name: "Open in Demo", hidden: true })).toBeInTheDocument();
  });

  it("are the task level's State, Assigned To and Priority", async () => {
    mockApi(TASK);
    const form = await renderForm(TASK);

    expect(form.selects()).toEqual(["State", "Assigned To", "Priority"]);
    expect(form.querySelect("Board column")).toBeNull();
    const open = form.q.getByRole("link", { name: "Open in Azure DevOps", hidden: true });
    expect(open).toBeInTheDocument();
  });

  it("say an item in a split column's Done half stays there", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    expect(form.drawer).toHaveTextContent(
      "In the Done half of Active. It stays there unless you change the column.",
    );
  });

  it("say nothing of a Done half the item is not in", async () => {
    const item = { ...STORY, done_half: false };
    mockApi(item);
    const form = await renderForm(item);

    expect(form.drawer).not.toHaveTextContent("Done half");
  });
});

describe("Assigned To", () => {
  it("lists Unassigned and the options, not the template's own, the current one chosen", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    const select = form.select("Assigned To");
    expect(optionTexts(select)).toEqual(["Unassigned", "Alex Demo", "Sam Demo"]);
    expect(select.value).toBe("Sam Demo");
  });

  it("has Unassigned chosen for an item assigned to nobody", async () => {
    mockApi(JIRA);
    const form = await renderForm(JIRA);

    expect(form.select("Assigned To").value).toBe("");
    expect(form.select("Assigned To").selectedOptions[0]).toHaveTextContent("Unassigned");
  });

  it("unassigns with an empty assignee", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.selectOptions(form.select("Assigned To"), "Unassigned");
    expect(form.sends()).toContain("Update sends only: Assigned To.");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      { method: "PATCH", path: "/api/work-items/6/113", body: { assignee: "" } },
    ]);
  });
});

describe("the description", () => {
  it("is written in a plain text box, Write chosen at first", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    expect(form.tab("Write")).toHaveAttribute("aria-selected", "true");
    expect(form.tab("Preview")).toHaveAttribute("aria-selected", "false");
    expect(form.textarea().value).toBe(STORY.description);
    expect(form.textarea()).toHaveAttribute(
      "placeholder",
      "Markdown: ## for a heading, - for a list, **bold**",
    );
  });

  it("may be empty: the preview says so, and Update empties it", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.clear(form.textarea());
    expect(form.sends()).toContain("Update sends only: Description.");
    await user.click(form.tab("Preview"));
    expect(form.drawer).toHaveTextContent("No description.");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toEqual({ description: "" });
  });
});

describe("images in the description", () => {
  /** A small PNG, as a file picked or pasted. */
  const shot = () => new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });

  for (const [tracker, detail] of [
    ["the Demo's Webshop (Azure's)", STORY],
    ["Jira", JIRA],
  ] as const) {
    it(`go on the item at once on ${tracker}, and Update sends them`, async () => {
      const user = userEvent.setup();
      mockApi(detail);
      const form = await renderForm(detail);

      expect(form.button(INSERT_IMAGE)).toBeEnabled();
      form.textarea().setSelectionRange(detail.description.length, detail.description.length);
      await user.upload(form.picker(), shot());

      const text = `${detail.description}\n![image](${imageUrl(1)})`;
      await waitFor(() => expect(form.textarea().value).toBe(text));
      // Uploaded on the item: its id known, nothing staged and no project.
      const image = calls.find((call) => call.path === "/api/work-item-images");
      expect(image?.query).toEqual({
        customer_id: String(detail.customer_id),
        item_id: String(detail.id),
        name: "shot.png",
      });
      expect(form.sends()).toContain("Update sends only: Description.");
      await user.click(form.button("Update"));

      await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
      expect(writes().filter((call) => call.method === "PATCH")[0].body).toEqual({
        description: text,
      });
    });
  }

  it("make Update wait while one uploads", async () => {
    const user = userEvent.setup();
    let answer: (response: Response) => void = () => {};
    mockApi(STORY, { image: () => new Promise<Response>((resolve) => (answer = resolve)) });
    const form = await renderForm(STORY);
    await user.selectOptions(form.select("Priority"), "3");
    expect(form.button("Update")).toBeEnabled();

    fireEventPaste(form.textarea(), shot());

    expect(await form.q.findByText(UPLOADING_IMAGE)).toBeInTheDocument();
    expect(form.button("Update")).toBeDisabled();
    await act(async () => answer(json({ url: imageUrl(1) }, 201)));
    await waitFor(() => expect(form.button("Update")).toBeEnabled());
    expect(form.sends()).toContain("Update sends only: Priority, Description.");
    expect(form.textarea().value).toContain(`![image](${imageUrl(1)})`);
  });

  it("show the API's refusal under the box, the drawer as it was", async () => {
    const user = userEvent.setup();
    mockApi(STORY, { image: () => json({ detail: "Could not upload the image to Demo board" }, 409) });
    const form = await renderForm(STORY);

    await user.upload(form.picker(), shot());

    expect(await form.q.findByText("Could not upload the image to Demo board")).toBeInTheDocument();
    expect(form.textarea().value).toBe(STORY.description);
    expect(form.sends()).toContain("No changes yet.");
  });

  it("can't be inserted while the tracker is not connected", async () => {
    const offline = { ...STORY, connected: false, message: "Not connected to Demo board" };
    mockApi(offline);
    const form = await renderForm(offline);

    expect(form.queryButton(INSERT_IMAGE)).toBeNull();
    expect(form.q.queryByLabelText(CHOOSE_IMAGE)).toBeNull();
  });
});

/** Pastes `image` into `box`, as a screenshot is: an image file and no text. */
function fireEventPaste(box: HTMLElement, image: File) {
  fireEvent.paste(box, { clipboardData: { files: [image], getData: () => "" } });
}

describe("the footer", () => {
  it("says nothing changed yet, Update disabled", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    expect(form.sends()).toContain("No changes yet.");
    expect(form.button("Update")).toBeDisabled();
  });

  it("says nothing, only a comment, the fields, or the fields with a comment", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);
    expect(form.sends()).toContain("No changes yet.");

    // Only a comment: not sent yet, and Update does not send it.
    await user.type(form.comment(), "Half a thought");
    expect(form.sends()).toContain("Comment not sent yet");
    expect(form.sends()).not.toContain("No changes yet.");
    expect(form.button("Update")).toBeDisabled();

    // Fields and a comment: what Update sends.
    await user.selectOptions(form.select("Priority"), "3");
    expect(form.sends()).toContain("Update sends only: Priority.");
    expect(form.sends()).not.toContain("Comment not sent yet");
    expect(form.button("Update")).toBeEnabled();

    // Fields only.
    await user.clear(form.comment());
    expect(form.sends()).toContain("Update sends only: Priority.");
    expect(form.button("Update")).toBeEnabled();

    // Nothing again: spaces are no comment.
    await user.selectOptions(form.select("Priority"), "2");
    await user.type(form.comment(), "   ");
    expect(form.sends()).toContain("No changes yet.");
    expect(form.button("Update")).toBeDisabled();
  });

  it("closes after an update with no comment typed, spaces being none", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.type(form.comment(), "  ");
    await user.selectOptions(form.select("Priority"), "1");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      { method: "PATCH", path: "/api/work-items/6/113", body: { priority: 1 } },
    ]);
  });

  it("lists the fields changed, in order, and Update sends only those", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.selectOptions(form.select("Priority"), "3");
    await user.selectOptions(form.select("State"), "Resolved");
    expect(form.sends()).toContain("Update sends only: State, Priority.");
    // Back to its own value: no longer sent.
    await user.selectOptions(form.select("State"), "Active");
    expect(form.sends()).toContain("Update sends only: Priority.");
    await user.selectOptions(form.select("Board column"), "Resolved");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "PATCH",
        path: "/api/work-items/6/113",
        body: { column: "Resolved", priority: 3 },
      },
    ]);
    expect(notifications).toEqual([
      { text: "#113 updated: Board column, Priority", intent: "success", sticky: false },
    ]);
  });

  it("names a Jira status Status in what it sends and in what was saved", async () => {
    const user = userEvent.setup();
    mockApi(JIRA, { update: (body) => updated(JIRA, body, { sent: ["state"] }) });
    const form = await renderForm(JIRA);

    await user.selectOptions(form.select("Status"), "Done");
    expect(form.sends()).toContain("Update sends only: Status.");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toEqual({ state: "Done" });
    expect(notifications.map((n) => n.text)).toEqual(["#102 updated: Status"]);
  });

  it("loads the board again after an update", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);
    await waitFor(() => expect(calls.filter((c) => c.path === "/api/board")).toHaveLength(1));

    await user.selectOptions(form.select("Priority"), "1");
    await user.click(form.button("Update"));

    await waitFor(() => expect(calls.filter((c) => c.path === "/api/board")).toHaveLength(2));
  });

  it("shows Jira's warning in orange, and still closes", async () => {
    const user = userEvent.setup();
    const warning = "Updated work item 102 — The workflow allows no move from In Review to To Do";
    mockApi(JIRA, {
      update: (body) => updated(JIRA, body, { warning, message: warning }),
    });
    const form = await renderForm(JIRA);

    await user.selectOptions(form.select("Status"), "To Do");
    await user.selectOptions(form.select("Priority"), "2");
    await user.click(form.button("Update"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications).toEqual([{ text: warning, intent: "warning", sticky: false }]);
  });

  it("keeps the drawer open with a refusal's message, the edits kept", async () => {
    const user = userEvent.setup();
    const refusal = "Demo board says “The field Acceptance Criteria must have a value.”";
    mockApi(STORY, { update: () => json({ detail: refusal }, 409) });
    const form = await renderForm(STORY);

    await user.selectOptions(form.select("State"), "Resolved");
    await user.click(form.button("Update"));

    expect(await form.q.findByText(refusal)).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    // Nothing saved: the item loaded again is the same, so the state still counts as changed.
    await waitFor(() => expect(details()).toHaveLength(2));
    await waitFor(() => expect(form.button("Update")).toBeEnabled());
    expect(form.select("State").value).toBe("Resolved");
    expect(form.sends()).toContain("Update sends only: State.");
    expect(form.q.getByText(refusal)).toBeInTheDocument();
  });

  describe("after the fields saved and the column move was refused", () => {
    /** Webshop's story that refuses every move (the Demo's REFUSED_ID). */
    const REFUSED: WorkItemDetail = {
      ...STORY,
      id: 107,
      title: "Check postal codes while typing",
      parent: { id: 102, type: "Feature", title: "One-page checkout" },
      state: "Resolved",
      column: "Resolved",
      done_half: false,
      assignee: "Robin Demo",
      priority: 2,
    };
    const SAYS = "Demo board says “The field Acceptance Criteria must have a value.”";
    const PARTLY = `Saved Priority, but #107 was not moved to Active: ${SAYS}`;

    /** The tracker: the fields save, every move is refused, and GET answers the item as it is. */
    function mockRefusingTracker(reload: () => Response | null = () => null) {
      let now = REFUSED;
      mockApi(REFUSED, {
        detail: () => reload() ?? json(now),
        update: (body) => {
          const { column, ...fields } = body;
          now = { ...now, ...fields };
          if (column === undefined) return updated(now, body);
          return json({ detail: Object.keys(fields).length > 0 ? PARTLY : SAYS }, 409);
        },
      });
    }

    it("loads the item and the board again: only the column still counts, and is sent", async () => {
      const user = userEvent.setup();
      mockRefusingTracker();
      const form = await renderForm(REFUSED);
      await waitFor(() => expect(boards()).toHaveLength(1));

      await user.selectOptions(form.select("Priority"), "4");
      await user.selectOptions(form.select("Board column"), "Active");
      expect(form.sends()).toContain("Update sends only: Board column, Priority.");
      await user.click(form.button("Update"));

      expect(await form.q.findByText(PARTLY)).toBeInTheDocument();
      // The item and the board are asked again; the drawer stays open.
      await waitFor(() => expect(details()).toHaveLength(2));
      await waitFor(() => expect(boards()).toHaveLength(2));
      // The priority saved: it is the item's now, no longer a change; the column still is.
      await waitFor(() => expect(form.sends()).toContain("Update sends only: Board column."));
      expect(form.select("Priority").value).toBe("4");
      expect(form.q.getByRole("img", { name: "Priority: Low", hidden: true })).toBeInTheDocument();
      expect(form.select("Board column").value).toBe("Active");
      expect(form.onClose).not.toHaveBeenCalled();
      expect(notifications).toEqual([]);

      // The next Update sends the column alone.
      await waitFor(() => expect(form.button("Update")).toBeEnabled());
      await user.click(form.button("Update"));
      expect(await form.q.findByText(SAYS)).toBeInTheDocument();
      expect(writes()).toEqual([
        {
          method: "PATCH",
          path: "/api/work-items/6/107",
          body: { column: "Active", priority: 4 },
        },
        { method: "PATCH", path: "/api/work-items/6/107", body: { column: "Active" } },
      ]);
      await waitFor(() => expect(details()).toHaveLength(3));
      expect(form.sends()).toContain("Update sends only: Board column.");
      expect(form.onClose).not.toHaveBeenCalled();
    });

    it("waits with Update until the item is back", async () => {
      const user = userEvent.setup();
      let answer: (response: Response) => void = () => {};
      let held = false;
      mockRefusingTracker(() => {
        if (!held) return null;
        // The item loaded again: answered when the test says.
        return new Promise<Response>((resolve) => (answer = resolve)) as never;
      });
      const form = await renderForm(REFUSED);

      await user.selectOptions(form.select("Priority"), "4");
      await user.selectOptions(form.select("Board column"), "Active");
      held = true;
      await user.click(form.button("Update"));

      expect(await form.q.findByText(PARTLY)).toBeInTheDocument();
      await waitFor(() => expect(details()).toHaveLength(2));
      // Settled, the save over: still disabled while the item is on its way.
      await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
      expect(form.button("Update")).toBeDisabled();
      expect(form.sends()).toContain("Update sends only: Board column, Priority.");
      answer(json({ ...REFUSED, priority: 4 }));
      await waitFor(() => expect(form.button("Update")).toBeEnabled());
      expect(form.sends()).toContain("Update sends only: Board column.");
    });

    it("keeps the form as it was when the item cannot be loaded again", async () => {
      const user = userEvent.setup();
      let refused = false;
      mockRefusingTracker(() =>
        refused ? json({ detail: "Connecting to Demo board…" }, 409) : null,
      );
      const form = await renderForm(REFUSED);

      await user.selectOptions(form.select("Priority"), "4");
      await user.selectOptions(form.select("Board column"), "Active");
      refused = true;
      await user.click(form.button("Update"));

      expect(await form.q.findByText(PARTLY)).toBeInTheDocument();
      await waitFor(() => expect(details()).toHaveLength(2));
      await waitFor(() => expect(form.button("Update")).toBeEnabled());
      // Still the form, with what it showed: no "Could not load the work item".
      expect(form.drawer).not.toHaveTextContent("Could not load the work item");
      expect(form.select("Priority").value).toBe("4");
      expect(form.select("Board column").value).toBe("Active");
      expect(form.sends()).toContain("Update sends only: Board column, Priority.");
    });
  });
});

describe("Create branch", () => {
  const TITLE = "Create a branch for #113";

  it("shows beside Open in for an item whose tracker makes branches", async () => {
    mockApi(STORY);
    const form = await renderForm(STORY);

    const button = form.button("Create branch");
    expect(button).toBeEnabled();
    // In the header, after Open in.
    const open = form.q.getByRole("link", { name: "Open in Demo", hidden: true });
    expect(open.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is not there for a tracker without branches, nor while it is not connected", async () => {
    mockApi(JIRA);
    const jira = await renderForm(JIRA);
    expect(jira.queryButton("Create branch")).toBeNull();
    cleanup();

    mockApi(HELPDESK);
    const helpdesk = await renderForm(HELPDESK);
    expect(helpdesk.queryButton("Create branch")).toBeNull();
    cleanup();

    // Connected false and branches true cannot come from the API; the button needs both.
    const offline = { ...STORY, connected: false };
    mockApi(offline);
    const form = await renderForm(offline);
    expect(form.queryButton("Create branch")).toBeNull();
  });

  it("opens the dialog over the drawer, its Esc closing the dialog only", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);
    // An unsaved change: the drawer would ask before closing.
    await user.selectOptions(form.select("Priority"), "4");

    await user.click(form.button("Create branch"));
    const dialog = await findOverlay(TITLE);
    await waitFor(() =>
      expect(
        within(dialog).getByRole("combobox", { name: "Repository", hidden: true }),
      ).toHaveValue("repo-shop"),
    );
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain(
      "GET /api/work-items/6/113/branches",
    );

    await user.keyboard("{Escape}");

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    // The drawer is still open, as it was: no discard question, the change kept.
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(form.select("Priority").value).toBe("4");
    expect(writes()).toEqual([]);
  });

  it("makes the branch, says so, and leaves the drawer open", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.click(form.button("Create branch"));
    const dialog = await findOverlay(TITLE);
    const create = await within(dialog).findByRole("button", { name: "Create", hidden: true });
    await user.click(create);

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/work-items/6/113/branches",
        body: { repository: "repo-shop", name: BRANCHES.suggested, source: "main" },
      },
    ]);
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      [`Branch ${BRANCHES.suggested} made in webshop`, "success"],
    ]);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.button("Create branch")).toBeEnabled();
  });

  it("keeps the tracker's refusal in the dialog", async () => {
    const user = userEvent.setup();
    const REFUSAL = "Demo board says “Branch create refused: a branch named 'x' already exists”";
    mockApi(STORY, { branch: () => json({ detail: REFUSAL }, 409) });
    const form = await renderForm(STORY);

    await user.click(form.button("Create branch"));
    const dialog = await findOverlay(TITLE);
    await user.click(await within(dialog).findByRole("button", { name: "Create", hidden: true }));

    expect(await within(dialog).findByText(REFUSAL)).toBeInTheDocument();
    expect(notifications).toEqual([]);
    // Not the drawer's error: the drawer shows none.
    expect(form.drawer).not.toHaveTextContent(REFUSAL);

    // Esc then closes the dialog, the drawer still open.
    await waitFor(() =>
      expect(
        within(dialog).getByRole("textbox", { name: "Branch name", hidden: true }),
      ).toHaveFocus(),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(form.onClose).not.toHaveBeenCalled();
  });
});

describe("unsaved changes", () => {
  it("close at once with nothing changed", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);

    await user.click(form.button("Cancel"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("make Cancel ask, Keep editing keeping them, Discard closing", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);
    await user.selectOptions(form.select("Priority"), "4");

    await user.click(form.button("Cancel"));

    const question = form.q.getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Discard unsaved changes?");
    expect(question).toHaveTextContent("Your changes to this work item aren’t saved.");
    await user.click(within(question).getByRole("button", { name: "Keep editing", hidden: true }));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.select("Priority").value).toBe("4");

    await user.click(form.button("Cancel"));
    await user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledOnce();
    expect(writes()).toEqual([]);
  });

  it("keep Esc and ✕ from closing: they ask the same", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm(STORY);
    await user.type(form.textarea(), " More.");

    await user.keyboard("{Escape}");
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard unsaved changes?",
    );
    await user.click(form.button("Keep editing"));

    await user.click(form.button("Close"));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveTextContent(
      "Your changes to this work item aren’t saved.",
    );
  });
});

describe("not connected", () => {
  const OFFLINE: WorkItemDetail = {
    ...STORY,
    connected: false,
    branches: false,
    message: "Not connected to Demo board",
    state_options: ["Active"],
  };

  it("shows the item read-only, with the note, and no Update", async () => {
    mockApi(OFFLINE);
    const form = await renderForm(OFFLINE);

    expect(form.drawer).toHaveTextContent(
      "Not connected to Demo board: you can read this item, " +
        "but saving and comments are refused until it connects.",
    );
    for (const name of ["State", "Board column", "Assigned To", "Priority"]) {
      expect(form.select(name)).toBeDisabled();
    }
    expect(form.textarea()).toBeDisabled();
    expect(form.sends()).toContain("Saving waits until Demo board connects.");
    expect(form.queryButton("Update")).toBeNull();
    expect(form.button("Cancel")).toBeEnabled();
    // Still readable in Preview.
    expect(form.tab("Preview")).toBeEnabled();
  });
});

describe("loading", () => {
  it("shows skeleton rows while the item loads", async () => {
    let answer: (response: Response) => void = () => {};
    const waiting = () => new Promise<Response>((resolve) => (answer = resolve));
    mockApi(STORY, { detail: waiting as never });
    const onClose = vi.fn();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <WorkItemForm item={{ customerId: SHOP, id: 113 }} onClose={onClose} />
        </QueryClientProvider>
      </FluentProvider>,
    );

    const drawer = await findOverlay("Work item #113");
    expect(within(drawer).getByLabelText("Loading the work item")).toBeInTheDocument();
    answer(json(STORY));
    expect(await findOverlay(STORY.title)).toBeInTheDocument();
    expect(within(drawer).queryByLabelText("Loading the work item")).toBeNull();
  });

  it("says it could not load the work item, with Close", async () => {
    const user = userEvent.setup();
    mockApi(STORY, { detail: () => json({ detail: "No such work item" }, 404) });
    const form = await renderForm(STORY, "Work item #113");

    expect(await form.q.findByText("Could not load the work item")).toBeInTheDocument();
    expect(form.drawer).toHaveTextContent("No such work item");
    expect(form.queryButton("Update")).toBeNull();
    // The footer's Close (✕ in the header is named Close too).
    const footer = form.drawer.querySelector(".fui-DrawerFooter") as HTMLElement;
    await user.click(within(footer).getByRole("button", { name: "Close", hidden: true }));
    expect(form.onClose).toHaveBeenCalledOnce();
  });
});

describe("opening it", () => {
  it("opens from a FormOpener with the item's customer and id", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <FormHost page="/board">
            <FormOpener>
              {(openForm) => (
                <button onClick={() => openForm({ kind: "workItem", customerId: SHOP, id: 113 })}>
                  Open #113
                </button>
              )}
            </FormOpener>
          </FormHost>
        </QueryClientProvider>
      </FluentProvider>,
    );

    await user.click(await within(document.body).findByRole("button", { name: "Open #113" }));

    const drawer = await findOverlay(STORY.title);
    expect(calls.map((c) => `${c.method} ${c.path}`)).toContain("GET /api/work-items/6/113");
    await user.click(inside(drawer).button("Cancel"));
    await waitFor(() => expect(anyOverlay()).toBeNull());
  });
});
