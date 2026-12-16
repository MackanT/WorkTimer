/**
 * WorkTimer's look in the new front end (spec next-ui-build-1 B10): Fluent UI
 * v9's dark theme with an amber brand, its neutrals overridden to the slate the
 * NiceGUI pages use. Dark only. Fluent's own font stack.
 *
 * Where the tokens land (as the mockup, variant B, draws it): the page is
 * slate-900 (colorNeutralBackground2), the rail slate-950 (Background3), cards,
 * dialogs, menus and inputs slate-800 (Background1); control borders slate-600
 * with a slate-400 underline, card borders slate-700; primary buttons amber
 * with slate-900 text; links, ticked boxes, selected tabs and focus outlines
 * amber.
 */
import { createDarkTheme, type BrandVariants, type Theme } from "@fluentui/react-components";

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

/** WorkTimer's amber, Tailwind's amber-400 (the NiceGUI theme's primary). */
export const AMBER = "#fbbf24";

/**
 * The brand ramp, darkest (10) to lightest (160), built around amber-400 at
 * 100: the step Fluent's dark theme uses for brand text, links, ticked boxes,
 * switches and selected tabs. 50–110 and 140/160 are Tailwind's amber.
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

/** Hover on a transparent control: slate-400, see-through, so it shows on every slate. */
const SUBTLE_HOVER = "rgba(148, 163, 184, 0.14)";
const SUBTLE_PRESSED = "rgba(148, 163, 184, 0.22)";

export const theme: Theme = {
  ...createDarkTheme(amber),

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

  // On amber (primary buttons, ticked boxes, switches): dark text, as today.
  colorNeutralForegroundOnBrand: slate[900],
  colorNeutralForegroundInverted: slate[900],
  colorNeutralForegroundInvertedHover: slate[900],
  colorNeutralForegroundInvertedPressed: slate[900],
  colorNeutralForegroundInvertedSelected: slate[900],
  colorNeutralForegroundInverted2: slate[900],
  colorNeutralBackgroundInverted: slate[100],

  // Primary buttons: amber, darker on hover and press.
  colorBrandBackground: amber[100],
  colorBrandBackgroundHover: amber[90],
  colorBrandBackgroundPressed: amber[80],
  colorBrandBackgroundSelected: amber[90],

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

  // Keyboard focus: an amber ring.
  colorStrokeFocus1: slate[950],
  colorStrokeFocus2: AMBER,
};
