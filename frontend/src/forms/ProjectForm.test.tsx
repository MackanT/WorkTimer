import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, NETWORK_ERROR } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { ProjectForm } from "./ProjectForm";

type Project = components["schemas"]["Project"];
type TimeCustomer = components["schemas"]["TimeCustomer"];

const BUILD = { id: 11, name: "Build", hours: 2.5, bonus: 1000, running: false };
const SUPPORT = { id: 12, name: "Support", hours: 0, bonus: 0, running: false };
const ACME: TimeCustomer = {
  id: 1,
  name: "Acme",
  currency: "SEK",
  color: "#38bdf8",
  projects: [BUILD, SUPPORT],
};

/** Acme's projects as GET /api/projects lists them: Old is disabled. */
const LISTED: Project[] = [
  { id: 11, customer_id: 1, name: "Build", enabled: true, work_item_id: 4812 },
  { id: 13, customer_id: 1, name: "Old", enabled: false, work_item_id: 77 },
  { id: 12, customer_id: 1, name: "Support", enabled: true, work_item_id: null },
];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Answers {
  /** POST /api/projects's answer. */
  add?: () => Response;
  /** PUT /api/projects/{id}'s answer. */
  update?: () => Response;
  /** POST /api/projects/{id}/enable's answer. */
  enable?: (id: number) => Response;
  /** GET /api/projects's projects (LISTED unless said). */
  listed?: Project[];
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

function mockApi({ add, update, enable, listed = LISTED }: Answers = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname + url.search, body });
      if (method === "GET" && url.pathname === "/api/projects") return json({ projects: listed });
      if (method === "POST" && url.pathname === "/api/projects") {
        return add ? add() : json({ id: 99, enabled_again: false }, 201);
      }
      const enabling = url.pathname.match(/^\/api\/projects\/(\d+)\/enable$/);
      if (method === "POST" && enabling) {
        const id = Number(enabling[1]);
        if (enable) return enable(id);
        const found = listed.find((p) => p.id === id);
        return found ? json({ ...found, enabled: true }) : json({ detail: "No such project" }, 404);
      }
      if (method === "PUT" && url.pathname.startsWith("/api/projects/")) {
        return update
          ? update()
          : json({ id: 11, customer_id: 1, name: body.name, enabled: true, work_item_id: body.work_item_id });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

async function renderForm(project?: typeof BUILD, customer: TimeCustomer = ACME) {
  const onClose = vi.fn();
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <ProjectForm customer={customer} project={project} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(project ? "Update project" : "Add project");
  // The customer's projects have loaded.
  await waitFor(() =>
    expect(within(drawer).queryByText("Loading the projects…")).not.toBeInTheDocument(),
  );
  const q = within(drawer);
  return {
    onClose,
    drawer,
    name: () => q.getByRole("textbox", { name: "Name", hidden: true }) as HTMLInputElement,
    workItem: () =>
      q.getByRole("textbox", { name: "Default work item (Git ID)", hidden: true }) as HTMLInputElement,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    disabledList: () => q.queryByRole("group", { name: "Disabled projects on Acme", hidden: true }),
  };
}

describe("Add project", () => {
  it("shows its customer with the dot, an empty name and no work item; Add waits for a name", async () => {
    mockApi();
    const form = await renderForm();

    expect(form.drawer).toHaveTextContent("Customer");
    expect(form.drawer.querySelectorAll("[data-dot]")).toHaveLength(2); // the sub-line's and the field's
    expect(form.name().value).toBe("");
    expect(form.name()).toHaveAttribute("placeholder", "e.g. Data platform");
    expect(form.workItem().value).toBe("");
    expect(form.queryButton("Clear")).not.toBeInTheDocument();
    expect(form.button("Add")).toBeDisabled();
    expect(calls.map((c) => c.path)).toEqual(["/api/projects?customer_id=1"]);
  });

  it("has no dot for a customer without a colour", async () => {
    mockApi();
    const form = await renderForm(undefined, { ...ACME, color: null });

    expect(form.drawer.querySelector("[data-dot]")).toBeNull();
  });

  it("adds the project, notifies and closes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "  Migration ");
    await user.type(form.workItem(), "1207");
    expect(form.button("Add")).toBeEnabled();
    await user.click(form.button("Add"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: "/api/projects",
        body: {
          customer_id: 1,
          name: "Migration",
          work_item_id: 1207,
          request_id: expect.any(String),
        },
      },
    ]);
    expect(notifications).toEqual([{ text: "Migration added", intent: "success", sticky: false }]);
  });

  it("refuses an enabled project's name before saving", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "Build");

    expect(form.drawer).toHaveTextContent("Acme already has a project named Build.");
    expect(form.name()).toHaveAttribute("aria-invalid", "true");
    expect(form.button("Add")).toBeDisabled();
    await user.type(form.name(), "s");
    expect(form.drawer).not.toHaveTextContent("already has a project");
    expect(form.button("Add")).toBeEnabled();
  });

  it("offers to enable a disabled project of that name again", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => json({ id: 13, enabled_again: true }, 201) });
    const form = await renderForm();
    await user.type(form.workItem(), "5");

    await user.type(form.name(), "Old");

    expect(form.drawer).toHaveTextContent(
      "Old was disabled. Saving enables it again, with its time as it was.",
    );
    expect(form.queryButton("Add")).not.toBeInTheDocument();
    // Its own work item comes back with it.
    expect(form.workItem().value).toBe("77");
    expect(form.workItem()).toBeDisabled();
    expect(form.queryButton("Clear")).not.toBeInTheDocument();

    await user.click(form.button("Enable again"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ customer_id: 1, name: "Old", work_item_id: 77 });
    expect(notifications.map((n) => n.text)).toEqual(["Old enabled again"]);
  });

  it("says a work item is a number", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();
    await user.type(form.name(), "Migration");

    for (const bad of ["12a", "-4", "0", "1.5"]) {
      await user.clear(form.workItem());
      await user.type(form.workItem(), bad);
      expect(form.drawer).toHaveTextContent("A work item is a number.");
      expect(form.button("Add")).toBeDisabled();
    }
    await user.click(form.button("Clear"));
    expect(form.workItem().value).toBe("");
    expect(form.drawer).not.toHaveTextContent("A work item is a number.");
    expect(form.button("Add")).toBeEnabled();
  });

  it("keeps the form open with the server's refusal", async () => {
    const user = userEvent.setup();
    mockApi({ add: () => json({ detail: "Migration already exists" }, 409) });
    const form = await renderForm();

    await user.type(form.name(), "Migration");
    await user.click(form.button("Add"));

    expect(await within(form.drawer).findByText("Migration already exists")).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("asks before closing once something is typed", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "M");
    await user.click(form.button("Close"));

    expect(within(form.drawer).getByRole("alertdialog", { hidden: true })).toHaveAccessibleName(
      "Discard your changes?",
    );
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it("closes on Cancel at once", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "M");
    await user.click(form.button("Cancel"));

    expect(form.onClose).toHaveBeenCalledOnce();
    expect(writes()).toEqual([]);
  });
});

describe("Add project: the disabled projects", () => {
  it("lists the customer's disabled projects under the form, each with Enable", async () => {
    mockApi();
    const form = await renderForm();

    const list = form.disabledList();
    expect(list).not.toBeNull();
    expect(list).toHaveTextContent("Disabled projects on Acme");
    const rows = within(list!).getAllByRole("listitem", { hidden: true });
    expect(rows.map((row) => row.textContent)).toEqual(["OldEnable"]);
    expect(within(rows[0]).getByRole("button", { hidden: true })).toHaveAccessibleName(
      "Enable Old",
    );
    // A project has no colour of its own: no dot (Add customer's rows have their customer's).
    expect(list!.querySelector("[data-dot]")).toBeNull();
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
        path: "/api/projects/13/enable",
        body: { request_id: expect.any(String) },
      },
    ]);
    expect(notifications).toEqual([
      { text: "Old enabled again", intent: "success", sticky: false },
    ]);
  });

  it("keeps the form open with a refusal, and a retry after a lost answer sends its id", async () => {
    const user = userEvent.setup();
    let tries = 0;
    mockApi({
      enable: () => {
        tries += 1;
        if (tries === 1) throw new TypeError("Failed to fetch");
        return json({ detail: "Acme is disabled" }, 409);
      },
    });
    const form = await renderForm();

    await user.click(form.button("Enable Old"));
    expect(await within(form.drawer).findByText(NETWORK_ERROR)).toBeInTheDocument();
    await user.click(form.button("Enable Old"));

    expect(await within(form.drawer).findByText("Acme is disabled")).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
    const [first, retry] = writes();
    expect(retry.body?.request_id).toBe(first.body?.request_id);
  });

  it("is left out while the name typed is a disabled project's: Save enables it then", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm();

    await user.type(form.name(), "Old");

    expect(form.disabledList()).toBeNull();
    expect(form.queryButton("Enable Old")).not.toBeInTheDocument();
    expect(form.button("Enable again")).toBeEnabled();
  });

  it("is left out when the customer has no disabled projects", async () => {
    mockApi({ listed: LISTED.filter((p) => p.enabled) });
    const form = await renderForm();

    expect(form.disabledList()).toBeNull();
    expect(form.drawer).not.toHaveTextContent("Disabled projects");
  });

  it("is left out when updating", async () => {
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    expect(form.disabledList()).toBeNull();
    expect(form.queryButton("Enable Old")).not.toBeInTheDocument();
  });
});

describe("Update project", () => {
  it("shows the project's name and work item; Save waits for a change", async () => {
    mockApi();
    const form = await renderForm(BUILD);

    expect(form.name().value).toBe("Build");
    await waitFor(() => expect(form.workItem().value).toBe("4812"));
    expect(form.button("Save")).toBeDisabled();
    expect(form.button("Clear")).toBeEnabled();
  });

  it("closes at once without changes", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    await user.click(form.button("Close"));

    expect(form.onClose).toHaveBeenCalledOnce();
  });

  it("renames the project, its work item kept", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    await user.clear(form.name());
    await user.type(form.name(), "Platform ");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/projects/11",
        body: { name: "Platform", work_item_id: 4812, request_id: expect.any(String) },
      },
    ]);
    expect(notifications.map((n) => n.text)).toEqual(["Platform updated"]);
  });

  it("clears the work item", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    await user.click(form.button("Clear"));
    expect(form.workItem().value).toBe("");
    expect(form.button("Save")).toBeEnabled();
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0].body).toMatchObject({ name: "Build", work_item_id: null });
    expect(notifications.map((n) => n.text)).toEqual(["Build updated"]);
  });

  it("changes only the work item", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(SUPPORT);

    await user.type(form.workItem(), "3301");
    await user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalledOnce());
    expect(writes()[0]).toMatchObject({
      path: "/api/projects/12",
      body: { name: "Support", work_item_id: 3301 },
    });
  });

  it("is unchanged again when the name is typed back", async () => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    await user.type(form.name(), "x");
    expect(form.button("Save")).toBeEnabled();
    await user.type(form.name(), "{Backspace}");

    expect(form.button("Save")).toBeDisabled();
  });

  it.each([
    ["Support", "Acme already has a project named Support."],
    ["Old", "A disabled project of Acme is named Old."],
  ])("refuses another project's name, %s", async (taken, message) => {
    const user = userEvent.setup();
    mockApi();
    const form = await renderForm(BUILD);
    await waitFor(() => expect(form.workItem().value).toBe("4812"));

    await user.clear(form.name());
    await user.type(form.name(), taken);

    expect(form.drawer).toHaveTextContent(message);
    expect(form.button("Save")).toBeDisabled();
    expect(form.queryButton("Enable again")).not.toBeInTheDocument();
  });
});
