import { FluentProvider } from "@fluentui/react-components";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { OpenForm } from "../forms/FormHost";
import { theme } from "../theme";
import type { TimeCustomer } from "./CustomerCard";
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
  return render(<FluentProvider theme={theme}>{children}</FluentProvider>);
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

  it("has Update project, which opens the project form for the project", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<ProjectMenu customer={ACME} project={BUILD} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Build menu" }));
    expect(await items()).toEqual(["Update project"]);
    await user.click(screen.getByRole("menuitem", { name: "Update project" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({
      kind: "project",
      customer: ACME,
      project: BUILD,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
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

  it("has Add project, which opens the project form for the customer", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    await user.click(screen.getByRole("button", { name: "Acme menu" }));
    expect(await items()).toEqual(["Add project"]);
    await user.click(screen.getByRole("menuitem", { name: "Add project" }));

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "project", customer: ACME });
  });

  it("opens from the keyboard", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    inTheme(<CustomerMenu customer={ACME} onOpenForm={openForm} />);

    screen.getByRole("button", { name: "Acme menu" }).focus();
    await user.keyboard("{Enter}");
    expect(await items()).toEqual(["Add project"]);
    screen.getByRole("menuitem", { name: "Add project" }).focus();
    await user.keyboard("{Enter}");

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "project", customer: ACME });
  });
});
