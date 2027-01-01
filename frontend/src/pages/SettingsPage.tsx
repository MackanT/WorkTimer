/**
 * Settings at /next/settings (spec next-ui-build-5 D10; decisions 53 and 54;
 * the mockup): the section list and the open section. The rail's one Settings
 * entry opens it, and Log and Documentation live in it as two of its sections
 * (Log, and Help's docs).
 *
 * - The routes (App.tsx): /next/settings, /next/settings/<section> for the
 *   sections below, and /next/settings/help/<doc> (Help, which reads the doc
 *   from the address itself). Another section's name shows the app's
 *   "This page does not exist.".
 * - Desktop: the list, 210 px, with each section's name alone in rows of
 *   40 px and the open one marked, and the open section beside it.
 *   /next/settings shows General.
 * - Phone width (usePhoneLayout): /next/settings is the list alone, in rows of
 *   64 px with each section's name and description, and a section has
 *   "‹ Settings" back to it instead.
 * - The page shows the open section's title and description; the section's
 *   own file the rest. Each section is a chunk of its own (lazy() below),
 *   loaded when it is first shown: a section's ticket edits only its file,
 *   and what one section needs (react-markdown, for Help) loads with it alone.
 */
import {
  createFocusOutlineStyle,
  makeStyles,
  mergeClasses,
  Spinner,
  Text,
  tokens,
} from "@fluentui/react-components";
import { lazy, Suspense, useId, type ComponentType, type LazyExoticComponent } from "react";
import { Link, useParams } from "react-router";
import { Icon, type IconName } from "../shell/icons";
import { NOT_FOUND_TEXT, usePhoneLayout } from "../shell/nav";

/** The page's title, and the back link's label on a phone. */
const TITLE = "Settings";

interface Section {
  /** Its place: /next/settings/<key>. */
  key: string;
  name: string;
  description: string;
  icon: IconName;
  /** What it shows below its title and description: its own chunk. */
  Body: LazyExoticComponent<ComponentType>;
}

/** The sections, in the list's order (the mockup's). */
const SECTIONS: readonly Section[] = [
  {
    key: "general",
    name: "General",
    description: "Time zone, targets and the accent colour",
    icon: "tune",
    Body: lazy(() =>
      import("../settings/GeneralSection").then((m) => ({ default: m.GeneralSection })),
    ),
  },
  {
    key: "trackers",
    name: "Trackers",
    description: "Tracker connections and sync",
    icon: "sync",
    Body: lazy(() =>
      import("../settings/TrackersSection").then((m) => ({ default: m.TrackersSection })),
    ),
  },
  {
    key: "work-items",
    name: "Work items",
    description: "Form defaults, templates, contacts",
    icon: "form",
    Body: lazy(() =>
      import("../settings/WorkItemsSection").then((m) => ({ default: m.WorkItemsSection })),
    ),
  },
  {
    key: "tags",
    name: "Tags",
    description: "Tags offered on a new work item",
    icon: "tag",
    Body: lazy(() => import("../settings/TagsSection").then((m) => ({ default: m.TagsSection }))),
  },
  {
    key: "data",
    name: "Data",
    description: "Backups and imports",
    icon: "data",
    Body: lazy(() => import("../settings/DataSection").then((m) => ({ default: m.DataSection }))),
  },
  {
    key: "log",
    name: "Log",
    description: "What WorkTimer did for you, live",
    icon: "terminal",
    Body: lazy(() => import("../settings/LogSection").then((m) => ({ default: m.LogSection }))),
  },
  {
    key: "help",
    name: "Help",
    description: "Guides, shortcuts, changelog and version",
    icon: "book",
    Body: lazy(() => import("../settings/HelpSection").then((m) => ({ default: m.HelpSection }))),
  },
];

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    maxWidth: "1180px",
  },
  title: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
  },
  titleIcon: { color: tokens.colorBrandForeground1 },
  // The list beside the section; the section wraps below it when the window
  // has no room for both.
  columns: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-start",
    gap: "16px 28px",
  },

  list: { flex: "0 0 210px", minWidth: 0 },
  listPhone: { flex: "1 1 100%" },
  entries: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  entriesPhone: { gap: 0 },
  // A desktop's rows: the name alone, 40 px high.
  entry: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "12px",
    boxSizing: "border-box",
    minHeight: "40px",
    padding: "6px 12px",
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    textDecorationLine: "none",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  // A phone's rows: the name and the description, 64 px, a divider between
  // them, a chevron at the end.
  entryPhone: {
    minHeight: "64px",
    borderRadius: 0,
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke3}`,
  },
  // The open section (desktop): a lighter slate and the accent's bar at its
  // left edge, as the rail marks its page.
  selected: {
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
    "::before": {
      content: '""',
      position: "absolute",
      left: 0,
      top: "10px",
      bottom: "10px",
      width: "3px",
      borderRadius: "2px",
      backgroundColor: tokens.colorBrandBackground,
    },
  },
  entryIcon: { flexShrink: 0 },
  entryText: {
    flexGrow: 1,
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
  },
  name: { fontWeight: tokens.fontWeightRegular },
  nameStrong: { fontWeight: tokens.fontWeightSemibold },
  description: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  chevron: { flexShrink: 0, color: tokens.colorNeutralForeground3 },

  section: {
    flex: "999 1 520px",
    minWidth: 0,
    maxWidth: "880px",
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  sectionPhone: { flex: "1 1 100%" },
  header: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  sectionHeading: {
    margin: 0,
    fontSize: tokens.fontSizeBase500,
    lineHeight: tokens.lineHeightBase500,
    fontWeight: tokens.fontWeightSemibold,
  },
  sectionDescription: { color: tokens.colorNeutralForeground3 },
  back: {
    alignSelf: "flex-start",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    boxSizing: "border-box",
    height: "36px",
    margin: "0 0 6px -8px",
    padding: "0 10px 0 4px",
    borderRadius: tokens.borderRadiusMedium,
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    textDecorationLine: "none",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  backIcon: { transform: "rotate(180deg)" },
});

/**
 * The section the address asks for (/next/settings/help/<doc> is Help's);
 * without one, General beside the list, or on a phone none: the list alone.
 * Undefined when there is no section of that name.
 */
function openSection(asked: string | undefined, phone: boolean): Section | null | undefined {
  if (asked === undefined) return phone ? null : SECTIONS[0];
  return SECTIONS.find((section) => section.key === asked);
}

export function SettingsPage() {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const { section, doc } = useParams();
  const open = openSection(doc !== undefined ? "help" : section, phone);
  if (open === undefined) return <Text>{NOT_FOUND_TEXT}</Text>;

  return (
    <div className={styles.page}>
      {/* On a phone the title and the list stand alone; a section has its back link instead. */}
      {(!phone || open === null) && (
        <div className={styles.title}>
          <Icon name="tune" size={24} className={styles.titleIcon} />
          <h1 className={styles.heading}>{TITLE}</h1>
        </div>
      )}
      <div className={styles.columns}>
        {(!phone || open === null) && <SectionList open={open} phone={phone} />}
        {open !== null && <OpenSection section={open} phone={phone} />}
      </div>
    </div>
  );
}

/** The sections, each a link to its place; `open` marked. */
function SectionList({ open, phone }: { open: Section | null; phone: boolean }) {
  const styles = useStyles();
  return (
    <nav
      aria-label="Settings sections"
      className={mergeClasses(styles.list, phone && styles.listPhone)}
    >
      <ul className={mergeClasses(styles.entries, phone && styles.entriesPhone)}>
        {SECTIONS.map((section) => (
          <li key={section.key}>
            <SectionEntry section={section} selected={section === open} phone={phone} />
          </li>
        ))}
      </ul>
    </nav>
  );
}

function SectionEntry({
  section,
  selected,
  phone,
}: {
  section: Section;
  selected: boolean;
  phone: boolean;
}) {
  const styles = useStyles();
  const id = useId();
  return (
    // Named by the section's name; on a phone described by its description,
    // which only a phone's list shows (the mockup's).
    <Link
      to={`/settings/${section.key}`}
      aria-current={selected ? "page" : undefined}
      aria-labelledby={`${id}name`}
      aria-describedby={phone ? `${id}description` : undefined}
      className={mergeClasses(
        styles.entry,
        phone && styles.entryPhone,
        selected && styles.selected,
      )}
    >
      <Icon name={section.icon} className={styles.entryIcon} />
      <span className={styles.entryText}>
        <span
          id={`${id}name`}
          className={mergeClasses(styles.name, (selected || phone) && styles.nameStrong)}
        >
          {section.name}
        </span>
        {phone && (
          <span id={`${id}description`} className={styles.description}>
            {section.description}
          </span>
        )}
      </span>
      {phone && <Icon name="chevron" size={18} className={styles.chevron} />}
    </Link>
  );
}

/** The open section: on a phone the back link, then its title, description and body. */
function OpenSection({ section, phone }: { section: Section; phone: boolean }) {
  const styles = useStyles();
  const headingId = useId();
  const { Body } = section;
  return (
    <section
      aria-labelledby={headingId}
      className={mergeClasses(styles.section, phone && styles.sectionPhone)}
    >
      <div className={styles.header}>
        {phone && (
          <Link to="/settings" className={styles.back}>
            <Icon name="chevron" size={18} className={styles.backIcon} />
            {TITLE}
          </Link>
        )}
        <h2 id={headingId} className={styles.sectionHeading}>
          {section.name}
        </h2>
        <span className={styles.sectionDescription}>{section.description}</span>
      </div>
      <Suspense fallback={<Spinner label="Loading…" />}>
        <Body />
      </Suspense>
    </section>
  );
}
