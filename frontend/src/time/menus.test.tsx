import { FluentProvider, menuDividerClassNames } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { OpenForm } from "../forms/FormHost";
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
