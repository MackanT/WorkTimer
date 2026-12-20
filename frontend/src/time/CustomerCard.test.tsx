import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { OpenForm } from "../forms/FormHost";
import { theme } from "../theme";
import { CustomerCard, type TimeCustomer } from "./CustomerCard";

const ACME: TimeCustomer = {
  id: 1,
  name: "Acme",
  currency: "SEK",
  projects: [
    { id: 11, name: "Build", hours: 2.5, bonus: 1000.5, running: false },
    { id: 12, name: "Support", hours: 1.25, bonus: 250, running: true },
    { id: 13, name: "Idle", hours: 0, bonus: 0, running: false },
  ],
};

// The rows ask /api/timers for their running timers' times: none here
// (timers/start.test.tsx has rows with one).
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ timers: [] }), {
          headers: { "content-type": "application/json" },
        }),
    ),
  );
});

function renderCard(customer: TimeCustomer, showBonus = false, openForm: OpenForm = vi.fn()) {
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <CustomerCard customer={customer} showBonus={showBonus} onOpenForm={openForm} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  return screen.getByRole("region", { name: customer.name });
}

function rows(card: HTMLElement) {
  return within(card)
    .queryAllByRole("listitem")
    .map((row) => row.textContent);
}

describe("a customer's card", () => {
  it("shows its name, its hours in total and a row per project", () => {
    const card = renderCard(ACME);

    expect(within(card).getByRole("heading", { level: 2, name: "Acme" })).toBeInTheDocument();
    expect(within(card).getByText("3.75 h")).toBeInTheDocument();
    expect(rows(card)).toEqual(["Build2.50 h", "Support1.25 h", "Idle0.00 h"]);
  });

  it("with Bonus shows the bonus in the customer's currency", () => {
    const card = renderCard(ACME, true);

    expect(within(card).getByText("1,250 SEK")).toBeInTheDocument(); // 1,250.5: half to even
    expect(rows(card)).toEqual(["Build1,000 SEK", "Support250 SEK", "Idle0 SEK"]);
  });

  it("totals in its own currency", () => {
    const card = renderCard({ ...ACME, name: "Globex", currency: "EUR" }, true);

    expect(within(card).getByText("1,250 EUR")).toBeInTheDocument();
    expect(card).not.toHaveTextContent("SEK");
  });

  it("dims a value of zero", () => {
    const card = renderCard(ACME);

    const zero = within(card).getByText("0.00 h");
    expect(zero.className).not.toBe(within(card).getByText("2.50 h").className);
    expect(within(card).getByText("1.25 h").className).toBe(
      within(card).getByText("2.50 h").className,
    );
  });

  it("has a box per project, ticked while its timer runs", () => {
    const card = renderCard(ACME);

    const boxes = within(card).getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Start timer: Build",
      "Timer running: Support",
      "Start timer: Idle",
    ]);
    expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([false, true, false]);
    for (const box of boxes) expect(box).toBeEnabled();
  });

  it("fills the dot before its name with the customer's colour", () => {
    const card = renderCard({ ...ACME, color: "#e11d48" });

    const dot = card.querySelector("[data-dot]");
    expect(dot).not.toBeNull();
    expect(dot).toHaveStyle({ backgroundColor: "#e11d48" });
    expect(within(card).getByRole("heading", { level: 2 }).previousElementSibling).toBe(dot);
  });

  it.each([undefined, null])(
    "has no dot, and nothing before its name, without a colour (%s)",
    (color) => {
      const card = renderCard({ ...ACME, color });

      expect(card.querySelector("[data-dot]")).toBeNull();
      // Nothing before the name in the header's row, so no gap either.
      expect(within(card).getByRole("heading", { level: 2 }).previousElementSibling).toBeNull();
    },
  );

  it("shows a customer without projects with no rows: No projects yet, and Add project", () => {
    const card = renderCard({ id: 2, name: "Umbrella", currency: "USD", projects: [] }, true);

    expect(within(card).getByText("0 USD")).toBeInTheDocument();
    expect(rows(card)).toEqual([]);
    expect(within(card).queryByRole("list")).not.toBeInTheDocument();
    expect(within(card).getByText("No projects yet")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Add project" })).toBeEnabled();
  });

  it("has Add project at its bottom, which opens the project form for the customer", async () => {
    const user = userEvent.setup();
    const openForm = vi.fn<OpenForm>();
    const card = renderCard(ACME, false, openForm);

    const add = within(card).getByRole("button", { name: "Add project" });
    expect(within(card).queryByText("No projects yet")).not.toBeInTheDocument();
    // Below the rows: the last of the card's buttons.
    expect(within(card).getAllByRole("button").at(-1)).toBe(add);

    await user.click(add);

    expect(openForm).toHaveBeenCalledExactlyOnceWith({ kind: "project", customer: ACME });
  });

  it("has a menu in its header and one on each row", () => {
    const card = renderCard(ACME);

    expect(
      within(card)
        .getAllByRole("button", { name: / menu$/ })
        .map((button) => button.getAttribute("aria-label")),
    ).toEqual(["Acme menu", "Build menu", "Support menu", "Idle menu"]);
    expect(within(card).getByRole("button", { name: "Acme menu" }).closest("li")).toBeNull();
    for (const project of ACME.projects) {
      const row = within(card).getByRole("button", { name: `${project.name} menu` }).closest("li");
      expect(row).toHaveTextContent(project.name);
    }
  });
});
