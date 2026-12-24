import type { Theme } from "@fluentui/react-components";
import { describe, expect, it } from "vitest";
import {
  accentOf,
  ACCENTS,
  AMBER,
  amber,
  DEFAULT_ACCENT,
  isAccent,
  slate,
  theme,
  themeFor,
  type Accent,
} from "./theme";

/** D6's seven accents, by key, with their colours (the mockup's). */
const COLOURS: Record<Accent, string> = {
  amber: "#fbbf24",
  orange: "#fb923c",
  rose: "#fb7185",
  violet: "#a78bfa",
  sky: "#38bdf8",
  teal: "#2dd4bf",
  lime: "#a3e635",
};

const STEPS = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160] as const;

/** WCAG 2's relative luminance of #rrggbb. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2's contrast ratio of two #rrggbb colours, 1 to 21. */
function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

/**
 * The contrast every pair below must reach (spec next-ui-build-6 D6). No pair
 * is held to a lower bar: the focus ring and a ticked box's tick or a
 * switch's thumb meet 4.5 : 1 as text does, though WCAG's 1.4.11 asks 3 : 1
 * of a non-text indicator.
 */
const MINIMUM = 4.5;

/**
 * The brand backgrounds under text, each with the colour Fluent puts on it,
 * in the rest, hover, pressed and selected states.
 */
const ON_BRAND: readonly (readonly [text: keyof Theme, background: keyof Theme])[] = [
  // Primary buttons (also the Log's Follow pill and Fluent's filled tabs).
  ["colorNeutralForegroundOnBrand", "colorBrandBackground"],
  ["colorNeutralForegroundOnBrand", "colorBrandBackgroundHover"],
  ["colorNeutralForegroundOnBrand", "colorBrandBackgroundPressed"],
  ["colorNeutralForegroundOnBrand", "colorBrandBackgroundSelected"],
  // Ticked boxes and switches: the tick or the thumb on the accent.
  ["colorNeutralForegroundInverted", "colorCompoundBrandBackground"],
  ["colorNeutralForegroundInverted", "colorCompoundBrandBackgroundHover"],
  ["colorNeutralForegroundInverted", "colorCompoundBrandBackgroundPressed"],
];

/**
 * The brand colours used as text (links, labels, brand icons) or as the focus
 * ring on the slate, in every state Fluent's dark theme gives them.
 */
const ON_SLATE: readonly (keyof Theme)[] = [
  "colorBrandForegroundLink",
  "colorBrandForegroundLinkHover",
  "colorBrandForegroundLinkPressed",
  "colorBrandForegroundLinkSelected",
  "colorBrandForeground1",
  "colorBrandForeground2",
  "colorBrandForeground2Hover",
  "colorBrandForeground2Pressed",
  "colorCompoundBrandForeground1",
  "colorCompoundBrandForeground1Hover",
  "colorCompoundBrandForeground1Pressed",
  "colorNeutralForeground2BrandHover",
  "colorNeutralForeground2BrandPressed",
  "colorNeutralForeground2BrandSelected",
  "colorNeutralForeground3BrandHover",
  "colorNeutralForeground3BrandPressed",
  "colorNeutralForeground3BrandSelected",
  "colorStrokeFocus2",
];

/** The slate grounds: cards, dialogs and menus (1), the page (2), the rail (3). */
const GROUNDS: readonly (keyof Theme)[] = [
  "colorNeutralBackground1",
  "colorNeutralBackground2",
  "colorNeutralBackground3",
];

/** Every pair of `accentTheme` above that falls short of MINIMUM, as "a on b: ratio". */
function shortfalls(accentTheme: Theme): string[] {
  const pairs: (readonly [keyof Theme, keyof Theme])[] = [
    ...ON_BRAND,
    ...ON_SLATE.flatMap((colour) => GROUNDS.map((ground) => [colour, ground] as const)),
  ];
  const short: string[] = [];
  for (const [a, b] of pairs) {
    const [colourA, colourB] = [String(accentTheme[a]), String(accentTheme[b])];
    const ratio = contrast(colourA, colourB);
    if (!(ratio >= MINIMUM)) short.push(`${a} ${colourA} on ${b} ${colourB}: ${ratio.toFixed(2)}`);
  }
  return short;
}

describe("the contrast helper", () => {
  it("gives WCAG's ratios", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBe(1);
    expect(contrast("#777777", "#ffffff")).toBeCloseTo(4.48, 2);
  });
});

describe("the accents (spec next-ui-build-5 D6)", () => {
  it("are the mockup's seven, in its order, amber first and the default", () => {
    expect(ACCENTS.map((accent) => [accent.key, accent.name])).toEqual([
      ["amber", "Amber"],
      ["orange", "Orange"],
      ["rose", "Rose"],
      ["violet", "Violet"],
      ["sky", "Sky"],
      ["teal", "Teal"],
      ["lime", "Lime"],
    ]);
    expect(DEFAULT_ACCENT).toBe("amber");
  });

  it.each(ACCENTS.map((accent) => [accent.key, accent] as const))(
    "%s has 16 steps, darkest to lightest, its colour at 100",
    (key, accent) => {
      expect(Object.keys(accent.ramp).map(Number)).toEqual([...STEPS]);
      expect(accent.ramp[100]).toBe(COLOURS[key]);
      for (const step of STEPS) expect(accent.ramp[step]).toMatch(/^#[0-9a-f]{6}$/);
      const lightness = STEPS.map((step) => luminance(accent.ramp[step]));
      expect(lightness).toEqual([...lightness].sort((a, b) => a - b));
    },
  );

  it.each(ACCENTS.map((accent) => [accent.key] as const))(
    "%s: dark text on its button and its links on the slate grounds, each 4.5 : 1 or more",
    (key) => {
      const accentTheme = themeFor(key);
      const button = accentTheme.colorBrandBackground;
      expect(button).toBe(COLOURS[key]);
      expect(accentTheme.colorNeutralForegroundOnBrand).toBe("#0f172a");
      expect(contrast("#0f172a", button)).toBeGreaterThanOrEqual(4.5);

      const link = accentTheme.colorBrandForegroundLink;
      expect(link).toBe(COLOURS[key]);
      // The page, the cards and the rail.
      for (const ground of [slate[900], slate[800], slate[950]]) {
        expect(contrast(link, ground)).toBeGreaterThanOrEqual(4.5);
      }
    },
  );

  it.each(ACCENTS.map((accent) => [accent.key] as const))(
    "%s: in every state, text on the accent and its text and focus ring on the slate, 4.5 : 1",
    (key) => {
      const accentTheme = themeFor(key);
      expect(GROUNDS.map((ground) => accentTheme[ground])).toEqual([
        slate[800],
        slate[900],
        slate[950],
      ]);
      for (const token of [...ON_BRAND.flat(), ...ON_SLATE, ...GROUNDS])
        expect(accentTheme[token], token).toMatch(/^#[0-9a-f]{6}$/);
      expect(shortfalls(accentTheme)).toEqual([]);
    },
  );

  it("would catch Tailwind's violet 500 as the hover, 4.22 : 1", () => {
    const tailwind = { ...themeFor("violet"), colorBrandBackgroundHover: "#8b5cf6" };
    expect(shortfalls(tailwind)).toEqual([
      "colorNeutralForegroundOnBrand #0f172a on colorBrandBackgroundHover #8b5cf6: 4.22",
    ]);
  });

  it("tells the seven keys from anything else", () => {
    for (const accent of ACCENTS) expect(isAccent(accent.key)).toBe(true);
    for (const other of ["", "Amber", "red", null, undefined, 3])
      expect(isAccent(other)).toBe(false);
    expect(accentOf("violet").name).toBe("Violet");
    expect(accentOf("red").key).toBe("amber");
    expect(accentOf(undefined).key).toBe("amber");
  });
});

describe("themeFor", () => {
  it.each(ACCENTS.map((accent) => [accent.key] as const))(
    "%s colours buttons, ticked boxes, links, selected tabs and focus rings",
    (key) => {
      const { ramp } = accentOf(key);
      const accentTheme = themeFor(key);
      expect(accentTheme.colorBrandBackground).toBe(ramp[100]);
      expect(accentTheme.colorBrandBackgroundHover).toBe(ramp[90]);
      expect(accentTheme.colorBrandBackgroundPressed).toBe(ramp[80]);
      expect(accentTheme.colorBrandBackgroundSelected).toBe(ramp[90]);
      expect(accentTheme.colorCompoundBrandBackground).toBe(ramp[100]); // ticked boxes, switches
      expect(accentTheme.colorCompoundBrandStroke).toBe(ramp[100]); // selected tabs
      expect(accentTheme.colorBrandForeground1).toBe(ramp[100]); // heading icons, markers
      expect(accentTheme.colorBrandForegroundLink).toBe(ramp[100]);
      expect(accentTheme.colorStrokeFocus2).toBe(ramp[100]);
    },
  );

  it.each(ACCENTS.map((accent) => [accent.key] as const))(
    "%s keeps today's slate: surfaces, page, rail, strokes and text",
    (key) => {
      const accentTheme = themeFor(key);
      expect(accentTheme.colorNeutralBackground1).toBe("#1e293b");
      expect(accentTheme.colorNeutralBackground2).toBe("#0f172a");
      expect(accentTheme.colorNeutralBackground3).toBe("#020617");
      expect(accentTheme.colorNeutralStroke2).toBe("#334155");
      expect(accentTheme.colorNeutralForeground1).toBe("#f1f5f9");
      expect(accentTheme.colorNeutralForeground3).toBe("#94a3b8");
      expect(accentTheme.colorStrokeFocus1).toBe("#020617");
    },
  );

  it("gives the same theme for the same accent, and amber for a key it does not know", () => {
    expect(themeFor("teal")).toBe(themeFor("teal"));
    expect(themeFor("teal")).not.toBe(themeFor("lime"));
    expect(themeFor("red" as Accent)).toBe(themeFor("amber"));
  });

  it("keeps Fluent's font", () => {
    expect(themeFor("sky").fontFamilyBase).toContain("Segoe UI");
  });
});

describe("the default theme and the status amber", () => {
  it("is amber's", () => {
    expect(theme).toBe(themeFor("amber"));
    expect(theme.colorBrandBackground).toBe(AMBER);
    expect(theme.colorNeutralForegroundOnBrand).toBe(slate[900]);
  });

  it("keeps AMBER and its ramp amber, whatever the accent", () => {
    themeFor("violet");
    expect(AMBER).toBe("#fbbf24");
    expect(amber[100]).toBe(AMBER);
    expect(amber[70]).toBe("#b45309");
  });
});
