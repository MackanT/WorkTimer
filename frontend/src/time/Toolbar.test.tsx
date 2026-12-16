import { FluentProvider, tabClassNames } from "@fluentui/react-components";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import type { DayRange } from "./format";
import { Toolbar, type ToolbarProps, type ViewSpan } from "./Toolbar";

const WEEK: DayRange = { start: "2026-02-23", end: "2026-03-01" };

function renderToolbar(props: Partial<ToolbarProps> = {}) {
  const handlers = { onSpan: vi.fn(), onCustom: vi.fn(), onBonus: vi.fn() };
  render(
    <FluentProvider theme={theme}>
      <Toolbar span="Week" range={WEEK} showBonus={false} {...handlers} {...props} />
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
