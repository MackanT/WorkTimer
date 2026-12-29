import { FluentProvider } from "@fluentui/react-components";
import { render, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it } from "vitest";
import { theme } from "../theme";
import { Markdown, type MarkdownProps } from "./Markdown";

/** The Markdown drawn under an h2 (the update drawer's title), unless said. */
function draw(text: string, props: Partial<MarkdownProps> = {}): HTMLElement {
  const { container } = render(
    <FluentProvider theme={theme}>
      <div data-testid="around">
        <Markdown under={2} {...props}>
          {text}
        </Markdown>
      </div>
    </FluentProvider>,
  );
  const around = container.querySelector("[data-testid=around]") as HTMLElement;
  return around.firstElementChild as HTMLElement;
}

describe("Markdown", () => {
  it("draws the text as Markdown: headings, lists, emphasis, code and quotes", () => {
    const text = draw(
      "# Summary\n\nSome **bold** and *slanted* text with `code`.\n\n" +
        "## Steps\n\n- One\n- Two\n\n1. First\n2. Second\n\n> A quote\n\n" +
        "```\nconst a = 1;\n```",
    );

    expect(text.tagName).toBe("DIV");
    // Under an h2: # is an h3 and ## an h4, each sized by its depth in the text.
    expect(text.querySelector("h3")).toHaveTextContent("Summary");
    expect(text.querySelector("h3")).toHaveAttribute("data-depth", "1");
    expect(text.querySelector("h4")).toHaveTextContent("Steps");
    expect(text.querySelector("h4")).toHaveAttribute("data-depth", "2");
    expect(text.querySelector("strong")).toHaveTextContent("bold");
    expect(text.querySelector("em")).toHaveTextContent("slanted");
    expect(text.querySelector("p code")).toHaveTextContent("code");
    const lists = within(text).getAllByRole("list");
    expect(lists.map((list) => list.tagName)).toEqual(["UL", "OL"]);
    expect(within(lists[0]).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "One",
      "Two",
    ]);
    expect(text.querySelector("blockquote")).toHaveTextContent("A quote");
    expect(text.querySelector("pre code")).toHaveTextContent("const a = 1;");
  });

  it("puts its headings one level below the heading it sits under, h6 at most", () => {
    const text = draw("# Title\n\n#### Deep", { under: 1 });

    expect(text.querySelector("h2")).toHaveTextContent("Title");
    expect(text.querySelector("h5")).toHaveTextContent("Deep");
    expect(draw("##### Deeper", { under: 3 }).querySelector("h6")).toHaveTextContent("Deeper");
  });

  it("draws GitHub's tables, strikethrough and task lists, the table in a box that scrolls", () => {
    const text = draw(
      "| Item | Done |\n| --- | --- |\n| Login | yes |\n\n~~Gone~~\n\n- [x] Tested\n- [ ] Shipped",
    );

    const table = within(text).getByRole("table");
    expect(table.parentElement).toHaveAttribute("data-table-scroll");
    expect(within(table).getAllByRole("columnheader").map((th) => th.textContent)).toEqual([
      "Item",
      "Done",
    ]);
    expect(text.querySelector("del")).toHaveTextContent("Gone");
    const boxes = within(text).getAllByRole("checkbox") as HTMLInputElement[];
    expect(boxes.map((box) => box.checked)).toEqual([true, false]);
  });

  it("drops raw HTML: its tags, a script and an image's handler, the text around them kept", () => {
    const text = draw(
      "Some <b>bold HTML</b> text.\n\n<script>alert('script')</script>\n\n" +
        '<img src="x.png" onerror="alert(\'image\')">\n\n' +
        '<a href="https://evil.example">a raw link</a>\n\nThe end.',
    );

    expect(text.querySelector("b, script, img, iframe, a")).toBeNull();
    expect(text).toHaveTextContent("Some bold HTML text.");
    expect(text).not.toHaveTextContent("alert");
    expect(text).toHaveTextContent("The end.");
    expect(text.innerHTML).not.toMatch(/onerror|<script/i);
  });

  it("opens its links in a new tab, without telling the page they came from", () => {
    const text = draw("See [the docs](https://example.com/docs \"The docs\").");

    const link = within(text).getByRole("link", { name: "the docs" });
    expect(link).toHaveAttribute("href", "https://example.com/docs");
    expect(link).toHaveAttribute("title", "The docs");
    expect(link).toHaveAttribute("target", "_blank");
    // noreferrer implies noopener: the new tab gets no window.opener.
    expect(link.getAttribute("rel")?.split(" ")).toContain("noreferrer");
  });

  it("takes out a link's or an image's script address", () => {
    const text = draw(
      "[Click](javascript:alert(1)) and [data](data:text/html;base64,PGI+eDwvYj4=)\n\n" +
        "![A picture](javascript:alert(2))",
    );

    // Their text stays; the address is emptied, so they lead nowhere (no longer links).
    const links = [...text.querySelectorAll("a")];
    expect(links.map((link) => link.textContent)).toEqual(["Click", "data"]);
    for (const link of links) expect(link.getAttribute("href") ?? "").toBe("");
    expect(within(text).queryByRole("link")).toBeNull();
    const picture = text.querySelector("img");
    expect(picture).toHaveAttribute("alt", "A picture");
    expect(picture?.getAttribute("src") ?? "").toBe("");
    expect(text.innerHTML).not.toMatch(/javascript:|data:/i);
  });

  it("draws a tracker's image from the app's proxy, its address encoded", () => {
    const azure =
      "https://dev.azure.com/acme/5f1c/_apis/wit/attachments/0a1b-2c3d?fileName=sketch%20one.png";
    const jira = "https://acme.atlassian.net/rest/api/3/attachment/content/10042";
    const demo = "https://demo.invalid/_apis/wit/attachments/5eeded00";
    const text = draw(
      `![The sketch](${azure} "From Azure")\n\n` +
        `![A screenshot](${jira})\n\n![image](<${demo}>)`,
    );

    const images = [...text.querySelectorAll("img")];
    expect(images.map((image) => image.getAttribute("alt"))).toEqual([
      "The sketch",
      "A screenshot",
      "image",
    ]);
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      `/api/work-item-images/attachment?url=${encodeURIComponent(azure)}`,
      `/api/work-item-images/attachment?url=${encodeURIComponent(jira)}`,
      `/api/work-item-images/attachment?url=${encodeURIComponent(demo)}`,
    ]);
    expect(images[0]).toHaveAttribute("title", "From Azure");
    // The proxy's one parameter: the whole URL, its own query included.
    const asked = new URL(images[0].getAttribute("src")!, "http://localhost");
    expect([...asked.searchParams.keys()]).toEqual(["url"]);
    expect(asked.searchParams.get("url")).toBe(azure);
  });

  it("draws every other image as written", () => {
    const others = [
      "https://example.com/pictures/chart.png",
      "images/diagram.png",
      "/staged_image/abc123",
      "http://dev.azure.com/acme/_apis/wit/attachments/0a1b",
      "https://jira.example.com/rest/api/2/attachment/7",
    ];
    const text = draw(others.map((src, index) => `![Picture ${index}](${src})`).join("\n\n"));

    expect([...text.querySelectorAll("img")].map((image) => image.getAttribute("src"))).toEqual(
      others,
    );
  });

  it("draws a tracker's image from the proxy also when the caller draws its links (Help)", () => {
    function Plain({ href, children }: ComponentProps<"a">) {
      return <a href={href}>{children}</a>;
    }
    const jira = "https://acme.atlassian.net/rest/api/3/attachment/content/7";
    const text = draw(`[Guide](guide.md) ![Shot](${jira})`, { components: { a: Plain } });

    expect(text.querySelector("img")).toHaveAttribute(
      "src",
      `/api/work-item-images/attachment?url=${encodeURIComponent(jira)}`,
    );
  });

  it("is the caller's element, and draws what the caller draws otherwise", () => {
    function Plain({ href, children }: ComponentProps<"a">) {
      return (
        <a href={href} data-own="">
          {children}
        </a>
      );
    }
    const text = draw("[Guide](guide.md)", {
      as: "article",
      "aria-label": "Guide",
      components: { a: Plain },
    });

    expect(text.tagName).toBe("ARTICLE");
    expect(text).toHaveAccessibleName("Guide");
    const link = within(text).getByRole("link", { name: "Guide" });
    expect(link).toHaveAttribute("data-own");
    expect(link).not.toHaveAttribute("target");
  });
});
