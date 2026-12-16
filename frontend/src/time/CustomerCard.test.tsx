import { FluentProvider } from "@fluentui/react-components";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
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

function renderCard(customer: TimeCustomer, showBonus = false) {
  render(
    <FluentProvider theme={theme}>
      <CustomerCard customer={customer} showBonus={showBonus} />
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

  it("has an unticked box per project, not yet starting anything", () => {
    const card = renderCard(ACME);

    const boxes = within(card).getAllByRole("checkbox");
    expect(boxes.map((box) => box.getAttribute("aria-label"))).toEqual([
      "Start timer: Build",
      "Start timer: Support",
      "Start timer: Idle",
    ]);
    for (const box of boxes) {
      expect(box).not.toBeChecked();
      expect(box).toBeDisabled();
    }
  });

  it("shows a customer without projects with no rows", () => {
    const card = renderCard({ id: 2, name: "Umbrella", currency: "USD", projects: [] }, true);

    expect(within(card).getByText("0 USD")).toBeInTheDocument();
    expect(rows(card)).toEqual([]);
    expect(within(card).queryByRole("list")).not.toBeInTheDocument();
  });
});
