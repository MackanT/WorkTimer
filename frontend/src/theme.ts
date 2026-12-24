/**
 * WorkTimer's look in the new front end (spec next-ui-build-1 B10; spec
 * next-ui-build-5 D6): Fluent UI v9's dark theme with the user's accent as its
 * brand, its neutrals overridden to the slate the NiceGUI pages use. Dark
 * only. Fluent's own font stack.
 *
 * Where the tokens land (as the mockup, variant B, draws it): the page is
 * slate-900 (colorNeutralBackground2), the rail slate-950 (Background3), cards,
 * dialogs, menus and inputs slate-800 (Background1); control borders slate-600
 * with a slate-400 underline, card borders slate-700; primary buttons in the
 * accent with slate-900 text; links, ticked boxes, selected tabs and focus
 * outlines in the accent.
 *
 * The accent is one of seven (D6), amber by default: `themeFor(accent)` is the
 * theme, which App.tsx's FluentProvider takes from /api/me. Components colour
 * what the accent colours (buttons, selected states, focus rings, links, the
 * rail's selected marker, the pages' heading icons) through Fluent's brand
 * tokens, never a colour of their own. `AMBER` and `amber` stay amber whatever
 * the accent: they are the status colours (the token warning, a token's
 * expiry, the rate forms' repricing notes) and the charts' fallback.
 */
import { createDarkTheme, type BrandVariants, type Theme } from "@fluentui/react-components";
import type { components } from "./api/schema";

/** Tailwind's slate, as the NiceGUI pages use it. */
export const slate = {
  950: "#020617",
  900: "#0f172a",
  800: "#1e293b",
  700: "#334155",
  600: "#475569",
  500: "#64748b",
  400: "#94a3b8",
  300: "#cbd5e1",
  100: "#f1f5f9",
} as const;

/**
 * WorkTimer's amber, Tailwind's amber-400 (the NiceGUI theme's primary): the
 * default accent, and the status colour that stays amber under any accent.
 */
export const AMBER = "#fbbf24";

/**
 * The brand ramps, darkest (10) to lightest (160), each built around its
 * accent at 100: the step Fluent's dark theme uses for brand text, links,
 * ticked boxes, switches and selected tabs. 30 and 50–160 are Tailwind's
 * palette of that name (950 at 30, 900 at 50, … 400 at 100, … 50 at 160), 40,
 * 130 and 150 halfway between their neighbours, 10 and 20 its 950 darkened.
 *
 * 90 and 80 are the hover and pressed states (spec next-ui-build-6 D6): 90
 * the primary button's hover and Fluent's pressed links, ticked boxes and
 * brand icons, 80 the primary button's press. Each keeps 4.5 : 1 where text
 * sits: slate-900 text on 90 and 80, and 90 on the slate. Where Tailwind's 500
 * or 600 falls short (rose, violet, sky), the step is lifted the least way
 * that reaches it: mixed with the ramp's 100 in hundredths, Tailwind's own
 * colour named beside it.
 */
export const amber: BrandVariants = {
  10: "#1a1005",
  20: "#2b1a06",
  30: "#451a03",
  40: "#5f2a07",
  50: "#78350f",
  60: "#92400e",
  70: "#b45309",
  80: "#d97706",
  90: "#f59e0b",
  100: AMBER,
  110: "#fcd34d",
  120: "#fde68a",
  130: "#feecac",
  140: "#fef3c7",
  150: "#fff7dd",
  160: "#fffbeb",
};

const orange: BrandVariants = {
  10: "#190803",
  20: "#2a0c04",
  30: "#431407",
  40: "#60210d",
  50: "#7c2d12",
  60: "#9a3412",
  70: "#c2410c",
  80: "#ea580c",
  90: "#f97316",
  100: "#fb923c",
  110: "#fdba74",
  120: "#fed7aa",
  130: "#ffe2c0",
  140: "#ffedd5",
  150: "#fff2e1",
  160: "#fff7ed",
};

const rose: BrandVariants = {
  10: "#1d020a",
  20: "#2f0310",
  30: "#4c0519",
  40: "#6a0c28",
  50: "#881337",
  60: "#9f1239",
  70: "#be123c",
  80: "#eb3c5f", // Tailwind's #e11d48, 37 % toward 100
  90: "#f7556f", // Tailwind's #f43f5e, 43 % toward 100
  100: "#fb7185",
  110: "#fda4af",
  120: "#fecdd3",
  130: "#ffd9dd",
  140: "#ffe4e6",
  150: "#ffebec",
  160: "#fff1f2",
};

const violet: BrandVariants = {
  10: "#110626",
  20: "#1d0a3f",
  30: "#2e1065",
  40: "#3d177d",
  50: "#4c1d95",
  60: "#5b21b6",
  70: "#6d28d9",
  80: "#9263f4", // Tailwind's #7c3aed, 50 % toward 100
  90: "#9c79f8", // Tailwind's #8b5cf6, 61 % toward 100
  100: "#a78bfa",
  110: "#c4b5fd",
  120: "#ddd6fe",
  130: "#e5e0fe",
  140: "#ede9fe",
  150: "#f1eeff",
  160: "#f5f3ff",
};

const sky: BrandVariants = {
  10: "#03121c",
  20: "#051d2d",
  30: "#082f49",
  40: "#0a3d5c",
  50: "#0c4a6e",
  60: "#075985",
  70: "#0369a1",
  80: "#0587c9", // Tailwind's #0284c7, 5 % toward 100
  90: "#0ea5e9",
  100: "#38bdf8",
  110: "#7dd3fc",
  120: "#bae6fd",
  130: "#cdecfe",
  140: "#e0f2fe",
  150: "#e8f6ff",
  160: "#f0f9ff",
};

const teal: BrandVariants = {
  10: "#021211",
  20: "#021d1d",
  30: "#042f2e",
  40: "#0c3f3c",
  50: "#134e4a",
  60: "#115e59",
  70: "#0f766e",
  80: "#0d9488",
  90: "#14b8a6",
  100: "#2dd4bf",
  110: "#5eead4",
  120: "#99f6e4",
  130: "#b3f9eb",
  140: "#ccfbf1",
  150: "#defcf6",
  160: "#f0fdfa",
};

const lime: BrandVariants = {
  10: "#0a1102",
  20: "#101d03",
  30: "#1a2e05",
  40: "#28410d",
  50: "#365314",
  60: "#3f6212",
  70: "#4d7c0f",
  80: "#65a30d",
  90: "#84cc16",
  100: "#a3e635",
  110: "#bef264",
  120: "#d9f99d",
  130: "#e3fbb4",
  140: "#ecfccb",
  150: "#f2fdd9",
  160: "#f7fee7",
};

/** An accent's key, as /api/me and /api/settings/accent give it. */
export type Accent = components["schemas"]["Me"]["accent"];

/** An accent: its key, its name (the swatch's) and its ramp, whose 100 is its colour. */
export interface AccentInfo {
  key: Accent;
  name: string;
  ramp: BrandVariants;
}

/** The seven accents, in the swatches' order (the mockup's). */
export const ACCENTS: readonly AccentInfo[] = [
  { key: "amber", name: "Amber", ramp: amber },
  { key: "orange", name: "Orange", ramp: orange },
  { key: "rose", name: "Rose", ramp: rose },
  { key: "violet", name: "Violet", ramp: violet },
  { key: "sky", name: "Sky", ramp: sky },
  { key: "teal", name: "Teal", ramp: teal },
  { key: "lime", name: "Lime", ramp: lime },
];

/** The accent a user has until they pick another. */
export const DEFAULT_ACCENT: Accent = "amber";

/** Whether `value` is one of the seven accents' keys. */
export function isAccent(value: unknown): value is Accent {
  return ACCENTS.some((accent) => accent.key === value);
}

/** The accent of `key`; amber for anything that is not one. */
export function accentOf(key: unknown): AccentInfo {
  return ACCENTS.find((accent) => accent.key === key) ?? ACCENTS[0];
}

/** Hover on a transparent control: slate-400, see-through, so it shows on every slate. */
const SUBTLE_HOVER = "rgba(148, 163, 184, 0.14)";
const SUBTLE_PRESSED = "rgba(148, 163, 184, 0.22)";

function buildTheme(brand: BrandVariants): Theme {
  return {
    ...createDarkTheme(brand),

    // Text: slate-100, secondary slate-400.
    colorNeutralForeground1: slate[100],
    colorNeutralForeground1Hover: slate[100],
    colorNeutralForeground1Pressed: slate[100],
    colorNeutralForeground1Selected: slate[100],
    colorNeutralForeground2: slate[300],
    colorNeutralForeground2Hover: slate[100],
    colorNeutralForeground2Pressed: slate[100],
    colorNeutralForeground2Selected: slate[100],
    colorNeutralForeground2Link: slate[300],
    colorNeutralForeground2LinkHover: slate[100],
    colorNeutralForeground2LinkPressed: slate[100],
    colorNeutralForeground2LinkSelected: slate[100],
    colorNeutralForeground3: slate[400],
    colorNeutralForeground3Hover: slate[300],
    colorNeutralForeground3Pressed: slate[300],
    colorNeutralForeground3Selected: slate[300],
    colorNeutralForeground4: slate[400],
    colorNeutralForeground5: slate[400],
    colorNeutralForeground5Hover: slate[100],
    colorNeutralForeground5Pressed: slate[100],
    colorNeutralForeground5Selected: slate[100],
    colorNeutralForegroundDisabled: slate[600],

    // On the accent (primary buttons, ticked boxes, switches): dark text.
    colorNeutralForegroundOnBrand: slate[900],
    colorNeutralForegroundInverted: slate[900],
    colorNeutralForegroundInvertedHover: slate[900],
    colorNeutralForegroundInvertedPressed: slate[900],
    colorNeutralForegroundInvertedSelected: slate[900],
    colorNeutralForegroundInverted2: slate[900],
    colorNeutralBackgroundInverted: slate[100],

    // Primary buttons: the accent, darker on hover and press, the slate-900
    // text on each at 4.5 : 1 or more (the ramps' 90 and 80).
    colorBrandBackground: brand[100],
    colorBrandBackgroundHover: brand[90],
    colorBrandBackgroundPressed: brand[80],
    colorBrandBackgroundSelected: brand[90],

    // Surfaces, lightest to darkest: cards, dialogs, menus and inputs (1), the
    // page (2), the rail (3), the darkest wells (4, 5).
    colorNeutralBackground1: slate[800],
    colorNeutralBackground1Hover: slate[700],
    colorNeutralBackground1Pressed: slate[900],
    colorNeutralBackground1Selected: slate[700],
    colorNeutralBackground2: slate[900],
    colorNeutralBackground2Hover: slate[800],
    colorNeutralBackground2Pressed: slate[950],
    colorNeutralBackground2Selected: slate[800],
    colorNeutralBackground3: slate[950],
    colorNeutralBackground3Hover: slate[900],
    colorNeutralBackground3Pressed: slate[950],
    colorNeutralBackground3Selected: slate[900],
    colorNeutralBackground4: slate[950],
    colorNeutralBackground4Hover: slate[900],
    colorNeutralBackground4Pressed: slate[950],
    colorNeutralBackground4Selected: slate[900],
    colorNeutralBackground5: slate[950],
    colorNeutralBackground5Hover: slate[900],
    colorNeutralBackground5Pressed: slate[950],
    colorNeutralBackground5Selected: slate[900],
    colorNeutralBackground6: slate[700],
    colorNeutralBackground8: slate[800],
    colorNeutralBackgroundStatic: slate[700],
    colorNeutralBackgroundDisabled: slate[900],
    colorNeutralBackgroundDisabled2: slate[800],
    colorNeutralCardBackground: slate[800],
    colorNeutralCardBackgroundHover: slate[700],
    colorNeutralCardBackgroundPressed: slate[900],
    colorNeutralCardBackgroundSelected: slate[700],
    colorNeutralCardBackgroundDisabled: slate[900],
    colorNeutralStencil1: slate[700],
    colorNeutralStencil2: slate[800],
    colorSubtleBackgroundHover: SUBTLE_HOVER,
    colorSubtleBackgroundPressed: SUBTLE_PRESSED,
    colorSubtleBackgroundSelected: SUBTLE_HOVER,
    colorBackgroundOverlay: "rgba(2, 6, 23, 0.72)",

    // Strokes: control borders, their underline, card borders and dividers.
    colorNeutralStroke1: slate[600],
    colorNeutralStroke1Hover: slate[500],
    colorNeutralStroke1Pressed: slate[600],
    colorNeutralStroke1Selected: slate[500],
    colorNeutralStroke2: slate[700],
    colorNeutralStroke3: slate[800],
    colorNeutralStroke4: slate[800],
    colorNeutralStroke4Hover: slate[900],
    colorNeutralStroke4Pressed: slate[900],
    colorNeutralStroke4Selected: slate[800],
    colorNeutralStrokeSubtle: slate[900],
    colorNeutralStrokeAccessible: slate[400],
    colorNeutralStrokeAccessibleHover: slate[300],
    colorNeutralStrokeAccessiblePressed: slate[400],
    colorNeutralStrokeOnBrand: slate[800],
    colorNeutralStrokeDisabled: slate[700],
    colorNeutralStrokeDisabled2: slate[800],

    // Keyboard focus: a ring in the accent.
    colorStrokeFocus1: slate[950],
    colorStrokeFocus2: brand[100],
  };
}

const themes = new Map<Accent, Theme>();

/**
 * The app's theme in `accent` (amber for a key that is not one of the seven):
 * the same object for the same accent, so FluentProvider rewrites its
 * variables only when the accent changes.
 */
export function themeFor(accent: Accent): Theme {
  const { key, ramp } = accentOf(accent);
  let theme = themes.get(key);
  if (!theme) {
    theme = buildTheme(ramp);
    themes.set(key, theme);
  }
  return theme;
}

/** The default accent's theme: what the tests render the components in. */
export const theme: Theme = themeFor(DEFAULT_ACCENT);
