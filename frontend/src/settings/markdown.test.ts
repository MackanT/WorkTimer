import { describe, expect, it } from "vitest";
import {
  docLink,
  githubSlug,
  hashId,
  headingLevel,
  remarkHeadingIds,
  Slugger,
  type MarkdownNode,
} from "./markdown";

describe("githubSlug", () => {
  it.each([
    // The docs' own headings, and the ids their links and GitHub use.
    ["WorkTimer — User Guide", "worktimer--user-guide"],
    ["Getting started", "getting-started"],
    ["Moving from WorkTimer 5.x", "moving-from-worktimer-5x"],
    ["Board & Hierarchy", "board--hierarchy"],
    ["Managing data (Data Input dialogs)", "managing-data-data-input-dialogs"],
    ["Keyboard shortcuts & quick interactions", "keyboard-shortcuts--quick-interactions"],
    ["6.8.0 (2026-12-22)", "680-2026-12-22"],
    // Letters of any script stay, in lower case; underscores and hyphens too.
    ["Åsa's tid_rapport", "åsas-tid_rapport"],
    ["Café Ünïcode", "café-ünïcode"],
    ["already-hyphenated", "already-hyphenated"],
    // Symbols and other punctuation go; each space is a hyphen of its own.
    ["a + b → c", "a--b--c"],
    ["What's new?", "whats-new"],
    ["foo/bar ~baz~", "foobar-baz"],
  ])("%s → %s", (text, id) => {
    expect(githubSlug(text)).toBe(id);
  });
});

describe("Slugger", () => {
  it("numbers a repeated heading from -1, as GitHub does", () => {
    const slugger = new Slugger();
    expect(["Trackers", "Data", "Trackers", "Trackers"].map((t) => slugger.slug(t))).toEqual([
      "trackers",
      "data",
      "trackers-1",
      "trackers-2",
    ]);
  });

  it("numbers on past an id a heading already has", () => {
    const slugger = new Slugger();
    expect(["a", "a", "a-1"].map((t) => slugger.slug(t))).toEqual(["a", "a-1", "a-1-1"]);
  });

  it("starts again for each doc", () => {
    expect(new Slugger().slug("Trackers")).toBe("trackers");
    expect(new Slugger().slug("Trackers")).toBe("trackers");
  });
});

function heading(...children: MarkdownNode[]): MarkdownNode {
  return { type: "heading", children };
}

function text(value: string): MarkdownNode {
  return { type: "text", value };
}

function idOf(node: MarkdownNode): unknown {
  return node.data?.hProperties?.id;
}

describe("remarkHeadingIds", () => {
  it("gives each heading its GitHub id, in the doc's order", () => {
    const first = heading(text("Settings"));
    const second = heading(text("Trackers"));
    const nested = heading(text("Trackers"));
    const tree: MarkdownNode = {
      type: "root",
      children: [
        first,
        { type: "paragraph", children: [text("Trackers")] },
        second,
        { type: "blockquote", children: [nested] },
      ],
    };

    remarkHeadingIds()(tree);

    expect([first, second, nested].map(idOf)).toEqual(["settings", "trackers", "trackers-1"]);
  });

  it("reads the heading's text through its marks and code, leaving raw HTML out", () => {
    const node = heading(
      text("The "),
      { type: "inlineCode", value: "data-pg/" },
      text(" folder, "),
      { type: "strong", children: [text("yours")] },
      { type: "html", value: "<br>" },
    );

    remarkHeadingIds()({ type: "root", children: [node] });

    expect(idOf(node)).toBe("the-data-pg-folder-yours");
  });

  it("keeps the heading's other properties", () => {
    const node: MarkdownNode = {
      ...heading(text("Log")),
      data: { hProperties: { className: "kept" } },
    };

    remarkHeadingIds()({ type: "root", children: [node] });

    expect(node.data?.hProperties).toEqual({ className: "kept", id: "log" });
  });
});

describe("headingLevel", () => {
  it("puts a doc's # one level below the heading it sits under, and each deeper one more", () => {
    // Under Settings' section heading, an h2.
    expect([1, 2, 3].map((depth) => headingLevel(depth, 2))).toEqual([3, 4, 5]);
    // Under another level, the same steps.
    expect([1, 2, 3].map((depth) => headingLevel(depth, 1))).toEqual([2, 3, 4]);
  });

  it("is h6 at most", () => {
    expect([1, 2, 3, 4, 5, 6].map((depth) => headingLevel(depth, 2))).toEqual([3, 4, 5, 6, 6, 6]);
    expect(headingLevel(1, 5)).toBe(6);
    expect(headingLevel(1, 6)).toBe(6);
  });

  it("reads a depth outside Markdown's 1 to 6 as the nearest", () => {
    expect(headingLevel(0, 2)).toBe(3);
    expect(headingLevel(Number.NaN, 2)).toBe(3);
    expect(headingLevel(7, 0)).toBe(6);
  });
});

describe("hashId", () => {
  it("reads the heading id from an address's hash", () => {
    expect(hashId("#your-data")).toBe("your-data");
    expect(hashId("your-data")).toBe("your-data");
    expect(hashId("#%C3%A5sa")).toBe("åsa");
  });

  it("is null without one", () => {
    expect(hashId("")).toBeNull();
    expect(hashId("#")).toBeNull();
  });

  it("keeps a hash it cannot decode as it is", () => {
    expect(hashId("#100%")).toBe("100%");
  });
});

describe("docLink", () => {
  it("takes a #… link to a heading of the doc", () => {
    expect(docLink("#your-time-zone")).toEqual({ kind: "heading", id: "your-time-zone" });
  });

  it("sends the NiceGUI links to Settings › Data and the Excel import's doc into the app", () => {
    expect(docLink("/settings?tab=data")).toEqual({ kind: "app", to: "/settings/data" });
    expect(docLink("/info?tab=excel_import")).toEqual({
      kind: "app",
      to: "/settings/help/excel_import",
    });
    // A heading of the doc goes along.
    expect(docLink("/info?tab=excel_import#step-by-step")).toEqual({
      kind: "app",
      to: "/settings/help/excel_import#step-by-step",
    });
  });

  it("loads any other of WorkTimer's pages", () => {
    for (const href of ["/settings?tab=devops", "/info?tab=shortcuts", "/board", "/settings"]) {
      expect(docLink(href)).toEqual({ kind: "page", href });
    }
  });

  it("opens other sites in a new tab", () => {
    for (const href of [
      "https://github.com/mackant/worktimer/blob/main/docs/README.md",
      "http://localhost:18081/next/time",
      "HTTPS://EXAMPLE.COM",
      "//example.com/x",
    ]) {
      expect(docLink(href)).toEqual({ kind: "external", href });
    }
  });

  it("leaves anything else to the browser", () => {
    expect(docLink("mailto:someone@example.com")).toEqual({
      kind: "page",
      href: "mailto:someone@example.com",
    });
    expect(docLink("")).toEqual({ kind: "page", href: "" });
  });
});
