import { describe, expect, it } from "vitest";
import { AMBER, amber, slate, theme } from "./theme";

describe("the theme (spec B10)", () => {
  it("is amber: primary buttons with dark text, brand text and focus", () => {
    expect(amber[100]).toBe(AMBER);
    expect(theme.colorBrandBackground).toBe(AMBER);
    expect(theme.colorNeutralForegroundOnBrand).toBe(slate[900]);
    expect(theme.colorBrandForeground1).toBe(AMBER);
    expect(theme.colorCompoundBrandBackground).toBe(AMBER);
    expect(theme.colorStrokeFocus2).toBe(AMBER);
  });

  it("is today's slate: surfaces, page, rail, strokes and text", () => {
    expect(theme.colorNeutralBackground1).toBe("#1e293b");
    expect(theme.colorNeutralBackground2).toBe("#0f172a");
    expect(theme.colorNeutralBackground3).toBe("#020617");
    expect(theme.colorNeutralStroke2).toBe("#334155");
    expect(theme.colorNeutralForeground1).toBe("#f1f5f9");
    expect(theme.colorNeutralForeground3).toBe("#94a3b8");
  });

  it("keeps Fluent's font", () => {
    expect(theme.fontFamilyBase).toContain("Segoe UI");
  });
});
