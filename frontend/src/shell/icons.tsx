/**
 * The app's icons: the mockup's line icons (variant B), drawn on a 24-unit
 * grid with the current text colour. Decorative: the control they sit in
 * carries the name (its label, or aria-label when it shows the icon alone).
 */

const PATHS = {
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
  input: "M4 8V5a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1v-3M2 12h11M10 9l3 3l-3 3",
  board: "M4 4h4v16H4zM10 4h4v10h-4zM16 4h4v7h-4z",
  reports: "M6 3h9l4 4v14H6zM15 3v4h4M9 12h6M9 16h6",
  code: "M9 7l-5 5l5 5M15 7l5 5l-5 5",
  note: "M5 4h14v11l-5 5H5zM14 20v-5h5M8 9h8M8 13h5",
  terminal: "M4 5h16v14H4zM7 10l3 2l-3 2M12 15h5",
  book: "M3 5c3-1 6-1 9 1c3-2 6-2 9-1v14c-3-1-6-1-9 1c-3-2-6-2-9-1zM12 6v14",
  tune: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4",
  collapse: "M4 4h16v16H4zM9 4v16M16 9l-3 3l3 3",
  expand: "M4 4h16v16H4zM9 4v16M13 9l3 3l-3 3",
  menu: "M4 7h16M4 12h16M4 17h16",
  timer: "M12 6a7.5 7.5 0 1 0 0 15a7.5 7.5 0 1 0 0-15M12 10v4M9 3h6",
  stop: "M7 7h10v10H7z",
  more: "M12 5.5v.01M12 12v.01M12 18.5v.01",
  edit: "M4 20h4L19 9l-4-4L4 16zM13 7l4 4",
  plus: "M12 5v14M5 12h14",
  warn: "M12 4l9 16H3zM12 10v4M12 17v.01",
  upgrade: "M12 20V8M7 13l5-5l5 5M5 4h14",
  calendar: "M4 6h16v14H4zM4 10h16M8 3v5M16 3v5",
  move: "M3 6h6l2 2h10v11H3zM9 13.5h7M13 10.5l3 3l-3 3",
  close: "M6 6l12 12M18 6L6 18",
  history: "M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4M12 8v4l3 2",
  notes: "M4 6h12M4 11h12M4 16h7M15 19l5-5l-2-2l-5 5v2z",
  addCircle: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 8v8M8 12h8",
  block: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M5.6 5.6l12.8 12.8",
  chevron: "M9 6l6 6l-6 6",
  check: "M5 12l4 4l10-10",
  people:
    "M9 11a3.5 3.5 0 1 0 0-7a3.5 3.5 0 1 0 0 7M3 20c0-3.5 2.7-6 6-6s6 2.5 6 6M16 4.5a3.5 3.5 0 0 1 0 6.5M18 14c2 .8 3 2.8 3 6",
  folder: "M3 6h6l2 2h10v11H3z",
  coin: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M14.5 9c-.5-1-1.5-1.5-2.5-1.5c-1.5 0-2.5.8-2.5 2c0 2.8 5 1.5 5 4.3c0 1.2-1 2-2.5 2c-1 0-2-.5-2.5-1.5M12 6v1.5M12 16.5V18",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
} as const;

export type IconName = keyof typeof PATHS;

export interface IconProps {
  name: IconName;
  /** Width and height in pixels. */
  size?: number;
  strokeWidth?: number;
  /** Filled with the text colour, as the Stop square. */
  filled?: boolean;
  className?: string;
}

export function Icon({ name, size = 20, strokeWidth = 1.75, filled = false, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
      data-icon={name}
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
