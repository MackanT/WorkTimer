/**
 * Settings › Help (spec next-ui-build-5 D9, D14; ticket 09; the mockup): two
 * cards under the title and description SettingsPage.tsx shows.
 *
 * - **About** (GET /api/help/about): the version, and Report a bug and
 *   Request a feature, GitHub's prefilled new-issue pages in a new tab. The
 *   owner also sees the update status from /api/update, asked as the rail's
 *   UpdateBadge asks it (one cached answer for both): "Up to date", "v…
 *   available — update with git pull", or "Update check unavailable" when the
 *   server could not check (`checked: false`: GitHub unreachable, its answer
 *   unreadable; ticket 15) or the request fails, with the note that only
 *   they see it.
 * - **Documentation** (GET /api/help/docs, /api/help/docs/{key}): the five
 *   docs as a wrapping row of tabs, each a link to its place,
 *   /next/settings/help/<key> (`useParams().doc`, App.tsx's route; the Guide
 *   at /next/settings/help), and the open one rendered under them, with the
 *   note that they still describe the old pages.
 *
 * The docs are rendered with react-markdown and remark-gfm (tables,
 * strikethrough), raw HTML dropped. Their headings sit under the section's
 * h2 in the page's outline (a doc's # is an h3, ## an h4 and so on, h6 at
 * most; spec next-ui-build-6 D6) and carry GitHub's ids, and
 * their links go where markdown.ts says: a `#…` link scrolls to its heading,
 * as an address with a hash does once its doc is shown; the NiceGUI links to
 * Settings › Data and the Excel import's doc stay in the app; other `/…`
 * links load that page; `http…` links open in a new tab. Tables and code
 * scroll sideways inside the doc, so a phone's page never grows wider.
 * This section is a chunk of its own, and the libraries one more (the
 * build's `markdown` group): they load with Help alone.
 */
import {
  Button,
  createFocusOutlineStyle,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef, type ComponentProps } from "react";
import Markdown, { type Components, type ExtraProps } from "react-markdown";
import { Link, useLocation, useParams } from "react-router";
import remarkGfm from "remark-gfm";
import { ApiError, api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { NOT_FOUND_TEXT } from "../shell/nav";
import { slate } from "../theme";
import { docLink, hashId, headingLevel, remarkHeadingIds } from "./markdown";

type HelpDoc = components["schemas"]["HelpDoc"];

/** The doc /next/settings/help shows: the Guide (config_ui.yml's `info`). */
export const GUIDE = "info";

export const ABOUT_TITLE = "About";
export const DOCS_TITLE = "Documentation";
export const REPORT_BUG = "Report a bug";
export const REQUEST_FEATURE = "Request a feature";
export const UP_TO_DATE = "Up to date";
export const UPDATE_UNAVAILABLE = "Update check unavailable";
export const CHECKING_UPDATE = "Checking for updates…";
export const UPDATE_NOTE = "Only you see the update status: you run the server.";
export const DOCS_NOTE =
  "These still describe the old pages. They're rewritten for the new app at 7.0.0.";

/** As UpdateBadge: the server checks GitHub once a day, so asking within the hour is enough. */
const UPDATE_STALE_MS = 60 * 60 * 1000;

/** The plugins every doc is rendered with: GitHub's tables and strikethrough, and its heading ids. */
const REMARK_PLUGINS = [remarkGfm, remarkHeadingIds];

const useStyles = makeStyles({
  cards: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
    minWidth: 0,
  },
  card: {
    minWidth: 0,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },

  // About: the version and the status beside the two links, which wrap
  // below them when the card is narrow.
  about: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "14px 24px",
    padding: "16px 18px",
  },
  aboutText: {
    flex: "1 1 240px",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  eyebrow: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  version: {
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
  },
  status: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  upToDate: { color: tokens.colorPaletteGreenForeground1 },
  available: { color: tokens.colorBrandForeground1 },
  unavailable: { color: tokens.colorNeutralForeground2 },
  small: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  links: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  },

  // Documentation: the tabs, the note and the doc.
  docs: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    padding: "8px 18px 18px",
  },
  hidden: {
    position: "absolute",
    width: "1px",
    height: "1px",
    margin: 0,
    overflow: "hidden",
    clip: "rect(0 0 0 0)",
    whiteSpace: "nowrap",
  },
  tabs: {
    display: "flex",
    flexWrap: "wrap",
    gap: "0 18px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  tab: {
    position: "relative",
    display: "inline-flex",
    alignItems: "center",
    boxSizing: "border-box",
    height: "42px",
    padding: "0 2px",
    color: tokens.colorNeutralForeground2,
    fontSize: tokens.fontSizeBase300,
    textDecorationLine: "none",
    whiteSpace: "nowrap",
    ":hover": { color: tokens.colorNeutralForeground1 },
    ...createFocusOutlineStyle(),
  },
  // The open doc: bright, bold, and the accent's bar along the row's line.
  tabSelected: {
    color: tokens.colorNeutralForeground1,
    fontWeight: tokens.fontWeightSemibold,
    "::after": {
      content: '""',
      position: "absolute",
      left: 0,
      right: 0,
      bottom: "-1px",
      height: "2px",
      borderRadius: "1px",
      backgroundColor: tokens.colorBrandBackground,
    },
  },

  // The doc, as the mockup's `.md`, its tables and code blocks scrolling
  // sideways inside it.
  doc: {
    maxWidth: "760px",
    minWidth: 0,
    color: tokens.colorNeutralForeground1,
    // A heading scrolled to keeps a little room above it.
    "& [id]": { scrollMarginTop: "16px" },
    "& p": { margin: "0 0 12px", lineHeight: "22px", overflowWrap: "anywhere" },
    "& ul": { margin: "0 0 12px", paddingLeft: "22px", lineHeight: "22px" },
    "& ol": { margin: "0 0 12px", paddingLeft: "22px", lineHeight: "22px" },
    "& li": { margin: "2px 0", overflowWrap: "anywhere" },
    "& li > ul": { margin: "2px 0 0" },
    "& li > ol": { margin: "2px 0 0" },
    "& li > p": { margin: "0 0 4px" },
    "& hr": {
      height: 0,
      margin: "16px 0",
      borderTopStyle: "solid",
      borderRightStyle: "none",
      borderBottomStyle: "none",
      borderLeftStyle: "none",
      borderTopWidth: tokens.strokeWidthThin,
      borderTopColor: tokens.colorNeutralStroke2,
    },
    "& blockquote": {
      margin: "0 0 12px",
      padding: "0 0 0 12px",
      borderLeft: `3px solid ${tokens.colorNeutralStroke1}`,
      color: tokens.colorNeutralForeground2,
    },
    "& code": {
      padding: "1px 5px",
      borderRadius: "4px",
      backgroundColor: slate[950],
      fontFamily: tokens.fontFamilyMonospace,
      fontSize: "12.5px",
    },
    "& pre": {
      margin: "0 0 12px",
      padding: "12px",
      overflowX: "auto",
      border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
      borderRadius: "6px",
      backgroundColor: slate[950],
      lineHeight: "20px",
    },
    "& pre code": { padding: 0, backgroundColor: "transparent" },
    "& a": {
      color: tokens.colorBrandForegroundLink,
      textDecorationLine: "underline",
      textUnderlineOffset: "2px",
      borderRadius: tokens.borderRadiusSmall,
      ":hover": { color: tokens.colorBrandForegroundLinkHover },
      ":focus-visible": {
        outlineWidth: tokens.strokeWidthThick,
        outlineStyle: "solid",
        outlineColor: tokens.colorStrokeFocus2,
      },
    },
    "& img": { maxWidth: "100%" },
  },
  // A doc's headings, sized by their depth in the doc (# is its title).
  depth1: {
    margin: "0 0 12px",
    fontSize: "22px",
    lineHeight: "30px",
    fontWeight: tokens.fontWeightSemibold,
  },
  depth2: {
    margin: "22px 0 8px",
    fontSize: "18px",
    lineHeight: "26px",
    fontWeight: tokens.fontWeightSemibold,
  },
  depth3: {
    margin: "16px 0 6px",
    fontSize: "15px",
    lineHeight: "22px",
    fontWeight: tokens.fontWeightSemibold,
  },
  depthMore: {
    margin: "14px 0 6px",
    fontSize: tokens.fontSizeBase300,
    lineHeight: "20px",
    fontWeight: tokens.fontWeightSemibold,
  },
  // A table: as wide as it needs, scrolling sideways inside the doc.
  tableScroll: {
    maxWidth: "100%",
    overflowX: "auto",
    marginBottom: "12px",
  },
  table: {
    minWidth: "460px",
    borderCollapse: "separate",
    borderSpacing: 0,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: "6px",
    "& th": {
      height: "36px",
      padding: "4px 12px",
      textAlign: "left",
      fontWeight: tokens.fontWeightSemibold,
      borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    "& td": {
      height: "36px",
      padding: "4px 12px",
      verticalAlign: "top",
      borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    },
    "& tbody tr:last-child td": { borderBottomStyle: "none" },
  },
});

export function HelpSection() {
  const styles = useStyles();
  return (
    <div className={styles.cards}>
      <About />
      <Documentation />
    </div>
  );
}

/** A query's error, unless the tab is signed out: its banner says it instead. */
function QueryError({ error }: { error: unknown }) {
  if (error instanceof SignedOutError) return null;
  return (
    <MessageBar intent="error">
      <MessageBarBody>{errorMessage(error)}</MessageBarBody>
    </MessageBar>
  );
}

// ── About ───────────────────────────────────────────────────────────────────

function About() {
  const styles = useStyles();
  const headingId = useId();
  const about = useQuery({
    queryKey: ["help", "about"],
    queryFn: ({ signal }) => api.get("/api/help/about", { signal }),
  });

  return (
    <section aria-labelledby={headingId} className={mergeClasses(styles.card, styles.about)}>
      <div className={styles.aboutText}>
        <h3 id={headingId} className={styles.eyebrow}>
          {ABOUT_TITLE}
        </h3>
        {about.data ? (
          <span className={styles.version}>{`WorkTimer ${about.data.version}`}</span>
        ) : about.isPending ? (
          <Spinner size="tiny" label="Loading…" />
        ) : (
          <QueryError error={about.error} />
        )}
        <UpdateStatus />
      </div>
      {about.data && (
        <div className={styles.links}>
          <IssueLink href={about.data.bug_url}>{REPORT_BUG}</IssueLink>
          <IssueLink href={about.data.feature_url}>{REQUEST_FEATURE}</IssueLink>
        </div>
      )}
    </section>
  );
}

/** One of GitHub's new-issue pages, in a new tab. */
function IssueLink({ href, children }: { href: string; children: string }) {
  return (
    <Button
      as="a"
      href={href}
      target="_blank"
      rel="noreferrer"
      appearance="outline"
      icon={<Icon name="external" size={16} />}
      iconPosition="after"
    >
      {children}
    </Button>
  );
}

/** The owner's update status and its note; nothing for anyone else. */
function UpdateStatus() {
  const styles = useStyles();
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const owner = me.data?.is_owner === true;
  // UpdateBadge's query: the rail's badge and this share one answer.
  const update = useQuery({
    queryKey: ["update"],
    queryFn: ({ signal }) => api.get("/api/update", { signal }),
    enabled: owner,
    staleTime: UPDATE_STALE_MS,
    retry: false,
  });
  if (!owner) return null;

  let status;
  if (update.data?.available) {
    status = (
      <span className={mergeClasses(styles.status, styles.available)} data-update="available">
        <Icon name="upgrade" size={16} strokeWidth={2.25} />
        {`v${update.data.latest} available — update with git pull`}
      </span>
    );
  } else if (update.data ? update.data.checked === false : update.isError) {
    // The server could not reach GitHub or read its answer, or the request failed.
    status = (
      <span className={mergeClasses(styles.status, styles.unavailable)} data-update="unavailable">
        <Icon name="warn" size={16} />
        {UPDATE_UNAVAILABLE}
      </span>
    );
  } else if (update.data) {
    status = (
      <span className={mergeClasses(styles.status, styles.upToDate)} data-update="current">
        <Icon name="check" size={16} strokeWidth={2.25} />
        {UP_TO_DATE}
      </span>
    );
  } else {
    status = <span className={mergeClasses(styles.status, styles.small)}>{CHECKING_UPDATE}</span>;
  }
  return (
    <>
      {status}
      <span className={styles.small}>{UPDATE_NOTE}</span>
    </>
  );
}

// ── Documentation ───────────────────────────────────────────────────────────

function Documentation() {
  const styles = useStyles();
  const headingId = useId();
  const key = useParams().doc ?? GUIDE;
  const docs = useQuery({
    queryKey: ["help", "docs"],
    queryFn: ({ signal }) => api.get("/api/help/docs", { signal }),
  });
  const tabsRef = useRef<HTMLUListElement>(null);
  const shownKey = useRef(key);

  // Another doc opened from inside one (the Guide's link to the Excel
  // import's) starts at its top: the tabs come back into view if they had
  // scrolled away. An address with a hash scrolls to its heading instead.
  const { hash } = useLocation();
  useEffect(() => {
    if (shownKey.current === key) return;
    shownKey.current = key;
    if (!hashId(hash)) tabsRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [key, hash]);

  return (
    <section aria-labelledby={headingId} className={mergeClasses(styles.card, styles.docs)}>
      <h3 id={headingId} className={styles.hidden}>
        {DOCS_TITLE}
      </h3>
      {docs.isPending ? (
        <Spinner size="tiny" label="Loading…" />
      ) : docs.data ? (
        <nav aria-label="Documents">
          <ul ref={tabsRef} className={styles.tabs}>
            {docs.data.map((doc) => (
              <li key={doc.key}>
                <DocTab doc={doc} open={doc.key === key} />
              </li>
            ))}
          </ul>
        </nav>
      ) : (
        <QueryError error={docs.error} />
      )}
      <span className={styles.small}>{DOCS_NOTE}</span>
      <Doc docKey={key} />
    </section>
  );
}

function DocTab({ doc, open }: { doc: HelpDoc; open: boolean }) {
  const styles = useStyles();
  return (
    <Link
      to={`/settings/help/${encodeURIComponent(doc.key)}`}
      aria-current={open ? "page" : undefined}
      className={mergeClasses(styles.tab, open && styles.tabSelected)}
    >
      {doc.label}
    </Link>
  );
}

/** The heading of the doc shown whose id is `id`, if it has one. */
function headingIn(doc: HTMLElement | null, id: string): HTMLElement | null {
  const found = document.getElementById(id);
  return found && doc?.contains(found) ? found : null;
}

/** The doc of `docKey`, rendered; on an address with a hash, scrolled to its heading. */
function Doc({ docKey }: { docKey: string }) {
  const styles = useStyles();
  const ref = useRef<HTMLElement>(null);
  const doc = useQuery({
    queryKey: ["help", "doc", docKey],
    queryFn: ({ signal }) => api.get("/api/help/docs/{key}", { path: { key: docKey }, signal }),
  });
  // Each navigation has its own key: following the same `#…` link again
  // scrolls again, as back and forward do.
  const location = useLocation();
  const markdown = doc.data?.markdown;
  useEffect(() => {
    const id = hashId(location.hash);
    if (markdown === undefined || !id) return;
    headingIn(ref.current, id)?.scrollIntoView({ block: "start" });
  }, [markdown, location.hash, location.key]);

  if (doc.isPending) return <Spinner label="Loading…" />;
  if (!doc.data) {
    if (doc.error instanceof ApiError && doc.error.status === 404) return <p>{NOT_FOUND_TEXT}</p>;
    return <QueryError error={doc.error} />;
  }
  return (
    <article ref={ref} aria-label={doc.data.label} className={styles.doc}>
      <Markdown remarkPlugins={REMARK_PLUGINS} skipHtml components={DOC_COMPONENTS}>
        {doc.data.markdown}
      </Markdown>
    </article>
  );
}

/** A doc's link, going where markdown.ts's docLink says. */
function DocAnchor({ href = "", title, children }: ComponentProps<"a">) {
  const link = docLink(href);
  switch (link.kind) {
    case "heading":
      // Clicked, the address takes the hash, and Doc's effect scrolls to it.
      return (
        <Link to={{ hash: `#${link.id}` }} title={title}>
          {children}
        </Link>
      );
    case "app":
      return (
        <Link to={link.to} title={title}>
          {children}
        </Link>
      );
    case "external":
      return (
        <a href={link.href} title={title} target="_blank" rel="noreferrer">
          {children}
        </a>
      );
    case "page":
      // A NiceGUI page: a plain link, so the browser loads it.
      return (
        <a href={link.href} title={title}>
          {children}
        </a>
      );
  }
}

/** A table, in a box that scrolls sideways when it is wider than the doc. */
function DocTable({ children }: ComponentProps<"table">) {
  const styles = useStyles();
  return (
    <div className={styles.tableScroll} data-table-scroll="">
      <table className={styles.table}>{children}</table>
    </div>
  );
}

/**
 * The level of the heading the docs sit under in the page's outline: the open
 * section's title, SettingsPage.tsx's h2 ("Help"). A doc's # is one level
 * below it (D6).
 */
const SECTION_HEADING_LEVEL = 2;

/** HTML's heading elements, h1 to h6. */
const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/**
 * A doc's heading, with its GitHub id, at the level markdown.ts's
 * headingLevel gives it under the section's heading, sized by its depth in
 * the doc.
 */
function DocHeading({ node, id, children }: ComponentProps<"h1"> & ExtraProps) {
  const styles = useStyles();
  const depth = Math.min(Math.max(Number(node?.tagName.slice(1)) || 1, 1), 6);
  const Tag = HEADING_TAGS[headingLevel(depth, SECTION_HEADING_LEVEL) - 1];
  const size = [styles.depth1, styles.depth2, styles.depth3][depth - 1] ?? styles.depthMore;
  return (
    <Tag id={id} className={size} data-depth={depth}>
      {children}
    </Tag>
  );
}

/** How a doc's headings, links and tables are drawn. */
const DOC_COMPONENTS: Components = {
  h1: DocHeading,
  h2: DocHeading,
  h3: DocHeading,
  h4: DocHeading,
  h5: DocHeading,
  h6: DocHeading,
  a: DocAnchor,
  table: DocTable,
};
