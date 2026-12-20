import { FluentProvider, menuDividerClassNames } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient, NETWORK_ERROR } from "../api/client";
import type { OpenForm } from "../forms/FormHost";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import type { TimeCustomer } from "./CustomerCard";
import { NOT_WHILE_EDITING } from "./EditOrder";
import { CustomerMenu, ProjectMenu } from "./menus";

const BUILD = { id: 11, name: "Build", hours: 2.5, bonus: 1000, running: false };
const ACME: TimeCustomer = {
  id: 1,
  name: "Acme",
  currency: "SEK",
  color: "#38bdf8",
  projects: [BUILD],
};

function inTheme(children: ReactNode) {
  return render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>
    </FluentProvider>,
  );
}

/** No timer runs (GET /api/timers); the disables are counted, never answered. */
function mockApi() {
  const fetchMock = vi.fn<typeof fetch>(
    async () =>
      new Response(JSON.stringify({ timers: [] }), {
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Acme with two disabled projects (GET /api/time's disabled_projects). */
const ACME_WITH_DISABLED: TimeCustomer = {
  ...ACME,
  disabled_projects: [
    { id: 21, name: "Fleet pilot" },
    { id: 22, name: "Training" },
  ],
};

let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

/** What was sent, by method and path, with the JSON body. */
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

/**
 * The enables answered (POST /api/projects/{id}/enable: the project, enabled),
 * or by `enable`; anything else is GET /api/timers's none. Returns the calls.
 */
function mockEnableApi(enable?: (id: number) => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      const enabling = url.pathname.match(/^\/api\/projects\/(\d+)\/enable$/);
      const reply = (answer: unknown, status = 200) =>
        new Response(JSON.stringify(answer), {
          status,
          headers: { "content-type": "application/json" },
        });
      if (method === "POST" && enabling) {
        const id = Number(enabling[1]);
        if (enable) return enable(id);
        const name = ACME_WITH_DISABLED.disabled_projects?.find((p) => p.id === id)?.name;
        return reply({ id, customer_id: 1, name, enabled: true, work_item_id: null });
      }
      return reply({ timers: [] });
    }),
  );
  return calls;
}

/** The writes among the calls. */
function posts(calls: Call[]): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

/** The confirmation's title, once it is open (aria-hidden or not, see src/test/overlays.ts). */
async function confirmationTitle(): Promise<string> {
  const dialog = await waitFor(() => {
    const [found] = screen.queryAllByRole("alertdialog", { hidden: true });
    if (!found) throw new Error("No confirmation is open");
    return found;
  });
  return within(dialog).getByRole("heading", { hidden: true }).textContent ?? "";
}

/** The open menu's items, by their text. */
async function items(): Promise<string[]> {
  const menu = await screen.findByRole("menu");
  return within(menu)
    .getAllByRole("menuitem")
    .map((item) => item.textContent ?? "");
}

describe("a project row's menu", () => {
  it("is a ⋮ button named after the project", () => {
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={vi.fn()} />);

    const button = screen.getByRole("button", { name: "Build menu" });
    expect(button).toHaveAttribute("aria-haspopup", "menu");
    expect(button).toHaveTextContent("");
  });

  it("has Add time entry first, which opens the entry form for the project", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    expect(await items()).toEqual([
      "Add time entry",
      "Start from past time",
      "Manage entries",
      "Update project",
      "Disable project",
    ]);
    await user.click(screen.getByRole("menuitem", { name: "Add time entry" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({
      kind: "entry",
      customer: ACME,
      project: BUILD,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("has a divider before Update project", async () => {
    const user = userEvent.setup();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    const menu = await screen.findByRole("menu");
    const divider = `.${menuDividerClassNames.root}`;
    const parts = [...menu.querySelectorAll(`[role="menuitem"], ${divider}`)].map((part) =>
      part.matches(divider) ? "—" : (part.textContent ?? ""),
    );

    expect(parts).toEqual([
      "Add time entry",
      "Start from past time",
      "Manage entries",
      "—",
      "Update project",
      "Disable project",
    ]);
  });

  it("has Start from past time second, which opens its form for the project", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    expect((await items())[1]).toBe("Start from past time");
    await user.click(screen.getByRole("menuitem", { name: "Start from past time" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({
      kind: "pastStart",
      customer: ACME,
      project: BUILD,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("has Manage entries third, which opens the project's entries", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    expect((await items())[2]).toBe("Manage entries");
    await user.click(screen.getByRole("menuitem", { name: "Manage entries" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({
      kind: "entries",
      customer: ACME,
      project: BUILD,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("has Update project, which opens the project form for the project", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Update project" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({
      kind: "project",
      customer: ACME,
      project: BUILD,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("has Disable project last, which asks first", async () => {
    const fetchMock = mockApi();
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable project" }));

    expect(await confirmationTitle()).toBe("Disable Build?");
    expect(openForm).not.toHaveBeenCalled();
    const asked = fetchMock.mock.calls.map(([, init]) => init?.method ?? "GET");
    expect(asked).not.toContain("POST");
  });
});

describe("in Edit order", () => {
  it.each([
    [
      "a project row's",
      "Build menu",
      (openForm: OpenForm) => (
        <ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} disabled />
      ),
    ],
    [
      "a card's",
      "Acme menu",
      (openForm: OpenForm) => <CustomerMenu customer={ACME} onOpenForm={openForm} disabled />,
    ],
  ])("%s ⋮ is disabled, says why and opens nothing", async (_, name, menu) => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(menu(openForm));

    const button = screen.getByRole("button", { name });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("title", NOT_WHILE_EDITING);
    await user.click(button);
    button.focus(); // it still takes the focus, so its title reaches the keyboard too
    await user.keyboard("{Enter}");
    await user.keyboard("{ArrowDown}");

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(openForm).not.toHaveBeenCalled();
  });
});

describe("a card's menu", () => {
  it("is a ⋮ button named after the customer", () => {
    inTheme(<CustomerMenu customer={ACME} onOpenForm={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Acme menu" })).toHaveAttribute(
      "aria-haspopup",
      "menu",
    );
  });

  it("has Update customer first, which opens the customer form for the customer", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    expect(await items()).toEqual(["Update customer", "Add project", "Disable customer"]);
    await user.click(screen.getByRole("menuitem", { name: "Update customer" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "customer", customer: ACME });
  });

  it("has Add project, which opens the project form for the customer", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Add project" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "project", customer: ACME });
  });

  it("has Disable customer last, which asks first", async () => {
    mockApi();
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Disable customer" }));

    expect(await confirmationTitle()).toBe("Disable Acme?");
    expect(openForm).not.toHaveBeenCalled();
  });

  it("opens from the keyboard", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    screen.getByRole("button", { name: "Acme menu" }).focus();
    await user.keyboard("{Enter}");
    expect(await items()).toEqual(["Update customer", "Add project", "Disable customer"]);
    screen.getByRole("menuitem", { name: "Add project" }).focus();
    await user.keyboard("{Enter}");

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "project", customer: ACME });
  });
});

describe("a card's menu: Enable a project", () => {
  it("is left out when the customer has no disabled projects", async () => {
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={{ ...ACME, disabled_projects: [] }} onOpenForm={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));

    expect(await items()).toEqual(["Update customer", "Add project", "Disable customer"]);
  });

  it("follows Add project with the number of disabled projects, folded", async () => {
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));

    expect(await items()).toEqual([
      "Update customer",
      "Add project",
      "Enable a project (2)",
      "Disable customer",
    ]);
    expect(screen.getByRole("menuitem", { name: "Enable a project (2)" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("unfolds the projects inside the menu, which stays open, and folds them again", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    const unfold = await screen.findByRole("menuitem", { name: "Enable a project (2)" });
    await user.click(unfold);

    expect(await items()).toEqual([
      "Update customer",
      "Add project",
      "Enable a project (2)",
      "Fleet pilot",
      "Training",
      "Disable customer",
    ]);
    expect(unfold).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("menuitem", { name: "Enable Fleet pilot" })).toBeInTheDocument();
    await user.click(unfold);
    expect(await items()).toEqual([
      "Update customer",
      "Add project",
      "Enable a project (2)",
      "Disable customer",
    ]);
    expect(openForm).not.toHaveBeenCalled();
  });

  it("enables a project at once on a click, closes the menu and notifies", async () => {
    const calls = mockEnableApi();
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Enable a project (2)" }));
    await user.click(screen.getByRole("menuitem", { name: "Enable Training" }));

    await waitFor(() =>
      expect(notifications).toEqual([
        { text: "Training enabled again", intent: "success", sticky: false },
      ]),
    );
    expect(posts(calls)).toEqual([
      { method: "POST", path: "/api/projects/22/enable", body: { request_id: expect.any(String) } },
    ]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog", { hidden: true })).not.toBeInTheDocument();
    expect(openForm).not.toHaveBeenCalled();
  });

  it("opens folded again after it closed", async () => {
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    await user.click(await screen.findByRole("menuitem", { name: "Enable a project (2)" }));
    expect(await items()).toContain("Training");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Acme menu" }));

    expect(await items()).not.toContain("Training");
  });

  it("unfolds and enables from the keyboard", async () => {
    const calls = mockEnableApi();
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={vi.fn()} />);

    screen.getByRole("button", { name: "Acme menu" }).focus();
    await user.keyboard("{Enter}");
    screen.getByRole("menuitem", { name: "Enable a project (2)" }).focus();
    await user.keyboard("{Enter}");
    // jsdom has no layout for the menu's arrow keys: the item is focused as they would.
    (await screen.findByRole("menuitem", { name: "Enable Fleet pilot" })).focus();
    await user.keyboard("{Enter}");

    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0].path).toBe("/api/projects/21/enable");
  });

  it("says so in a notification when the enable fails, and a retry sends its request id", async () => {
    let tries = 0;
    const calls = mockEnableApi(() => {
      tries += 1;
      throw new TypeError("Failed to fetch");
    });
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={vi.fn()} />);

    for (let attempt = 0; attempt < 2; attempt++) {
      await user.click(screen.getByRole("button", { name: "Acme menu" }));
      await user.click(await screen.findByRole("menuitem", { name: "Enable a project (2)" }));
      await user.click(screen.getByRole("menuitem", { name: "Enable Fleet pilot" }));
      await waitFor(() => expect(notifications).toHaveLength(attempt + 1));
    }

    expect(tries).toBe(2);
    expect(notifications.map((n) => [n.text, n.intent])).toEqual([
      [NETWORK_ERROR, "error"],
      [NETWORK_ERROR, "error"],
    ]);
    const [first, retry] = posts(calls);
    expect(retry.body?.request_id).toBe(first.body?.request_id);
  });

  it("is not offered in Edit order", async () => {
    const user = userEvent.setup();
    inTheme(<CustomerMenu customer={ACME_WITH_DISABLED} onOpenForm={vi.fn()} disabled />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});
