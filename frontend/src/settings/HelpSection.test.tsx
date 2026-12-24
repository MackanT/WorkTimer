import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import changelog from "../../../docs/CHANGELOG.md?raw";
import trackerContacts from "../../../docs/DEVOPS_CONTACTS.md?raw";
import excelImport from "../../../docs/excel_import.md?raw";
import guide from "../../../docs/guide.md?raw";
import shortcuts from "../../../docs/shortcuts.md?raw";
import App from "../App";
import { NOT_FOUND_TEXT } from "../shell/nav";
import {
  ABOUT_TITLE,
  DOCS_NOTE,
  DOCS_TITLE,
  REPORT_BUG,
  REQUEST_FEATURE,
  UP_TO_DATE,
  UPDATE_NOTE,
  UPDATE_UNAVAILABLE,
} from "./HelpSection";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** config_ui.yml's info_page, as GET /api/help/docs lists it. */
const DOCS = [
  { key: "info", label: "Guide" },
  { key: "excel_import", label: "Excel import" },
  { key: "shortcuts", label: "Shortcuts" },
  { key: "changelog", label: "Changelog" },
  { key: "tracker_contacts", label: "Tracker Contacts" },
];

/** The five docs as docs/ has them: what the API answers. */
const REAL_DOCS: Record<string, string> = {
  info: guide,
  excel_import: excelImport,
  shortcuts,
  changelog,
  tracker_contacts: trackerContacts,
};

const ABOUT = {
  version: "6.9.0",
  bug_url: "https://github.com/mackant/worktimer/issues/new?labels=bug&title=v6.9.0",
  feature_url: "https://github.com/mackant/worktimer/issues/new?labels=enhancement",
};

/** A Guide of our own: headings of each depth, every kind of link, a table and raw HTML. */
const GUIDE = [
  "# The guide",
  "",
  "Intro with [Further down](#further-down), [the zone](#your-time-zone) and ~~gone~~.",
  "",
  "## Getting started",
  "",
  "### Your time zone",
  "",
  "See [Settings → Data](/settings?tab=data), [the Excel import](/info?tab=excel_import),",
  "[the Board](/board), [the README](https://github.com/mackant/worktimer) and",
  "<b>bold HTML</b> <img src=x onerror=alert(1)> text.",
  "",
  "<script>alert(1)</script>",
  "",
  "<div>A block of HTML</div>",
  "",
  "| Key | Action |",
  "|---|---|",
  "| **Ctrl + K** | The palette |",
  "",
  "```",
  "a long line of code",
  "```",
  "",
  "## Trackers",
  "",
  "## Trackers",
  "",
  "#### Further down",
].join("\n");

/** A doc with a heading of each of Markdown's six depths. */
const SIX_LEVELS = [
  "# One",
  "## Two",
  "### Three",
  "#### Four",
  "##### Five",
  "###### Six",
].join("\n\n");

interface Answers {
  owner?: boolean;
  /** /api/update's answer: a body, or an HTTP status that fails it. */
  update?: unknown;
  docs?: Record<string, string>;
  /** /api/help/docs fails with this status. */
  docsList?: number;
}

let fetchMock: Mock<typeof fetch>;

/** The paths the API was asked for. */
function asked(): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input), "http://x").pathname);
}

function mockApi({ owner = true, update = { available: false }, docs, docsList }: Answers = {}) {
  const texts = docs ?? { ...REAL_DOCS, info: GUIDE };
  fetchMock = vi.fn<typeof fetch>(async (input) => {
    const path = new URL(String(input), "http://x").pathname;
    if (path === "/api/me") {
      return json({
        user_key: owner ? 1 : 3,
        is_owner: owner,
        timezone: "Europe/Stockholm",
        long_timer_hours: 9,
        version: "6.9.0",
        accent: "amber",
      });
    }
    if (path === "/api/update") {
      return typeof update === "number" ? json({ detail: "Broken" }, update) : json(update);
    }
    if (path === "/api/help/about") return json(ABOUT);
    if (path === "/api/help/docs") {
      return docsList ? json({ detail: "Broken" }, docsList) : json(DOCS);
    }
    const doc = /^\/api\/help\/docs\/([^/]+)$/.exec(path);
    if (doc) {
      const key = decodeURIComponent(doc[1]);
      const label = DOCS.find((listed) => listed.key === key)?.label;
      return label && key in texts
        ? json({ key, label, markdown: texts[key] })
        : json({ detail: "No such document" }, 404);
    }
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
}

function renderAt(path: string) {
  window.history.pushState({}, "", path);
  render(<App />);
}

/** Help, once its chunk has loaded: its About card is there. */
async function findHelp() {
  const help = await screen.findByRole("region", { name: "Help" });
  await within(help).findByRole("region", { name: ABOUT_TITLE });
  return help;
}

function aboutCard() {
  return screen.getByRole("region", { name: ABOUT_TITLE });
}

/** The level of Help's own heading, the one naming its section, as the page draws it. */
function sectionHeadingLevel(): number {
  const help = screen.getByRole("region", { name: "Help" });
  const heading = document.getElementById(help.getAttribute("aria-labelledby") ?? "");
  return Number(heading?.tagName.slice(1));
}

function docsCard() {
  return screen.getByRole("region", { name: DOCS_TITLE });
}

function findDoc(label: string) {
  return screen.findByRole("article", { name: label });
}

function tabs() {
  return within(screen.getByRole("navigation", { name: "Documents" })).getAllByRole("link");
}

/**
 * Whether clicking `link` leaves the browser to load its page: true for a
 * plain link, false when the router handled it in place. The page load
 * itself is stopped here (jsdom has none).
 */
function clickLoadsPage(link: HTMLElement): boolean {
  let loads = false;
  const listener = (event: MouseEvent) => {
    loads = !event.defaultPrevented;
    event.preventDefault();
  };
  window.addEventListener("click", listener);
  try {
    fireEvent.click(link);
  } finally {
    window.removeEventListener("click", listener);
  }
  return loads;
}

// jsdom does not scroll: the elements asked to scroll into view, in order.
let scrollIntoView: Mock<(options?: ScrollIntoViewOptions | boolean) => void>;

function scrolledTo(): string[] {
  return scrollIntoView.mock.contexts.map((element) => (element as Element).id || "(no id)");
}

beforeEach(() => {
  window.localStorage.clear();
  scrollIntoView = vi.fn();
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: scrollIntoView,
    configurable: true,
    writable: true,
  });
});

afterEach(() => {
  delete (Element.prototype as Partial<Element>).scrollIntoView;
});

describe("About", () => {
  it("shows the version and GitHub's issue pages, each in a new tab", async () => {
    mockApi();
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText("WorkTimer 6.9.0")).toBeInTheDocument();
    expect(within(aboutCard()).getByRole("heading", { level: 3 })).toHaveTextContent("About");
    for (const [name, href] of [
      [REPORT_BUG, ABOUT.bug_url],
      [REQUEST_FEATURE, ABOUT.feature_url],
    ]) {
      const link = within(aboutCard()).getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noreferrer");
    }
  });

  it("tells the owner they are up to date, and that only they see it", async () => {
    mockApi({ update: { available: false } });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText(UP_TO_DATE)).toBeInTheDocument();
    expect(aboutCard()).toHaveTextContent(UPDATE_NOTE);
  });

  it("tells the owner the version available", async () => {
    mockApi({
      update: { available: true, latest: "6.10.0", current: "6.9.0", whats_new: "" },
    });
    renderAt("/next/settings/help");
    await findHelp();

    expect(
      await within(aboutCard()).findByText("v6.10.0 available — update with git pull"),
    ).toBeInTheDocument();
    expect(aboutCard()).not.toHaveTextContent(UP_TO_DATE);
    expect(aboutCard()).toHaveTextContent(UPDATE_NOTE);
  });

  it("says the check is unavailable when the request fails", async () => {
    mockApi({ update: 500 });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText(UPDATE_UNAVAILABLE)).toBeInTheDocument();
    expect(aboutCard()).toHaveTextContent(UPDATE_NOTE);
    // Asked once, as the badge asks it: no retries.
    expect(asked().filter((path) => path === "/api/update")).toHaveLength(1);
  });

  it("says the check is unavailable when the server could not check, not up to date", async () => {
    mockApi({ update: { available: false, checked: false } });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText(UPDATE_UNAVAILABLE)).toBeInTheDocument();
    expect(aboutCard()).not.toHaveTextContent(UP_TO_DATE);
    expect(aboutCard()).toHaveTextContent(UPDATE_NOTE);
  });

  it("is up to date when the server could tell nothing is newer", async () => {
    mockApi({ update: { available: false, checked: true } });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText(UP_TO_DATE)).toBeInTheDocument();
    expect(aboutCard()).not.toHaveTextContent(UPDATE_UNAVAILABLE);
  });

  it("shows another user no update status, and never asks for it", async () => {
    mockApi({ owner: false });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(aboutCard()).findByText("WorkTimer 6.9.0")).toBeInTheDocument();
    await findDoc("Guide");
    expect(asked()).not.toContain("/api/update");
    expect(aboutCard()).not.toHaveTextContent(UP_TO_DATE);
    expect(aboutCard()).not.toHaveTextContent(UPDATE_NOTE);
  });
});

describe("the docs", () => {
  it("lists the five as tabs, each a link to its place, and shows the Guide", async () => {
    mockApi();
    renderAt("/next/settings/help");
    await findDoc("Guide");

    expect(tabs().map((tab) => tab.textContent)).toEqual(DOCS.map((doc) => doc.label));
    expect(tabs().map((tab) => tab.getAttribute("href"))).toEqual(
      DOCS.map((doc) => `/next/settings/help/${doc.key}`),
    );
    expect(tabs().filter((tab) => tab.getAttribute("aria-current") === "page")).toEqual([
      tabs()[0],
    ]);
    expect(docsCard()).toHaveTextContent(DOCS_NOTE);
  });

  it("opens another doc in place, at its address", async () => {
    mockApi();
    renderAt("/next/settings/help");
    await findDoc("Guide");

    const shortcutsTab = tabs()[2];
    expect(clickLoadsPage(shortcutsTab)).toBe(false);

    const doc = await findDoc("Shortcuts");
    expect(window.location.pathname).toBe("/next/settings/help/shortcuts");
    expect(within(doc).getAllByRole("heading")[0]).toHaveTextContent(
      "Keyboard shortcuts & quick interactions",
    );
    expect(shortcutsTab).toHaveAttribute("aria-current", "page");
    expect(tabs()[0]).not.toHaveAttribute("aria-current");
    expect(screen.queryByRole("article", { name: "Guide" })).toBeNull();
  });

  it("says a doc it does not have does not exist", async () => {
    mockApi();
    renderAt("/next/settings/help/nowhere");
    await findHelp();

    expect(await within(docsCard()).findByText(NOT_FOUND_TEXT)).toBeInTheDocument();
    expect(screen.queryByRole("article")).toBeNull();
    expect(tabs().filter((tab) => tab.hasAttribute("aria-current"))).toEqual([]);
  });

  it("shows the API's error when the list does not load", async () => {
    mockApi({ docsList: 404 });
    renderAt("/next/settings/help");
    await findHelp();

    expect(await within(docsCard()).findByText("Broken")).toBeInTheDocument();
    // The Guide itself still shows.
    expect(await findDoc("Guide")).toBeInTheDocument();
  });
});

describe("a doc", () => {
  it("draws its headings under the section's, with GitHub's ids, repeats numbered", async () => {
    mockApi();
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    // The section's title, the page's one h2: the doc's # is one level below it.
    expect(sectionHeadingLevel()).toBe(2);
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(1);
    const headings = within(doc).getAllByRole("heading");
    expect(headings.map((h) => [h.tagName, h.id, h.textContent])).toEqual([
      ["H3", "the-guide", "The guide"],
      ["H4", "getting-started", "Getting started"],
      ["H5", "your-time-zone", "Your time zone"],
      ["H4", "trackers", "Trackers"],
      ["H4", "trackers-1", "Trackers"],
      ["H6", "further-down", "Further down"],
    ]);
  });

  it("draws its deeper headings at h6 at most, each sized by its depth", async () => {
    mockApi({ docs: { ...REAL_DOCS, info: SIX_LEVELS } });
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    const headings = within(doc).getAllByRole("heading");
    expect(headings.map((h) => [h.tagName, h.getAttribute("data-depth"), h.id])).toEqual([
      ["H3", "1", "one"],
      ["H4", "2", "two"],
      ["H5", "3", "three"],
      ["H6", "4", "four"],
      ["H6", "5", "five"],
      ["H6", "6", "six"],
    ]);
  });

  it("draws GitHub's tables and strikethrough, the table in a box that scrolls", async () => {
    mockApi();
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    const table = within(doc).getByRole("table");
    expect(within(table).getAllByRole("columnheader").map((th) => th.textContent)).toEqual([
      "Key",
      "Action",
    ]);
    expect(table.parentElement).toHaveAttribute("data-table-scroll");
    expect(within(doc).getByText("gone").tagName).toBe("DEL");
    expect(doc.querySelector("pre code")).toHaveTextContent("a long line of code");
  });

  it("drops raw HTML", async () => {
    mockApi();
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    expect(doc.querySelector("b, script, img, div:not([data-table-scroll])")).toBeNull();
    expect(doc).not.toHaveTextContent("A block of HTML");
    expect(doc).not.toHaveTextContent("alert");
    // The text around it stays.
    expect(doc).toHaveTextContent("bold HTML text.");
  });

  it("scrolls to a heading its #… link names, and the address takes the hash", async () => {
    mockApi();
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    const link = within(doc).getByRole("link", { name: "Further down" });
    expect(link).toHaveAttribute("href", "/next/settings/help#further-down");
    expect(clickLoadsPage(link)).toBe(false);

    await waitFor(() => expect(window.location.hash).toBe("#further-down"));
    expect(window.location.pathname).toBe("/next/settings/help");
    expect(scrolledTo()).toContain("further-down");

    // The same link again scrolls again.
    scrollIntoView.mockClear();
    fireEvent.click(link);
    await waitFor(() => expect(scrolledTo()).toContain("further-down"));
  });

  it("scrolls to the heading of an address opened with a hash", async () => {
    mockApi();
    renderAt("/next/settings/help/info#your-time-zone");
    await findDoc("Guide");

    await waitFor(() => expect(scrolledTo()).toEqual(["your-time-zone"]));
  });

  it("scrolls nowhere for a hash no heading has", async () => {
    mockApi();
    renderAt("/next/settings/help/info#nowhere");
    await findDoc("Guide");

    expect(scrolledTo()).toEqual([]);
  });

  it("takes the links to Settings › Data and the Excel import into the app", async () => {
    mockApi();
    renderAt("/next/settings/help");
    let doc = await findDoc("Guide");

    const excel = within(doc).getByRole("link", { name: "the Excel import" });
    expect(excel).toHaveAttribute("href", "/next/settings/help/excel_import");
    expect(clickLoadsPage(excel)).toBe(false);
    expect(await findDoc("Excel import")).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/settings/help/excel_import");
    expect(tabs()[1]).toHaveAttribute("aria-current", "page");

    window.history.back();
    doc = await findDoc("Guide");
    const data = within(doc).getByRole("link", { name: "Settings → Data" });
    expect(data).toHaveAttribute("href", "/next/settings/data");
    expect(clickLoadsPage(data)).toBe(false);
    expect(await screen.findByRole("region", { name: "Data" })).toBeInTheDocument();
    expect(window.location.pathname).toBe("/next/settings/data");
  });

  it("loads another of WorkTimer's pages, and opens other sites in a new tab", async () => {
    mockApi();
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    const board = within(doc).getByRole("link", { name: "the Board" });
    expect(board).toHaveAttribute("href", "/board");
    expect(board).not.toHaveAttribute("target");
    expect(clickLoadsPage(board)).toBe(true);

    const readme = within(doc).getByRole("link", { name: "the README" });
    expect(readme).toHaveAttribute("href", "https://github.com/mackant/worktimer");
    expect(readme).toHaveAttribute("target", "_blank");
    expect(readme).toHaveAttribute("rel", "noreferrer");
  });

  it("follows the Guide's link to the Excel import's doc as the real docs have it", async () => {
    const user = userEvent.setup();
    mockApi({ docs: REAL_DOCS });
    renderAt("/next/settings/help");
    const doc = await findDoc("Guide");

    const [excel] = within(doc).getAllByRole("link", { name: "Documentation → Excel import" });
    await user.click(excel);

    const excelDoc = await findDoc("Excel import");
    expect(within(excelDoc).getAllByRole("heading")[0]).toHaveTextContent(
      "Import time from Excel",
    );
    // The doc starts at its top: the tabs back in view.
    expect(scrolledTo()).toEqual(["(no id)"]);
  });
});

describe("the five docs as docs/ has them", () => {
  it.each(DOCS)("$label: every #… link finds a heading of the doc", async ({ key, label }) => {
    mockApi({ docs: REAL_DOCS });
    renderAt(`/next/settings/help/${key}`);
    const doc = await findDoc(label);

    const ids = new Set(within(doc).queryAllByRole("heading").map((heading) => heading.id));
    const here = `/next/settings/help/${key}#`;
    const anchors = within(doc)
      .queryAllByRole("link")
      .map((link) => link.getAttribute("href") ?? "")
      .filter((href) => href.startsWith(here))
      .map((href) => decodeURIComponent(href.slice(here.length)));
    // As many as the doc's text has: none was left out or mapped elsewhere.
    expect(anchors).toHaveLength((REAL_DOCS[key].match(/\]\(#/g) ?? []).length);
    expect(anchors.filter((id) => !ids.has(id))).toEqual([]);
    expect(ids.has("")).toBe(false);
  });

  it("the Guide has its #… links", async () => {
    // So the test above checks something: the Guide links its own headings.
    expect((guide.match(/\]\(#/g) ?? []).length).toBeGreaterThanOrEqual(5);
  });
});
