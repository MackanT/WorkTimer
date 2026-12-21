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
  ADD_SUB,
  ADD_TITLE,
  EXPIRES_NOTE,
  KEEP_TOKEN_PLACEHOLDER,
  NAME_PLACEHOLDER,
  NEW_TOKEN_PLACEHOLDER,
  NOT_USED,
  TOKEN_NOTE,
  TrackerForm,
  UPDATE_TITLE,
  type TrackerChange,
} from "./TrackerForm";

type Tracker = components["schemas"]["Tracker"];

const RESTARTS = " · your tracker connection restarts";

const BOARD: Tracker = {
  name: "Board",
  type: "devops",
  address: "acme-org",
  has_token: true,
  token_expires: "2027-03-01",
  customers: ["Acme", "Globex"],
  disabled_customers: [],
  email: null,
};
const JIRA: Tracker = {
  name: "Jira",
  type: "jira",
  address: "acme.atlassian.net",
  has_token: true,
  token_expires: null,
  customers: ["Acme"],
  disabled_customers: [],
  email: "you@example.com",
};
const DEMO: Tracker = {
  name: "Demo tracker",
  type: "demo",
  address: "https://demo.invalid",
  has_token: true,
  token_expires: null,
  customers: ["Shop"],
  disabled_customers: [],
  email: null,
};
const SPARE: Tracker = { ...BOARD, name: "Spare", customers: [] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** What the form asked, by method and path, with the JSON it sent. */
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

interface Answers {
  /** POST /api/trackers's answer. */
  add?: (body: Record<string, unknown>) => Response;
  /** POST /api/trackers/test's answer. */
  test?: (body: Record<string, unknown>) => Response;
  /** The customers a delete answers it was taken off (the tracker's enabled ones unless said). */
  deleted?: string[];
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** The tracker a write answers: as saved, never a token. */
function answered(body: Record<string, unknown>, old?: Tracker): Tracker {
  return {
    ...(old ?? { has_token: true, customers: [], disabled_customers: [], email: null }),
    name: String(body.name),
    type: (old?.type ?? body.type) as Tracker["type"],
    address: (body.address as string | undefined) ?? old?.address ?? null,
    token_expires: (body.token_expires as string | null) ?? null,
    email: (body.email as string | undefined) ?? old?.email ?? null,
    customers: old?.customers ?? [],
    disabled_customers: old?.disabled_customers ?? [],
    has_token: true,
  };
}

function mockApi({ add, test, deleted: takenOff }: Answers = {}) {
  calls = [];
  const listed = [BOARD, DEMO, JIRA, SPARE];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const path = decodeURIComponent(url.pathname);
      calls.push({ method, path, body });
      if (method === "GET" && path === "/api/trackers") return json({ trackers: listed });
      if (method === "POST" && path === "/api/trackers") {
        return add ? add(body) : json(answered(body), 201);
      }
      if (method === "POST" && path === "/api/trackers/test") {
        return test ? test(body) : json({ ok: true, message: "Connected — projects: Web, Shared" });
      }
      const deleted = path.match(/^\/api\/trackers\/(.+)\/delete$/);
      const old = listed.find((tracker) => tracker.name === deleted?.[1]);
      if (method === "POST" && old) {
        return json({ name: old.name, customers: takenOff ?? old.customers });
      }
      const updated = listed.find((tracker) => path === `/api/trackers/${tracker.name}`);
      if (method === "PUT" && updated) return json(answered(body, updated));
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET" && !call.path.endsWith("/test"));
}

function tests(): Record<string, unknown>[] {
  return calls.filter((call) => call.path === "/api/trackers/test").map((call) => call.body!);
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

interface Options {
  onBack?: () => void;
  closeAsks?: boolean;
  picksForCustomer?: boolean;
}

async function renderForm(tracker?: Tracker, options: Options = {}) {
  const onClose = vi.fn();
  const onDone = vi.fn<(change: TrackerChange) => void>();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <TrackerForm
          tracker={tracker}
          onClose={onClose}
          onBack={options.onBack}
          backLabel={options.onBack && "Back to Trackers"}
          closeAsks={options.closeAsks}
          picksForCustomer={options.picksForCustomer}
          onDone={onDone}
        />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(tracker ? UPDATE_TITLE : ADD_TITLE);
  const q = within(drawer);
  const form = {
    drawer,
    onClose,
    onDone,
    name: () => q.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement,
    field: (label: string) => q.getByLabelText(label) as HTMLInputElement,
    queryField: (label: string) => q.queryByLabelText(label),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    type: () => q.getByRole("group", { name: "Type", hidden: true }),
    answer: () => q.getByRole("status", { hidden: true }),
    question: () => q.getByRole("alertdialog", { hidden: true }),
    queryQuestion: () => q.queryByRole("alertdialog", { hidden: true }),
  };
  // Loaded: Save waits for the user's trackers (the names taken).
  await waitFor(() => expect(calls.some((call) => call.path === "/api/trackers")).toBe(true));
  return form;
}

describe("Add tracker", () => {
  it("starts as an empty Azure DevOps tracker; Add waits for a name, an organisation and a token", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    expect(form.drawer).toHaveTextContent(ADD_SUB);
    expect(form.name()).toHaveValue("");
    expect(form.name()).toHaveAttribute("placeholder", NAME_PLACEHOLDER);
    expect(within(form.type()).getByRole("button", { name: "Azure DevOps", hidden: true }))
      .toHaveAttribute("aria-pressed", "true");
    expect(within(form.type()).getByRole("button", { name: "Jira", hidden: true }))
      .toHaveAttribute("aria-pressed", "false");
    expect(form.drawer).toHaveTextContent("dev.azure.com/");
    expect(form.field("Personal access token")).toHaveAttribute("type", "password");
    expect(form.field("Personal access token")).toHaveAttribute(
      "placeholder",
      NEW_TOKEN_PLACEHOLDER,
    );
    expect(form.drawer).not.toHaveTextContent(TOKEN_NOTE);
    expect(form.drawer).toHaveTextContent(EXPIRES_NOTE);
    expect(form.queryButton("Delete")).toBeNull();
    expect(form.drawer).not.toHaveTextContent("Used by");

    const add = form.button("Add");
    expect(add).toBeDisabled();
    await user.type(form.name(), "Company DevOps");
    await user.type(form.field("Organisation"), "acme");
    expect(add).toBeDisabled();
    await user.type(form.field("Personal access token"), "secret-pat");
    expect(add).toBeEnabled();
  });

  it("adds an Azure DevOps tracker with its expiry, notifies and is done", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), " Company DevOps ");
    await user.type(form.field("Organisation"), " acme ");
    await user.type(form.field("Personal access token"), "secret-pat");
    fireEvent.change(form.field("Token expires"), { target: { value: "2027-06-30" } });
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onDone).toHaveBeenCalledOnce());
    expect(form.onDone).toHaveBeenCalledWith({ kind: "added", name: "Company DevOps" });
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/trackers",
        body: {
          name: "Company DevOps",
          type: "devops",
          address: "acme",
          email: null,
          token: "secret-pat",
          token_expires: "2027-06-30",
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([
      { text: `Company DevOps added${RESTARTS}`, intent: "success", sticky: false },
    ]);
  });

  it("adds a Jira tracker with its site, account email and API token", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.click(within(form.type()).getByRole("button", { name: "Jira", hidden: true }));
    expect(form.queryField("Organisation")).toBeNull();
    await user.type(form.name(), "Company Jira");
    await user.type(form.field("Site"), "acme.atlassian.net");
    await user.type(form.field("API token"), "api-token");
    expect(form.button("Add")).toBeDisabled(); // the account email is needed too
    await user.type(form.field("Account email"), "me@example.com");
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onDone).toHaveBeenCalledOnce());
    expect(writes()[0].body).toEqual({
      name: "Company Jira",
      type: "jira",
      address: "acme.atlassian.net",
      email: "me@example.com",
      token: "api-token",
      token_expires: null,
      request_id: expect.any(String),
    });
  });

  it("says a tracker added from the customer form is picked for it", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(undefined, { picksForCustomer: true });

    await user.type(form.name(), "Company DevOps");
    await user.type(form.field("Organisation"), "acme");
    await user.type(form.field("Personal access token"), "secret-pat");
    await user.click(form.button("Add"));

    await waitFor(() =>
      expect(notifications).toEqual([
        {
          text: `Company DevOps added and picked for this customer${RESTARTS}`,
          intent: "success",
          sticky: false,
        },
      ]),
    );
  });

  it("refuses another tracker's name as you type, as the server counts names", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();
    await user.type(form.field("Organisation"), "acme");
    await user.type(form.field("Personal access token"), "secret-pat");

    await user.type(form.name(), " Board ");
    expect(form.drawer).toHaveTextContent("A tracker named Board exists already.");
    expect(form.button("Add")).toBeDisabled();

    await user.clear(form.name());
    await user.type(form.name(), "board"); // letter case as typed: another name
    expect(form.drawer).not.toHaveTextContent("exists already");
    expect(form.button("Add")).toBeEnabled();
  });

  it("keeps the form open with the server's refusal", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => json({ detail: "A tracker named Taken exists already." }, 409) });
    const form = await renderForm();

    await user.type(form.name(), "Taken");
    await user.type(form.field("Organisation"), "acme");
    await user.type(form.field("Personal access token"), "secret-pat");
    await user.click(form.button("Add"));

    await waitFor(() =>
      expect(form.drawer).toHaveTextContent("A tracker named Taken exists already."),
    );
    expect(form.onDone).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("Cancel closes at once, or goes back when it was opened from another form", async () => {
    const user = userEvent.setup();
    mockApi();
    const onBack = vi.fn();
    const form = await renderForm(undefined, { onBack });

    await user.type(form.name(), "Half typed");
    await user.click(form.button("Cancel"));

    expect(onBack).toHaveBeenCalledOnce();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.queryQuestion()).toBeNull();
  });
});

describe("Update tracker", () => {
  it("shows the tracker without its token, its type as text and who uses it", async () => {
    mockApi();
    const form = await renderForm(BOARD);

    expect(form.drawer).toHaveTextContent("Board"); // the sub-line
    expect(form.name()).toHaveValue("Board");
    expect(within(form.type()).queryByRole("button", { hidden: true })).toBeNull();
    expect(form.type()).toHaveTextContent("Azure DevOps");
    expect(form.field("Organisation")).toHaveValue("acme-org");
    expect(form.field("Personal access token")).toHaveValue("");
    expect(form.field("Personal access token")).toHaveAttribute(
      "placeholder",
      KEEP_TOKEN_PLACEHOLDER,
    );
    expect(form.drawer).toHaveTextContent(TOKEN_NOTE);
    expect(form.field("Token expires")).toHaveValue("2027-03-01");
    expect(form.drawer).toHaveTextContent("Used byAcme, Globex");
    expect(form.button("Save")).toBeDisabled(); // nothing changed
    expect(form.button("Delete")).toBeEnabled();
  });

  it("renames it and sets the expiry, the stored token kept", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.clear(form.name());
    await user.type(form.name(), "Acme board");
    fireEvent.change(form.field("Token expires"), { target: { value: "2027-09-01" } });
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onDone).toHaveBeenCalledOnce());
    expect(form.onDone).toHaveBeenCalledWith({ kind: "updated", from: "Board", name: "Acme board" });
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/trackers/Board",
        // No token: the stored one stays.
        body: {
          name: "Acme board",
          address: "acme-org",
          token_expires: "2027-09-01",
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([
      { text: `Acme board updated${RESTARTS}`, intent: "success", sticky: false },
    ]);
  });

  it("clears the expiry date", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.click(form.button("Clear the expiry date"));
    expect(form.field("Token expires")).toHaveValue("");
    expect(form.queryButton("Clear the expiry date")).toBeNull();
    await user.click(form.button("Save"));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toMatchObject({ token_expires: null });
  });

  it("sends a new token pasted in", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.type(form.field("Personal access token"), " new-pat ");
    await user.click(form.button("Save"));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toEqual({
      name: "Board",
      address: "acme-org",
      token: "new-pat",
      token_expires: "2027-03-01",
      request_id: expect.any(String),
    });
  });

  it("shows Jira's account email as stored; left empty it stays, as the token does", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(JIRA);

    expect(form.field("Site")).toHaveValue("acme.atlassian.net");
    expect(form.field("Account email")).toHaveValue("you@example.com");
    expect(form.field("API token")).toHaveValue("");
    await user.clear(form.field("Account email"));
    expect(form.button("Save")).toBeDisabled(); // an empty email is no change
    await user.type(form.field("API token"), "new-api-token");
    await user.click(form.button("Save"));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toEqual({
      name: "Jira",
      address: "acme.atlassian.net",
      token: "new-api-token",
      token_expires: null,
      request_id: expect.any(String),
    });
  });

  it("has the Demo tracker's name and expiry only", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(DEMO);

    expect(form.type()).toHaveTextContent("Demo");
    for (const label of ["Organisation", "Site", "Account email", "API token"]) {
      expect(form.queryField(label)).toBeNull();
    }
    expect(form.queryField("Personal access token")).toBeNull();
    expect(form.drawer).not.toHaveTextContent(TOKEN_NOTE);
    fireEvent.change(form.field("Token expires"), { target: { value: "2027-01-31" } });
    await user.click(form.button("Save"));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "PUT",
      path: "/api/trackers/Demo tracker",
      body: { name: "Demo tracker", token_expires: "2027-01-31", request_id: expect.any(String) },
    });
  });

  it("says when no customer uses it", async () => {
    mockApi();
    const form = await renderForm(SPARE);

    expect(form.drawer).toHaveTextContent(`Used by${NOT_USED}`);
  });
});

describe("Test connection", () => {
  it("tries the form's values with the stored token for the empty field, and says what it found", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.click(form.button("Test connection"));

    await waitFor(() =>
      expect(form.answer()).toHaveTextContent("Connected — projects: Web, Shared"),
    );
    expect(tests()).toEqual([
      { type: "devops", address: "acme-org", email: null, token: "", stored: "Board" },
    ]);
    expect(writes()).toEqual([]); // nothing is saved
  });

  it("says why it did not connect, and forgets the answer once a connection field changes", async () => {
    const user = userEvent.setup();
    mockApi({ test: () => json({ ok: false, message: "Connection failed: 401 Unauthorized" }) });
    const form = await renderForm();
    await user.type(form.field("Organisation"), "acme");
    await user.type(form.field("Personal access token"), "wrong");

    await user.click(form.button("Test connection"));
    await waitFor(() =>
      expect(form.answer()).toHaveTextContent("Connection failed: 401 Unauthorized"),
    );
    expect(tests()).toEqual([
      { type: "devops", address: "acme", email: null, token: "wrong", stored: null },
    ]);

    await user.type(form.name(), "Board two"); // not a connection field
    expect(form.answer()).toHaveTextContent("Connection failed");
    await user.type(form.field("Personal access token"), "!");
    expect(form.answer()).toHaveTextContent("");
  });

  it("tries the Demo tracker by its name", async () => {
    const user = userEvent.setup();
    mockApi({ test: () => json({ ok: true, message: "Connected — projects: Webshop" }) });
    const form = await renderForm(DEMO);

    await user.click(form.button("Test connection"));

    await waitFor(() => expect(form.answer()).toHaveTextContent("Connected — projects: Webshop"));
    expect(tests()).toEqual([
      { type: "demo", address: null, email: null, token: null, stored: "Demo tracker" },
    ]);
  });
});

describe("Delete", () => {
  it("asks first in the footer, naming the customers that lose their tracker", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.click(form.button("Delete"));

    expect(form.question()).toHaveAccessibleName("Delete Board?");
    expect(form.question()).toHaveTextContent(
      "Acme and Globex lose their tracker. Their time entries stay as they are.",
    );
    await user.click(form.button("Keep it"));
    expect(form.queryQuestion()).toBeNull();
    expect(writes()).toEqual([]);
  });

  it("deletes it with a request id, notifies who has no tracker now and is done", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.click(form.button("Delete"));
    await user.click(within(form.question()).getByRole("button", { name: "Delete", hidden: true }));

    await waitFor(() => expect(form.onDone).toHaveBeenCalledOnce());
    expect(form.onDone).toHaveBeenCalledWith({ kind: "deleted", name: "Board" });
    expect(writes()).toEqual([
      { method: "POST", path: "/api/trackers/Board/delete", body: { request_id: expect.any(String) } },
    ]);
    expect(notifications).toEqual([
      {
        text: `Board deleted · Acme and Globex have no tracker now${RESTARTS}`,
        intent: "success",
        sticky: false,
      },
    ]);
  });

  it("names the disabled customers too, each marked (disabled)", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm({ ...BOARD, disabled_customers: ["Initech"] });

    await user.click(form.button("Delete"));

    expect(form.question()).toHaveTextContent(
      "Acme, Globex and Initech (disabled) lose their tracker. " +
        "Their time entries stay as they are.",
    );
  });

  it("names a disabled customer alone, marked (disabled)", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm({ ...SPARE, disabled_customers: ["Initech"] });

    await user.click(form.button("Delete"));

    expect(form.question()).toHaveTextContent(
      "Initech (disabled) loses its tracker. Its time entries stay as they are.",
    );
  });

  it("notifies who has no tracker now as before, disabled customers unmarked", async () => {
    const user = userEvent.setup();
    mockApi({ deleted: ["Acme", "Globex", "Initech"] });
    const form = await renderForm({ ...BOARD, disabled_customers: ["Initech"] });

    await user.click(form.button("Delete"));
    await user.click(within(form.question()).getByRole("button", { name: "Delete", hidden: true }));

    await waitFor(() => expect(form.onDone).toHaveBeenCalledOnce());
    expect(notifications.map((n) => n.text)).toEqual([
      `Board deleted · Acme, Globex and Initech have no tracker now${RESTARTS}`,
    ]);
  });

  it("says when no customer uses it", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(SPARE);

    await user.click(form.button("Delete"));

    expect(form.question()).toHaveTextContent("No customer uses it.");
  });
});

describe("Closing", () => {
  it("asks first with changes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.type(form.name(), "!");
    await user.click(form.button("Close"));

    expect(form.question()).toHaveAccessibleName("Discard your changes?");
    expect(form.onClose).not.toHaveBeenCalled();
    await user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("closes at once without changes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD);

    await user.click(form.button("Close"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("asks first while the customer form behind it has unsaved edits", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BOARD, { onBack: vi.fn(), closeAsks: true });

    await user.click(form.button("Close"));

    expect(form.question()).toHaveAccessibleName("Discard your changes?");
    expect(form.onClose).not.toHaveBeenCalled();
    await user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("the back arrow returns without asking when nothing changed", async () => {
    const user = userEvent.setup();
    mockApi();
    const onBack = vi.fn();
    const form = await renderForm(BOARD, { onBack, closeAsks: true });

    await user.click(form.button("Back to Trackers"));

    expect(onBack).toHaveBeenCalledOnce();
    expect(form.queryQuestion()).toBeNull();
  });
});
