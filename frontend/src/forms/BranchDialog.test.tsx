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
  BRANCH_HELP,
  BranchDialog,
  LOAD_REPOSITORIES_ERROR,
  LOADING_REPOSITORIES,
} from "./BranchDialog";

type WorkItemBranches = components["schemas"]["WorkItemBranches"];
type BranchCreated = components["schemas"]["BranchCreated"];

const SHOP = 6;
const ITEM = { customerId: SHOP, id: 109 };
const TITLE = "Create a branch for #109";
const PATH = `/api/work-items/${SHOP}/109/branches`;

/** The Demo Webshop's two repositories: the one named like the project first. */
const OFFERED: WorkItemBranches = {
  repositories: [
    { id: "repo-shop", name: "webshop", default_branch: "main", branches: ["main", "develop"] },
    {
      id: "repo-infra",
      name: "webshop-infra",
      default_branch: "develop",
      branches: ["develop", "main", "release/1.0"],
    },
  ],
  suggested: "story/109-pay-by-invoice",
  message: null,
};

const NO_REPOSITORIES = "No repositories found — the token may lack Code (Read & Write) scope";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A branch made from what was sent: linked, unless `warning` says it wasn't. */
function made(body: Record<string, unknown>, warning: string | null = null): Response {
  const repository = OFFERED.repositories.find((repo) => repo.id === body.repository)!;
  return json(
    {
      name: String(body.name),
      repository: repository.name,
      warning,
      message: `Branch '${String(body.name)}' created and linked`,
    } satisfies BranchCreated,
    201,
  );
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

interface Answers {
  /** GET …/branches's answer. */
  offered?: () => Response | Promise<Response>;
  /** POST …/branches's answer, given the body sent. */
  create?: (body: Record<string, unknown>) => Response | Promise<Response>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi(answers: Answers = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === PATH && method === "GET") {
        return answers.offered ? answers.offered() : json(OFFERED);
      }
      if (url.pathname === PATH && method === "POST") {
        return answers.create ? answers.create(body) : made(body);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function creates(): Call[] {
  return calls.filter((call) => call.method === "POST");
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

/** The dialog for #109, its choices loaded (unless `loaded` is false). */
async function renderDialog(loaded = true) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <BranchDialog item={ITEM} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const dialog = await findOverlay(TITLE);
  const q = within(dialog);
  const form = {
    onClose,
    dialog,
    q,
    select: (name: string) => q.getByRole("combobox", { name, hidden: true }) as HTMLSelectElement,
    name: () => q.getByRole("textbox", { name: "Branch name", hidden: true }) as HTMLInputElement,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
  };
  if (loaded) await waitFor(() => expect(form.select("Repository")).toBeInTheDocument());
  return form;
}

/** The texts a select offers, in order. */
function optionTexts(select: HTMLSelectElement): string[] {
  return [...select.options].map((option) => option.textContent ?? "");
}

describe("the choices", () => {
  it("say loading, then offer the repositories, the suggested name and the default", async () => {
    let answer: (response: Response) => void = () => {};
    mockApi({ offered: () => new Promise((resolve) => (answer = resolve)) });
    const form = await renderDialog(false);

    expect(form.dialog).toHaveTextContent(LOADING_REPOSITORIES);
    expect(form.button("Cancel")).toBeEnabled();
    expect(form.queryButton("Create")).toBeNull();
    answer(json(OFFERED));

    await waitFor(() => expect(form.select("Repository")).toBeInTheDocument());
    expect(form.dialog).not.toHaveTextContent(LOADING_REPOSITORIES);
    expect(optionTexts(form.select("Repository"))).toEqual(["webshop", "webshop-infra"]);
    expect(form.select("Repository").value).toBe("repo-shop");
    expect(form.name().value).toBe("story/109-pay-by-invoice");
    expect(optionTexts(form.select("Source branch"))).toEqual(["main", "develop"]);
    expect(form.select("Source branch").value).toBe("main");
    expect(form.dialog).toHaveTextContent(BRANCH_HELP);
    expect(form.button("Create")).toBeEnabled();
    expect(calls).toEqual([{ method: "GET", path: PATH, body: undefined }]);
  });

  it("make Source branch follow the repository, to its default", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.selectOptions(form.select("Repository"), "repo-infra");
    expect(optionTexts(form.select("Source branch"))).toEqual(["develop", "main", "release/1.0"]);
    expect(form.select("Source branch").value).toBe("develop");

    // A source chosen there gives way to the next repository's default.
    await user.selectOptions(form.select("Source branch"), "release/1.0");
    await user.selectOptions(form.select("Repository"), "repo-shop");
    expect(form.select("Source branch").value).toBe("main");
    // The name typed stays.
    expect(form.name().value).toBe("story/109-pay-by-invoice");
  });

  it("say why there are no repositories, with only Close", async () => {
    const user = userEvent.setup();
    mockApi({ offered: () => json({ ...OFFERED, repositories: [], message: NO_REPOSITORIES }) });
    const form = await renderDialog(false);

    expect(await form.q.findByText(NO_REPOSITORIES)).toBeInTheDocument();
    expect(form.q.queryByRole("combobox", { hidden: true })).toBeNull();
    expect(form.queryButton("Create")).toBeNull();
    await user.click(form.button("Close"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("show the tracker's refusal of the list, with only Close", async () => {
    const user = userEvent.setup();
    mockApi({ offered: () => json({ detail: "Not connected to Demo board" }, 409) });
    const form = await renderDialog(false);

    expect(await form.q.findByText(LOAD_REPOSITORIES_ERROR)).toBeInTheDocument();
    expect(form.dialog).toHaveTextContent("Not connected to Demo board");
    expect(form.queryButton("Create")).toBeNull();
    await user.click(form.button("Close"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("are asked anew on every opening", async () => {
    mockApi();
    const client = createQueryClient();
    const tree = (open: boolean) => (
      <FluentProvider theme={theme}>
        <QueryClientProvider client={client}>
          {open && <BranchDialog item={ITEM} onClose={() => {}} />}
        </QueryClientProvider>
      </FluentProvider>
    );
    const { rerender } = render(tree(true));
    await findOverlay(TITLE);
    await waitFor(() => expect(calls).toHaveLength(1));

    rerender(tree(false));
    rerender(tree(true));
    await findOverlay(TITLE);
    await waitFor(() => expect(calls).toHaveLength(2));
  });
});

describe("Create", () => {
  it("makes the branch from what the dialog shows, then closes and names it", async () => {
    const user = userEvent.setup();
    let answer: (response: Response) => void = () => {};
    let sent: Record<string, unknown> = {};
    mockApi({
      create: (body) => {
        sent = body;
        return new Promise((resolve) => (answer = resolve));
      },
    });
    const form = await renderDialog();

    await user.selectOptions(form.select("Repository"), "repo-infra");
    await user.selectOptions(form.select("Source branch"), "release/1.0");
    await user.clear(form.name());
    await user.type(form.name(), "  feature/109-invoices  ");
    await user.click(form.button("Create"));

    // Sending: a spinner in Create, nothing to change or close meanwhile.
    expect(form.button("Create")).toBeDisabled();
    expect(form.button("Create").querySelector(".fui-Spinner")).not.toBeNull();
    expect(form.button("Cancel")).toBeDisabled();
    expect(form.select("Repository")).toBeDisabled();
    expect(form.name()).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(form.onClose).not.toHaveBeenCalled();

    answer(made(sent));
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(creates()).toEqual([
      {
        method: "POST",
        path: PATH,
        body: { repository: "repo-infra", name: "feature/109-invoices", source: "release/1.0" },
      },
    ]);
    expect(notifications).toEqual([
      {
        text: "Branch feature/109-invoices made in webshop-infra",
        intent: "success",
        sticky: false,
      },
    ]);
  });

  it("sends the presets as they are", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.click(form.button("Create"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(creates().map((call) => call.body)).toEqual([
      { repository: "repo-shop", name: "story/109-pay-by-invoice", source: "main" },
    ]);
    expect(notifications.map((n) => n.text)).toEqual([
      "Branch story/109-pay-by-invoice made in webshop",
    ]);
  });

  it("also shows the warning of a branch made but not linked", async () => {
    const user = userEvent.setup();
    const WARNING =
      "Branch 'story/109-pay-by-invoice' created, but linking it to #109 failed: no such item";
    mockApi({ create: (body) => made(body, WARNING) });
    const form = await renderDialog();

    await user.click(form.button("Create"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      ["Branch story/109-pay-by-invoice made in webshop", "success"],
      [WARNING, "warning"],
    ]);
  });

  it("keeps the dialog open with the tracker's refusal, and tries again", async () => {
    const user = userEvent.setup();
    const REFUSAL =
      "Demo board says “Branch create refused: a branch named 'story/109-pay-by-invoice' " +
      "already exists in webshop”";
    let refuse = true;
    mockApi({ create: (body) => (refuse ? json({ detail: REFUSAL }, 409) : made(body)) });
    const form = await renderDialog();

    await user.click(form.button("Create"));

    expect(await form.q.findByText(REFUSAL)).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    expect(form.button("Create")).toBeEnabled();
    expect(form.button("Create").querySelector(".fui-Spinner")).toBeNull();
    // The cursor back in the name, where the refused name is fixed.
    await waitFor(() => expect(form.name()).toHaveFocus());

    refuse = false;
    await user.type(form.name(), "-2");
    await user.click(form.button("Create"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(creates().map((call) => call.body?.name)).toEqual([
      "story/109-pay-by-invoice",
      "story/109-pay-by-invoice-2",
    ]);
  });

  it("shows a bad value's message in the dialog", async () => {
    const user = userEvent.setup();
    const BAD = "'repo-x' is not a repository of #109's project";
    mockApi({ create: () => json({ detail: BAD }, 422) });
    const form = await renderDialog();

    await user.click(form.button("Create"));

    expect(await form.q.findByText(BAD)).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it("puts the cursor back in the dialog after a refusal, so Esc still closes it", async () => {
    const user = userEvent.setup();
    mockApi({ create: () => json({ detail: "Source branch 'main' not found" }, 409) });
    const form = await renderDialog();

    await user.click(form.button("Create"));
    // A browser takes the cursor off a button as it is disabled: here, as it would be there.
    form.button("Create").blur();
    expect(await form.q.findByText("Source branch 'main' not found")).toBeInTheDocument();

    await waitFor(() => expect(form.name()).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("is disabled while the name is empty, Enter in the name creating otherwise", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.clear(form.name());
    expect(form.button("Create")).toBeDisabled();
    await user.type(form.name(), "   ");
    expect(form.button("Create")).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(creates()).toEqual([]);

    await user.type(form.name(), "fix/109");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(creates().map((call) => call.body?.name)).toEqual(["fix/109"]);
  });
});

describe("closing", () => {
  it("Cancel and Esc close it, making nothing", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();

    await user.click(form.button("Cancel"));
    expect(form.onClose).toHaveBeenCalledOnce();

    await user.keyboard("{Escape}");
    expect(form.onClose).toHaveBeenCalledTimes(2);
    expect(creates()).toEqual([]);
  });

  it("closes on a click beside it only while nothing was edited", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderDialog();
    const backdrop = () => document.querySelector(".fui-DialogSurface__backdrop")!;

    await user.type(form.name(), "-x");
    fireEvent.click(backdrop());
    expect(form.onClose).not.toHaveBeenCalled();

    // Back as offered: it closes.
    await user.type(form.name(), "{Backspace}{Backspace}");
    fireEvent.click(backdrop());
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("Close leaves a dialog whose list is still loading", async () => {
    const user = userEvent.setup();
    mockApi({ offered: () => new Promise<Response>(() => {}) });
    const form = await renderDialog(false);

    await user.click(form.button("Cancel"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });
});
