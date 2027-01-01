/**
 * Markdown as the app draws it (spec next-ui-build-7 D13; the look of
 * Settings › Help's docs, spec next-ui-build-5 D14): react-markdown with
 * remark-gfm (GitHub's tables, strikethrough and task lists), raw HTML
 * dropped (`skipHtml`), and react-markdown's own check of every link's and
 * image's address (no `javascript:`).
 *
 * - **The look** is Help's: paragraphs, lists, quotes, rules, inline code and
 *   code blocks, links in the accent's link colour, images no wider than the
 *   text, a table in a box that scrolls sideways (`data-table-scroll`), so a
 *   phone's page never grows wider.
 * - **Headings** sit under the heading of what shows the text, `under`: its #
 *   is one level below that, ## one below that, h6 at most (settings/
 *   markdown.ts's headingLevel). Each is sized by its depth in the text
 *   (`data-depth`), whatever its level.
 * - **Links** open in a new tab, unless the caller draws them otherwise
 *   (`components`: Help's go where markdown.ts's docLink says).
 * - **The trackers' images** (spec next-ui-build-8 D14): an image whose
 *   address is an https URL with Azure DevOps' `/_apis/wit/attachments/` or
 *   Jira Cloud's `/rest/api/3/attachment/` in it needs the tracker's token,
 *   which the browser doesn't have, so it is drawn from the app's proxy,
 *   `/api/work-item-images/attachment?url=<the URL, encoded>`, which fetches
 *   it through the user's own connection that owns it
 *   (src/api/routes_work_item_images.py), as markdown_utils.py's
 *   `_proxy_devops_attachment` does for NiceGUI. The text keeps the
 *   tracker's URL; every other image is drawn as written.
 * - Help adds its heading ids (`remarkPlugins`).
 *
 * The element is the caller's (`as`: Help's doc is an article named by the
 * doc), with nothing around the text: Help's tests find no other element in
 * it. Three draw with it: Help (Settings › Help), the description's Preview
 * (forms/DescriptionField.tsx, in the add form and the update drawer) and the
 * update drawer's comments (forms/WorkItemComments.tsx); the last two load
 * this lazily. react-markdown and its packages are the build's `markdown`
 * chunk (vite.config.ts), which loads with them alone.
 */
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { createContext, useContext, type ComponentProps, type Ref } from "react";
import ReactMarkdown, { type Components, type ExtraProps, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { headingLevel } from "../settings/markdown";
import { slate } from "../theme";

/** remark's plugins, as react-markdown takes them. */
type Plugins = NonNullable<Options["remarkPlugins"]>;

const useStyles = makeStyles({
  // Help's doc (the mockup's `.md`), its tables and code blocks scrolling
  // sideways inside it.
  text: {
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
  // The headings, sized by their depth in the text (# is its title).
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
  // A table: as wide as it needs, scrolling sideways inside the text.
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

/** The level of the heading the text sits under, for its headings (Markdown's `under`). */
const UnderContext = createContext(1);

/** HTML's heading elements, h1 to h6. */
const HEADING_TAGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/**
 * A heading of the text, at the level headingLevel gives it under the
 * heading the text sits under, sized by its depth in the text, its id (Help's
 * GitHub ids) kept.
 */
function Heading({ node, id, children }: ComponentProps<"h1"> & ExtraProps) {
  const styles = useStyles();
  const under = useContext(UnderContext);
  const depth = Math.min(Math.max(Number(node?.tagName.slice(1)) || 1, 1), 6);
  const Tag = HEADING_TAGS[headingLevel(depth, under) - 1];
  const size = [styles.depth1, styles.depth2, styles.depth3][depth - 1] ?? styles.depthMore;
  return (
    <Tag id={id} className={size} data-depth={depth}>
      {children}
    </Tag>
  );
}

/** A link of the text: in a new tab. */
function NewTabLink({ href, title, children }: ComponentProps<"a">) {
  return (
    <a href={href} title={title} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

/** A table, in a box that scrolls sideways when it is wider than the text. */
function Table({ children }: ComponentProps<"table">) {
  const styles = useStyles();
  return (
    <div className={styles.tableScroll} data-table-scroll="">
      <table className={styles.table}>{children}</table>
    </div>
  );
}

/**
 * An image address that is a tracker's attachment: Azure DevOps' or Jira
 * Cloud's, over https (markdown_utils.py's rule for NiceGUI's preview).
 */
const TRACKER_ATTACHMENT =
  /^https:\/\/.*(?:\/_apis\/wit\/attachments\/|\/rest\/api\/3\/attachment\/)/;

/** The app's proxy for a tracker's attachment (GET /api/work-item-images/attachment). */
const ATTACHMENT_PROXY = "/api/work-item-images/attachment?url=";

/**
 * An image of the text: a tracker's attachment from the app's proxy, any
 * other as written. An address react-markdown emptied (a script's) leaves it
 * without one, so the browser asks for nothing.
 */
function TextImage({ src, alt, title }: ComponentProps<"img">) {
  const shown =
    typeof src === "string" && TRACKER_ATTACHMENT.test(src)
      ? ATTACHMENT_PROXY + encodeURIComponent(src)
      : src;
  return <img src={shown || undefined} alt={alt} title={title} />;
}

/** How the headings, links, tables and images are drawn, unless the caller says otherwise. */
const COMPONENTS: Components = {
  h1: Heading,
  h2: Heading,
  h3: Heading,
  h4: Heading,
  h5: Heading,
  h6: Heading,
  a: NewTabLink,
  table: Table,
  img: TextImage,
};

export interface MarkdownProps {
  /** The Markdown. */
  children: string;
  /** The level of the heading the text sits under: its # is one level below it. */
  under: number;
  /** The element around the text ("div" unless said). */
  as?: "div" | "article";
  /** Its name, for an article. */
  "aria-label"?: string;
  ref?: Ref<HTMLElement>;
  /** More for the element (Help's width). */
  className?: string;
  /** remark plugins after GitHub's (Help's heading ids). */
  remarkPlugins?: Plugins;
  /** Elements drawn otherwise (Help's links). */
  components?: Components;
}

/** `children` drawn as the app draws Markdown, raw HTML left out. */
export function Markdown({
  children,
  under,
  as: Element = "div",
  "aria-label": label,
  ref,
  className,
  remarkPlugins = [],
  components,
}: MarkdownProps) {
  const styles = useStyles();
  return (
    <UnderContext value={under}>
      <Element
        ref={ref as Ref<HTMLDivElement>}
        aria-label={label}
        className={mergeClasses(styles.text, className)}
      >
        <ReactMarkdown
          remarkPlugins={[remarkGfm, ...remarkPlugins]}
          skipHtml
          components={components ? { ...COMPONENTS, ...components } : COMPONENTS}
        >
          {children}
        </ReactMarkdown>
      </Element>
    </UnderContext>
  );
}
