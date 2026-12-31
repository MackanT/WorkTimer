import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { WorkItemForm } from "./WorkItemForm";

type WorkItemDetail = components["schemas"]["WorkItemDetail"];
type WorkItemComment = components["schemas"]["WorkItemComment"];
type WorkItemUpdated = components["schemas"]["WorkItemUpdated"];

/** Webshop's story (Azure's fields, on the Demo). */
const STORY: WorkItemDetail = {
  customer_id: 6,
  customer: "Demo Webshop",
  project: "Webshop",
  id: 109,
  type: "User Story",
  title: "Pay by invoice",
  parent: { id: 108, type: "Feature", title: "Payment options" },
  state: "Active",
  column: "Active",
  done_half: false,
  assignee: null,
  priority: 2,
  description: "Pay by invoice.",
  tracker: "Demo board",
  kind: "demo",
  connected: true,
  branches: true,
  message: null,
  state_options: ["New", "Active", "Resolved", "Closed", "Removed"],
  column_options: ["New", "Active", "Resolved", "Closed"],
  assignee_options: ["Alex Demo", "Sam Demo"],
};

const OWN = `/api/work-items/${STORY.customer_id}/${STORY.id}`;
const COMMENTS = `${OWN}/comments`;

/** The thread, newest first, as GET …/comments answers it (the user's zone: Stockholm). */
const THREAD: WorkItemComment[] = [
  {
    author: "Sam Demo",
    created: "2026-12-22T11:02:00+01:00",
    text: "Yes, as long as they are **cleared** after a week.",
  },
  {
    author: "Jonas Ek",
    created: "2026-12-22T10:14:00+01:00",
    text: "The map tiles are about 40 MB. Is that OK on the phones?",
  },
];

/** What POST …/comments answers: the tracker's newest comment. */
const POSTED: WorkItemComment = {
  author: "Demo user",
  created: "2026-12-25T15:42:00+01:00",
  text: "Checked the invoice flow",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** An answer held until `answer` is called. */
function held() {
  let answer: (response: Response) => void = () => {};
  const promise = new Promise<Response>((resolve) => (answer = resolve));
  return { reply: () => promise, answer: (response: Response) => answer(response) };
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

interface Answers {
  detail?: () => Response | Promise<Response>;
  comments?: () => Response | Promise<Response>;
  post?: (body: Record<string, unknown>) => Response | Promise<Response>;
  update?: (body: Record<string, unknown>) => Response | Promise<Response>;
}

/** PATCH's answer: what was sent, by the keys sent, and the item as it is now. */
function updated(detail: WorkItemDetail, body: Record<string, unknown>) {
  return json({
    sent: Object.keys(body) as WorkItemUpdated["sent"],
    warning: null,
    message: `#${detail.id} updated`,
    item: { ...detail, ...body },
  } satisfies WorkItemUpdated);
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(detail: WorkItemDetail, answers: Answers = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (method === "GET" && url.pathname === "/api/board") {
        return json({ state: "ready", syncing: false, tabs: [], combined_levels: [] });
      }
      if (url.pathname === OWN && method === "GET") {
        return answers.detail ? answers.detail() : json(detail);
      }
      if (url.pathname === OWN && method === "PATCH") {
        return answers.update ? answers.update(body) : updated(detail, body);
      }
      if (url.pathname === COMMENTS && method === "GET") {
        return answers.comments ? answers.comments() : json(THREAD);
      }
      if (url.pathname === COMMENTS && method === "POST") {
        return answers.post ? answers.post(body) : json(POSTED, 201);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function asked(method: string, path: string): Call[] {
  return calls.filter((call) => call.method === method && call.path === path);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

function drawerFor(onClose: () => void) {
  return <WorkItemForm item={{ customerId: STORY.customer_id, id: STORY.id }} onClose={onClose} />;
}

function wrap(client: QueryClient, children: ReactNode) {
  return (
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    </FluentProvider>
  );
}

/** The drawer open on STORY (its title once loaded), and its comments. */
async function renderForm(client: QueryClient = createQueryClient()) {
  const onClose = vi.fn();
  const view = render(wrap(client, drawerFor(onClose)));
  const drawer = await findOverlay(STORY.title);
  return { onClose, view, drawer, ...inside(drawer) };
}

function inside(drawer: HTMLElement) {
  const q = within(drawer);
  const section = () => q.getByRole("region", { name: "Comments", hidden: true });
  return {
    q,
    section,
    box: () =>
      q.getByRole("textbox", { name: "Add a comment", hidden: true }) as HTMLTextAreaElement,
    send: () => q.getByRole("button", { name: "Send", hidden: true }),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    select: (name: string) => q.getByRole("combobox", { name, hidden: true }) as HTMLSelectElement,
    /** The thread's comments, each "<author> · <time>" and its text. */
    comments: () => within(section()).queryAllByRole("listitem", { hidden: true }),
    footer: () => drawer.ownerDocument.querySelector(".fui-DrawerFooter")?.textContent ?? "",
  };
}

describe("the section", () => {
  it("sits under the description, a region named by its Comments heading", async () => {
    mockApi(STORY);
    const form = await renderForm();

    const section = form.section();
    const heading = within(section).getByRole("heading", { name: "Comments", hidden: true });
    expect(heading.tagName).toBe("H3");
    const description = form.q.getByRole("textbox", { name: "Description", hidden: true });
    // After the description, in the drawer's order.
    expect(description.compareDocumentPosition(section)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(form.box()).toHaveAttribute("placeholder", "Add a comment…");
    expect(section).toHaveTextContent("A comment is posted at once, apart from Update.");
  });

  it("asks for the thread when the drawer opens, beside the item", async () => {
    const item = held();
    mockApi(STORY, { detail: item.reply });
    render(wrap(createQueryClient(), drawerFor(vi.fn())));

    // The item has not answered yet; the thread is already asked for.
    await waitFor(() => expect(asked("GET", COMMENTS)).toHaveLength(1));
    const drawer = await findOverlay("Work item #109");
    expect(within(drawer).queryByRole("region", { name: "Comments", hidden: true })).toBeNull();

    item.answer(json(STORY));
    const form = inside(await findOverlay(STORY.title));
    await waitFor(() => expect(form.comments()).toHaveLength(2));
    expect(asked("GET", COMMENTS)).toHaveLength(1);
  });
});

describe("the thread", () => {
  it("says it is loading until the comments answer", async () => {
    const thread = held();
    mockApi(STORY, { comments: thread.reply });
    const form = await renderForm();

    expect(form.section()).toHaveTextContent("Loading comments…");
    thread.answer(json(THREAD));
    await waitFor(() => expect(form.comments()).toHaveLength(2));
    expect(form.section()).not.toHaveTextContent("Loading comments…");
  });

  it("lists the comments newest first: author · time, and the text as Markdown", async () => {
    mockApi(STORY);
    const form = await renderForm();

    await waitFor(() => expect(form.comments()).toHaveLength(2));
    const [newest, older] = form.comments();
    expect(newest).toHaveTextContent(/^Sam Demo · 22 Dec 2026, 11:02/);
    expect(older).toHaveTextContent(/^Jonas Ek · 22 Dec 2026, 10:14/);
    await waitFor(() => expect(newest.querySelector("strong")).toHaveTextContent("cleared"));
    expect(newest).toHaveTextContent("Yes, as long as they are cleared after a week.");
  });

  it("shows each time on the user's clock as the API gives it, not this browser's", async () => {
    // A user in New York: the API's time carries their offset, whatever this browser's zone.
    const late: WorkItemComment = {
      author: "Lena",
      created: "2026-12-22T23:30:00-05:00",
      text: "Late one",
    };
    mockApi(STORY, { comments: () => json([late]) });
    const form = await renderForm();

    await waitFor(() => expect(form.comments()).toHaveLength(1));
    expect(form.comments()[0]).toHaveTextContent(/^Lena · 22 Dec 2026, 23:30/);
  });

  it("names nobody Unknown, and leaves out a time the tracker gave none of", async () => {
    const thread: WorkItemComment[] = [
      { author: null, created: "2026-12-24T09:05:00+01:00", text: "No author" },
      { author: "Sam Demo", created: null, text: "No time" },
    ];
    mockApi(STORY, { comments: () => json(thread) });
    const form = await renderForm();

    await waitFor(() => expect(form.comments()).toHaveLength(2));
    const [authorless, timeless] = form.comments();
    expect(authorless).toHaveTextContent(/^Unknown · 24 Dec 2026, 09:05/);
    expect(timeless.firstElementChild).toHaveTextContent(/^Sam Demo$/);
  });

  it("draws no raw HTML from a comment", async () => {
    const thread: WorkItemComment[] = [
      {
        author: "Sam Demo",
        created: null,
        text: "Some <b>bold</b> text.\n\n<script>alert(1)</script>",
      },
    ];
    mockApi(STORY, { comments: () => json(thread) });
    const form = await renderForm();

    await waitFor(() => expect(form.comments()[0]).toHaveTextContent("Some bold text."));
    expect(form.comments()[0].querySelector("b, script")).toBeNull();
    expect(form.comments()[0]).not.toHaveTextContent("alert");
  });

  it("says when there are none yet", async () => {
    mockApi(STORY, { comments: () => json([]) });
    const form = await renderForm();

    expect(await within(form.section()).findByText("No comments yet.")).toBeInTheDocument();
    expect(form.comments()).toEqual([]);
  });

  it("says it could not load them, and why", async () => {
    const why = "Demo board says “The comments could not be read.”";
    mockApi(STORY, { comments: () => json({ detail: why }, 409) });
    const form = await renderForm();

    expect(
      await within(form.section()).findByText(`Could not load comments: ${why}`),
    ).toBeInTheDocument();
    // The box still takes a comment: the tracker is connected.
    expect(form.box()).toBeEnabled();
  });

  it("loads again on each opening, not from an earlier one's answer", async () => {
    const client = createQueryClient();
    mockApi(STORY);
    const first = await renderForm(client);
    await waitFor(() => expect(first.comments()).toHaveLength(2));
    first.view.unmount();

    const thread = held();
    mockApi(STORY, { comments: thread.reply });
    const again = await renderForm(client);

    expect(again.section()).toHaveTextContent("Loading comments…");
    expect(again.comments()).toEqual([]);
    thread.answer(json([POSTED, ...THREAD]));
    await waitFor(() => expect(again.comments()).toHaveLength(3));
  });
});

describe("posting", () => {
  it("has Send disabled while the box is empty, or holds only spaces", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm();

    expect(form.send()).toBeDisabled();
    await user.type(form.box(), "   ");
    expect(form.send()).toBeDisabled();
    await user.type(form.box(), "Checked");
    expect(form.send()).toBeEnabled();
  });

  it("posts at once: Comment added, the box emptied, the comment at the top", async () => {
    const user = userEvent.setup();
    const answer = held();
    mockApi(STORY, { post: answer.reply });
    const form = await renderForm();
    await waitFor(() => expect(form.comments()).toHaveLength(2));

    await user.type(form.box(), "  Checked the invoice flow ");
    await user.click(form.send());

    // Posting: Send waits, and the text stays as typed.
    expect(asked("POST", COMMENTS)).toEqual([
      { method: "POST", path: COMMENTS, body: { text: "Checked the invoice flow" } },
    ]);
    expect(form.send()).toBeDisabled();
    expect(form.box().value).toBe("  Checked the invoice flow ");
    answer.answer(json(POSTED, 201));

    await waitFor(() => expect(form.comments()).toHaveLength(3));
    expect(form.comments()[0]).toHaveTextContent(/^Demo user · 25 Dec 2026, 15:42/);
    expect(form.comments()[0]).toHaveTextContent("Checked the invoice flow");
    expect(form.box().value).toBe("");
    expect(form.send()).toBeDisabled();
    expect(notifications).toEqual([{ text: "Comment added", intent: "success", sticky: false }]);
    // Not with Update: nothing else was sent, the thread not asked for again, the drawer open.
    expect(calls.filter((call) => call.method !== "GET")).toHaveLength(1);
    expect(asked("GET", COMMENTS)).toHaveLength(1);
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.footer()).toContain("No changes yet.");
  });

  it("loads the thread again after posting when it had not loaded", async () => {
    const user = userEvent.setup();
    let reads = 0;
    mockApi(STORY, {
      comments: () =>
        ++reads === 1 ? json({ detail: "Demo board timed out" }, 409) : json([POSTED]),
    });
    const form = await renderForm();
    await within(form.section()).findByText("Could not load comments: Demo board timed out");

    await user.type(form.box(), POSTED.text);
    await user.click(form.send());

    await waitFor(() => expect(form.comments()).toHaveLength(1));
    expect(asked("GET", COMMENTS)).toHaveLength(2);
    expect(form.section()).not.toHaveTextContent("Could not load comments");
  });

  it("says a refusal, the text kept", async () => {
    const user = userEvent.setup();
    const refusal = "Demo board says “Comments are closed on this item.”";
    mockApi(STORY, { post: () => json({ detail: refusal }, 409) });
    const form = await renderForm();
    await waitFor(() => expect(form.comments()).toHaveLength(2));

    await user.type(form.box(), "Checked the invoice flow");
    await user.click(form.send());

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: `Failed to add comment: ${refusal}`, intent: "error", sticky: false },
      ]),
    );
    expect(form.box().value).toBe("Checked the invoice flow");
    expect(form.send()).toBeEnabled();
    expect(form.comments()).toHaveLength(2);
  });
});

describe("a comment typed but not sent", () => {
  it("makes Cancel ask, Keep editing keeping it, Discard closing", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm();
    await user.type(form.box(), "Half a thought");

    // The footer says so, and Update does not send it.
    expect(form.footer()).toContain("Comment not sent yet");
    expect(form.button("Update")).toBeDisabled();
    // The note under the box is Update's: nothing was updated.
    expect(form.box()).not.toHaveAccessibleDescription("Comment not sent yet");
    await user.click(form.button("Cancel"));

    const question = form.q.getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Discard unsaved changes?");
    await user.click(within(question).getByRole("button", { name: "Keep editing", hidden: true }));
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.box().value).toBe("Half a thought");

    await user.click(form.button("Cancel"));
    await user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledOnce();
    expect(asked("POST", COMMENTS)).toEqual([]);
  });

  it("keeps Esc from closing: it asks the same", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm();
    await user.type(form.box(), "Half a thought");

    await user.keyboard("{Escape}");

    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.q.getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard unsaved changes?",
    );
  });

  it("is not one while it holds only spaces", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm();

    await user.type(form.box(), "   ");
    await user.click(form.button("Cancel"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("lets the drawer close at once after it was sent", async () => {
    const user = userEvent.setup();
    mockApi(STORY);
    const form = await renderForm();
    await user.type(form.box(), "Checked the invoice flow");
    await user.click(form.send());
    await waitFor(() => expect(form.box().value).toBe(""));

    await user.click(form.button("Cancel"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });
});

describe("Update with a comment typed", () => {
  /** The drawer after an Update of its priority with "Half a thought" typed: kept open. */
  async function updateWithComment() {
    const user = userEvent.setup();
    const form = await renderForm();
    await waitFor(() => expect(form.comments()).toHaveLength(2));
    await waitFor(() => expect(asked("GET", "/api/board")).toHaveLength(1));
    await user.type(form.box(), "Half a thought");
    await user.selectOptions(form.select("Priority"), "3");
    expect(form.footer()).toContain("Update sends only: Priority.");

    await user.click(form.button("Update"));

    expect(await within(form.section()).findByText("Comment not sent yet")).toBeInTheDocument();
    return { user, form };
  }

  it("saves the fields, and keeps the drawer open with the comment, unsent", async () => {
    mockApi(STORY);
    const { form } = await updateWithComment();

    // The same PATCH, notification and board reload as without a comment.
    expect(asked("PATCH", OWN)).toEqual([{ method: "PATCH", path: OWN, body: { priority: 3 } }]);
    expect(notifications).toEqual([
      { text: "#109 updated: Priority", intent: "success", sticky: false },
    ]);
    await waitFor(() => expect(asked("GET", "/api/board")).toHaveLength(2));
    // Open, the comment in its box, said to be unsent, and not posted.
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.box().value).toBe("Half a thought");
    expect(form.box()).toHaveAccessibleDescription("Comment not sent yet");
    expect(form.box()).toHaveFocus();
    expect(asked("POST", COMMENTS)).toEqual([]);
    // The fields show what was saved, none changed.
    expect(form.select("Priority").value).toBe("3");
    expect(form.footer()).toContain("Comment not sent yet");
    expect(form.footer()).not.toContain("Update sends only");
    expect(form.button("Update")).toBeDisabled();
  });

  it("keeps it open again on a second Update, the comment still typed", async () => {
    mockApi(STORY);
    const { user, form } = await updateWithComment();

    await user.selectOptions(form.select("Priority"), "4");
    expect(form.footer()).toContain("Update sends only: Priority.");
    await user.click(form.button("Update"));

    await waitFor(() => expect(asked("PATCH", OWN)).toHaveLength(2));
    await waitFor(() => expect(form.button("Update")).toBeDisabled());
    expect(asked("PATCH", OWN)[1].body).toEqual({ priority: 4 });
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.select("Priority").value).toBe("4");
    expect(form.box().value).toBe("Half a thought");
    expect(form.box()).toHaveFocus();
    expect(form.section()).toHaveTextContent("Comment not sent yet");
    expect(form.footer()).toContain("Comment not sent yet");
  });

  it("still asks before Cancel discards the comment", async () => {
    mockApi(STORY);
    const { user, form } = await updateWithComment();

    await user.click(form.button("Cancel"));

    const question = form.q.getByRole("alertdialog", { hidden: true });
    expect(question).toHaveAccessibleName("Discard unsaved changes?");
    await user.click(within(question).getByRole("button", { name: "Discard", hidden: true }));
    expect(form.onClose).toHaveBeenCalledOnce();
    expect(asked("POST", COMMENTS)).toEqual([]);
  });

  it("drops the note once the comment is sent, and the drawer closes at once", async () => {
    mockApi(STORY);
    const { user, form } = await updateWithComment();

    await user.click(form.send());

    await waitFor(() => expect(form.box().value).toBe(""));
    expect(asked("POST", COMMENTS)).toEqual([
      { method: "POST", path: COMMENTS, body: { text: "Half a thought" } },
    ]);
    expect(form.section()).not.toHaveTextContent("Comment not sent yet");
    expect(form.footer()).toContain("No changes yet.");
    await user.click(form.button("Cancel"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("keeps the note while a send is refused", async () => {
    const refusal = "Demo board says “Comments are closed on this item.”";
    mockApi(STORY, { post: () => json({ detail: refusal }, 409) });
    const { user, form } = await updateWithComment();

    await user.click(form.send());

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toContain(`Failed to add comment: ${refusal}`),
    );
    expect(form.box().value).toBe("Half a thought");
    expect(form.section()).toHaveTextContent("Comment not sent yet");
  });

  it("drops the note once the comment is emptied, and it stays gone", async () => {
    mockApi(STORY);
    const { user, form } = await updateWithComment();

    await user.clear(form.box());

    expect(form.section()).not.toHaveTextContent("Comment not sent yet");
    expect(form.footer()).toContain("No changes yet.");
    // Typed again: the footer says so, the note stays gone (nothing was updated since).
    await user.type(form.box(), "Another thought");
    expect(form.footer()).toContain("Comment not sent yet");
    expect(form.section()).not.toHaveTextContent("Comment not sent yet");
  });

  it("closes as before when the comment was emptied while it saved", async () => {
    const user = userEvent.setup();
    const answer = held();
    mockApi(STORY, { update: answer.reply });
    const form = await renderForm();
    await user.type(form.box(), "Half a thought");
    await user.selectOptions(form.select("Priority"), "3");
    await user.click(form.button("Update"));

    // Saving: the comment box still takes text; the answer goes by what it holds then.
    await waitFor(() => expect(asked("PATCH", OWN)).toHaveLength(1));
    await user.clear(form.box());
    answer.answer(updated(STORY, { priority: 3 }));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
  });
});

describe("not connected", () => {
  const OFFLINE: WorkItemDetail = {
    ...STORY,
    connected: false,
    branches: false,
    message: "Not connected to Demo board",
  };

  it("disables the box and Send, and the thread shows what loads", async () => {
    mockApi(OFFLINE, {
      comments: () => json({ detail: "Not connected to Demo board" }, 409),
    });
    const form = await renderForm();

    expect(form.box()).toBeDisabled();
    expect(form.send()).toBeDisabled();
    expect(
      await within(form.section()).findByText(
        "Could not load comments: Not connected to Demo board",
      ),
    ).toBeInTheDocument();
    expect(asked("GET", COMMENTS)).toHaveLength(1);
  });

  it("still lists a thread that loads", async () => {
    mockApi(OFFLINE);
    const form = await renderForm();

    await waitFor(() => expect(form.comments()).toHaveLength(2));
    expect(form.box()).toBeDisabled();
    expect(form.send()).toBeDisabled();
  });
});
