/**
 * The app's icons: the mockup's line icons (variant B), drawn on a 24-unit
 * grid with the current text colour. Decorative: the control they sit in
 * carries the name (its label, or aria-label when it shows the icon alone).
 */

const PATHS = {
  clock: "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18M12 7v5l3 2",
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
  // Spec next-ui-build-3, ticket 16: the mockup's paths for Test connection,
  // Manage trackers, each Enable and the toolbar's bonus button.
  plug: "M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0zM12 16v5",
  link: "M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1",
  restore: "M4 12a8 8 0 1 0 2.5-5.8M4 4v4h4",
  percent: "M19 5L5 19M7 5a2 2 0 1 0 0 4a2 2 0 1 0 0-4M17 15a2 2 0 1 0 0 4a2 2 0 1 0 0-4",
  // Spec next-ui-build-4, ticket 07: the mockup's paths for the Reports
  // toolbar's CSV (a download arrow) and Export (an export arrow), and the
  // Export drawer's Excel (a sheet) and PDF (a page).
  download: "M12 4v11M7 10l5 5l5-5M5 20h14",
  export: "M12 15V4M7 9l5-5l5 5M5 14v6h14v-6",
  sheet: "M5 4h14v16H5zM5 9h14M5 14h14M10 4v16",
  pdf: "M6 3h9l4 4v14H6zM15 3v4h4M9 13h6M9 17h4",
  // Spec next-ui-build-5, ticket 13: the mockup's paths for the Settings
  // list's Trackers (two arrows round) and Data (a database), the links that
  // load the old Settings (an arrow out of a box), and the Log's Pause,
  // Resume and search field.
  sync: "M20 11a8 8 0 0 0-14.5-4.5M4 13a8 8 0 0 0 14.5 4.5M5 3v4h4M19 21v-4h-4",
  data: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3s-3.6 3-8 3s-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  external: "M14 4h6v6M20 4l-9 9M18 14v6H4V6h6",
  pause: "M8 5v14M16 5v14",
  play: "M7 5l12 7l-12 7z",
  search: "M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14M20 20l-4-4",
  // Spec next-ui-build-7, ticket 13: the mockup's path for the Board page's
  // Hierarchy toggle (a tree; the Board button has `board`).
  tree: "M4 4h6v4H4zM14 10h6v4h-6zM14 17h6v4h-6zM7 8v11h7M7 12h7",
  // Spec next-ui-build-8, ticket 09: what build 8's pages draw. The mockup's
  // paths for Insert image, the branches, Fetch members (a cloud with an
  // arrow down), the Settings list's Tags and Work items (a form), and the
  // tags' icons it draws (Main.dc.html 430–440, Settings.dc.html 256–284).
  image: "M4 5h16v14H4zM4 16l5-5l4 4l3-3l4 4M15 9h.01",
  branch:
    "M6 3v12M6 15a3 3 0 1 0 0 6a3 3 0 1 0 0-6M18 3a3 3 0 1 0 0 6a3 3 0 1 0 0-6M18 9c0 5-6 4-11 7",
  cloud: "M7 18a4 4 0 0 1-.5-8a6 6 0 0 1 11.5 1.5a3.5 3.5 0 0 1-.5 6.5zM12 11v5M10 14l2 2l2-2",
  tag: "M4 4h7l9 9l-7 7l-9-9zM8 8h.01",
  form: "M5 4h14v16H5zM8 8h8M8 12h8M8 16h5",
  person: "M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8M4 21a8 8 0 0 1 16 0",
  flag: "M5 21V4M5 4h11l-2 4l2 4H5",
  star: "M12 4l2.5 5l5.5.8l-4 3.9l1 5.5l-5-2.7l-5 2.7l1-5.5l-4-3.9l5.5-.8z",
  bug:
    "M9 9a3 3 0 0 1 6 0M8 9h8v6a4 4 0 0 1-8 0zM4 13h4M16 13h4M5 8l3 2M19 8l-3 2M5 19l3-2M19 19l-3-2",
  // The rest of the tags' icons (spec D16), which the mockup does not draw,
  // in its line style after Material's shapes: task_alt (a tick leaving its
  // circle), assignment (a clipboard), new_releases (a seal with "!"),
  // trending_up (a rising line) and auto_awesome (sparkles).
  task: "M20 12a8 8 0 1 1-3.2-6.4M8 12l3 3l9-9",
  assignment: "M9 5H5v16h14V5h-4M9 3h6v4H9zM9 12h6M9 16h4",
  newReleases:
    "M12 3l2.7 2.5l3.7.1l.1 3.7L21 12l-2.5 2.7l-.1 3.7l-3.7.1L12 21l-2.7-2.5l-3.7-.1l-.1-3.7L3 12l2.5-2.7l.1-3.7l3.7-.1zM12 8v5M12 16v.01",
  trendingUp: "M3 17l6-6l4 4l8-8M15 7h6v6",
  autoAwesome:
    "M10 6l1.8 4.2L16 12l-4.2 1.8L10 18l-1.8-4.2L4 12l4.2-1.8zM18 3v4M16 5h4M18 15v4M16 17h4",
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
