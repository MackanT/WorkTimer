import { FluentProvider } from "@fluentui/react-components";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { theme } from "../theme";
import { DataSection, OLD_DATA_SETTINGS, OPEN_OLD_SETTINGS } from "./DataSection";

function renderData() {
  render(
    <FluentProvider theme={theme}>
      <DataSection />
    </FluentProvider>,
  );
}

describe("Data in build 5", () => {
  it("says where backups and imports are until 6.10.0", () => {
    renderData();

    const card = screen.getByRole("region", { name: "Backups and imports" });
    expect(within(card).getByRole("heading", { level: 3 })).toHaveTextContent(
      "Backups and imports",
    );
    expect(card).toHaveTextContent(
      "Backups, importing an account and importing time from Excel move here in the next " +
        "release, 6.10.0. Until then they're in the old Settings.",
    );
  });

  it("loads the old Settings on its Data tab", () => {
    renderData();

    const link = screen.getByRole("link", { name: OPEN_OLD_SETTINGS });
    expect(OLD_DATA_SETTINGS).toBe("/settings?tab=data");
    expect(link).toHaveAttribute("href", "/settings?tab=data");
    expect(link).not.toHaveAttribute("target"); // in this tab

    // A plain link: nothing stops the browser's page load.
    let loads = false;
    const listener = (event: MouseEvent) => {
      loads = !event.defaultPrevented;
      event.preventDefault(); // jsdom has no page load
    };
    window.addEventListener("click", listener);
    try {
      fireEvent.click(link);
    } finally {
      window.removeEventListener("click", listener);
    }
    expect(loads).toBe(true);
  });

  it("marks the link with the mockup's external-link icon, after its text", () => {
    renderData();

    const link = screen.getByRole("link", { name: OPEN_OLD_SETTINGS });
    const icon = link.querySelector("[data-icon='external']");
    expect(icon).not.toBeNull();
    expect(icon).toHaveAttribute("aria-hidden", "true");
    expect(link.lastChild?.contains(icon)).toBe(true);
    expect(link).toHaveTextContent(/^Open the old Settings$/);
  });
});
