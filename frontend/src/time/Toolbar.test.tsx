import { FluentProvider, tabClassNames } from "@fluentui/react-components";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import { NOT_WHILE_EDITING } from "./EditOrder";
import type { DayRange } from "./format";
import { BONUS_HINT, Toolbar, type ToolbarProps, type ViewSpan } from "./Toolbar";

const WEEK: DayRange = { start: "2026-02-23", end: "2026-03-01" };

function renderToolbar(props: Partial<ToolbarProps> = {}) {
  const handlers = {
    onSpan: vi.fn(),
    onCustom: vi.fn(),
    onBonus: vi.fn(),
    onOpenBonus: vi.fn(),
    onEditOrder: vi.fn(),
    onSaveOrder: vi.fn(),
    onCancelOrder: vi.fn(),
  };
  render(
    <FluentProvider theme={theme}>
      <Toolbar
        span="Week"
        range={WEEK}
        showBonus={false}
        bonus={10}
        editing={false}
        {...handlers}
        {...props}
      />
    </FluentProvider>,
  );
  return handlers;
}

/** A tab's label (Fluent draws it twice, the second copy hidden, to reserve its bold width). */
function label(tab: HTMLElement): string | null | undefined {
  return tab.querySelector(`.${tabClassNames.content}`)?.textContent;
}

function spans() {
  return screen.getAllByRole("tab").map(label);
}

function selected(): ViewSpan | undefined {
  const tab = screen.getAllByRole("tab").find((t) => t.getAttribute("aria-selected") === "true");
  return (tab && label(tab)) as ViewSpan | undefined;
}

describe("the toolbar", () => {
  it("has the six spans in NiceGUI's order, the one shown selected", () => {
    renderToolbar({ span: "Day", range: { start: "2026-03-01", end: "2026-03-01" } });

    expect(spans()).toEqual(["Day", "Week", "Month", "Year", "All-Time", "Custom"]);
    expect(selected()).toBe("Day");
  });

  it("shows the range of the span", () => {
    renderToolbar();

    const button = screen.getByRole("button", { name: "Date range: 23 Feb – 1 Mar 2026" });
    expect(button).toHaveTextContent("23 Feb – 1 Mar 2026");
  });

  it("asks for another span", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("tab", { name: "Month" }));

    expect(handlers.onSpan).toHaveBeenCalledWith("Month");
    expect(handlers.onCustom).not.toHaveBeenCalled();
  });

  it("makes the range Custom when a date is picked", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("button", { name: /^Date range/ }));
    fireEvent.change(await screen.findByLabelText("From"), { target: { value: "2026-02-20" } });

    expect(handlers.onCustom).toHaveBeenLastCalledWith({ start: "2026-02-20", end: "2026-03-01" });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-02-10" } });
    expect(handlers.onCustom).toHaveBeenLastCalledWith({ start: "2026-02-10", end: "2026-02-10" });
    expect(handlers.onSpan).not.toHaveBeenCalled();
  });

  it("keeps a year being typed until it is a date", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("button", { name: /^Date range/ }));
    fireEvent.change(await screen.findByLabelText("From"), { target: { value: "0002-02-20" } });

    expect(handlers.onCustom).not.toHaveBeenCalled();
  });

  it("on Custom keeps the range shown and opens the dates", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("tab", { name: "Custom" }));

    expect(handlers.onCustom).toHaveBeenCalledWith(WEEK);
    expect(await screen.findByLabelText("From")).toHaveValue("2026-02-23");
    expect(screen.getByLabelText("To")).toHaveValue("2026-03-01");
  });

  it("switches Bonus", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("switch", { name: "Bonus" }));

    expect(handlers.onBonus).toHaveBeenCalledWith(true);
  });
});

describe("the bonus button", () => {
  it("shows the bonus beside the Bonus switch and opens the Bonus drawer", async () => {
    const handlers = renderToolbar();

    const button = screen.getByRole("button", { name: "Bonus 10 %: change it" });
    expect(button).toHaveTextContent(/^10 %$/);
    expect(button).toHaveAttribute("title", BONUS_HINT);
    // Beside the switch: the two wrap together.
    expect(screen.getByRole("switch", { name: "Bonus" }).closest("div")?.parentElement).toBe(
      button.parentElement,
    );
    await userEvent.click(button);

    expect(handlers.onOpenBonus).toHaveBeenCalledOnce();
    expect(handlers.onBonus).not.toHaveBeenCalled();
  });

  it("shows 0 % without a bonus today, and a part of a percent", () => {
    renderToolbar({ bonus: null });
    expect(screen.getByRole("button", { name: "Bonus 0 %: change it" })).toHaveTextContent(
      /^0 %$/,
    );
    cleanup();

    renderToolbar({ bonus: 12.5 });
    expect(screen.getByRole("button", { name: "Bonus 12.5 %: change it" })).toHaveTextContent(
      /^12\.5 %$/,
    );
  });

  it("shows no number while the bonus is not known", () => {
    renderToolbar({ bonus: undefined });

    expect(screen.getByRole("button", { name: "Bonus: change it" })).toHaveTextContent(/^%$/);
  });

  it("opens nothing in Edit order, and says why", async () => {
    const handlers = renderToolbar({ editing: true });

    const button = screen.getByRole("button", { name: "Bonus 10 %: change it" });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("title", NOT_WHILE_EDITING);
    await userEvent.click(button);

    expect(handlers.onOpenBonus).not.toHaveBeenCalled();
  });
});

describe("Edit order in the toolbar", () => {
  it("turns edit mode on", async () => {
    const handlers = renderToolbar();

    await userEvent.click(screen.getByRole("button", { name: "Edit order" }));

    expect(handlers.onEditOrder).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Save order" })).not.toBeInTheDocument();
  });

  it("is disabled while there is nothing to order", () => {
    renderToolbar({ orderDisabled: true });

    expect(screen.getByRole("button", { name: "Edit order" })).toBeDisabled();
  });

  it("offers Save order, the primary button, with Cancel beside it while editing", async () => {
    const handlers = renderToolbar({ editing: true });

    expect(screen.queryByRole("button", { name: "Edit order" })).not.toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save order" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(save.className).not.toBe(cancel.className); // amber, the other plain
    expect(cancel.nextElementSibling).toBe(save);

    await userEvent.click(save);
    await userEvent.click(cancel);

    expect(handlers.onSaveOrder).toHaveBeenCalledOnce();
    expect(handlers.onCancelOrder).toHaveBeenCalledOnce();
  });

  it("disables both while the order is being saved", () => {
    renderToolbar({ editing: true, saving: true });

    expect(screen.getByRole("button", { name: "Save order" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
  });
});
