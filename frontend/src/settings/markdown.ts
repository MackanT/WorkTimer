/**
 * Help's Markdown (spec next-ui-build-5 D14; ticket 09): the ids and levels
 * its headings get and where its links go. HelpSection.tsx renders the docs
 * with react-markdown; this holds what it decides, without React.
 *
 * - **Heading ids** are GitHub's, so the docs' `#…` links, written for
 *   GitHub, land on their heading: the heading's text in lower case, its
 *   punctuation and symbols dropped and each space a hyphen ("Board &
 *   Hierarchy": board--hierarchy), a repeat numbered -1, -2 (github-slugger's
 *   rules). `remarkHeadingIds` gives each heading of a doc its id.
 * - **Heading levels** (`headingLevel`, spec next-ui-build-6 D6): a doc's
 *   headings sit under the heading of the section showing it, so its `#` is
 *   one level below that heading, `##` one below that, and so on, h6 at most.
 * - **Links** (`docLink`): `#…` is a heading of the doc; the two NiceGUI
 *   links the docs use for Settings › Data and the Excel import's doc go to
 *   their place in the new app; any other `/…` link loads that page (a
 *   NiceGUI page); `http…` opens in a new tab.
 */

/** HTML's deepest heading: h6. */
const DEEPEST_HEADING = 6;

/**
 * The level a doc's heading is drawn at: `depth` is its depth in the doc (1
 * for `#`, 6 for `######`) and `under` the level of the heading the doc sits
 * under. The doc's `#` is one level below that heading and each deeper
 * heading one more, h6 at most: under an h2, `#` is an h3 and `####` and
 * deeper are h6.
 */
export function headingLevel(depth: number, under: number): number {
  const inDoc = Math.min(Math.max(Math.trunc(depth) || 1, 1), DEEPEST_HEADING);
  return Math.min(under + inDoc, DEEPEST_HEADING);
}

/**
 * The NiceGUI links the docs use whose page the new app has, and where they
 * go there, as react-router paths inside /next: the old Settings on its Data
 * tab (excel_import.md) and the old Documentation's Excel import (guide.md).
 */
const APP_LINKS: Readonly<Record<string, string>> = {
  "/settings?tab=data": "/settings/data",
  "/info?tab=excel_import": "/settings/help/excel_import",
};

/** Where a doc's link goes. */
export type DocLink =
  /** A heading of the doc, by its id: the page scrolls to it. */
  | { kind: "heading"; id: string }
  /** A page of the new app: `to` is react-router's, inside /next. */
  | { kind: "app"; to: string }
  /** Another of WorkTimer's pages, or anything else: the browser loads it. */
  | { kind: "page"; href: string }
  /** Another site: a new tab. */
  | { kind: "external"; href: string };

/** The heading id an address's hash names ("#your-data": your-data); null for none. */
export function hashId(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Where a link of a doc, its href as written, goes (D14). */
export function docLink(href: string): DocLink {
  if (href.startsWith("#")) return { kind: "heading", id: hashId(href) ?? "" };
  if (/^https?:\/\//i.test(href) || href.startsWith("//")) return { kind: "external", href };
  if (href.startsWith("/")) {
    const url = new URL(href, "http://worktimer.invalid");
    const to = APP_LINKS[url.pathname + url.search];
    if (to !== undefined) return { kind: "app", to: to + url.hash };
  }
  return { kind: "page", href };
}

/**
 * GitHub's id for a heading's text: lower case, everything but letters,
 * marks, digits, connector punctuation (_), spaces and hyphens dropped, and
 * each space a hyphen. "WorkTimer — User Guide": worktimer--user-guide.
 */
export function githubSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/**
 * A doc's heading ids, in order: GitHub's, a repeat numbered -1, -2, and an
 * id already taken numbered on, as github-slugger does ("a", "a", "a-1":
 * a, a-1, a-1-1).
 */
export class Slugger {
  private readonly seen = new Map<string, number>();

  slug(text: string): string {
    const base = githubSlug(text);
    let id = base;
    while (this.seen.has(id)) {
      const count = (this.seen.get(base) ?? 0) + 1;
      this.seen.set(base, count);
      id = `${base}-${count}`;
    }
    this.seen.set(id, 0);
    return id;
  }
}

/** The part of a Markdown (mdast) node the ids need. */
export interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: { hProperties?: Record<string, unknown> };
}

/** A node's text, as GitHub reads a heading's: its text and code, raw HTML left out. */
function nodeText(node: MarkdownNode): string {
  if (node.type === "html") return "";
  if (typeof node.value === "string") return node.value;
  return (node.children ?? []).map(nodeText).join("");
}

function eachHeading(node: MarkdownNode, visit: (heading: MarkdownNode) => void): void {
  if (node.type === "heading") {
    visit(node);
    return;
  }
  for (const child of node.children ?? []) eachHeading(child, visit);
}

/**
 * A remark plugin: each heading of the doc gets its GitHub id, which
 * react-markdown puts on the heading's element.
 */
export function remarkHeadingIds() {
  return (tree: MarkdownNode): void => {
    const slugger = new Slugger();
    eachHeading(tree, (heading) => {
      heading.data = {
        ...heading.data,
        hProperties: { ...heading.data?.hProperties, id: slugger.slug(nodeText(heading)) },
      };
    });
  };
}
