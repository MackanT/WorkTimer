import { describe, expect, it } from "vitest";
import {
  fillTemplate,
  syncTemplateField,
  syncTemplateText,
  templateHasField,
} from "./workItemTemplate";

const TODAY = "2026-12-31";

/** The shipped User Story template (config/config_ui.yml). */
const STORY =
  "**Received Date:** {{today}}\n" +
  "**Source:** {{source}}\n" +
  "**Contact:** {{contact_person}}\n" +
  "\n" +
  "## Problem\n" +
  "\n" +
  "\n" +
  "## Solution\n";

// The template that broke NiceGUI's first (prefix/suffix) implementation
// (tests/test_description_templates.py): two placeholders on one line, an
// alias, and the same field on two lines.
const CRAZY =
  "**Received Date:** {{today}}\n" +
  "**Source:** HALLA {{source}} arst ntr {{contact}}\n" +
  "**Contact:** {{contact_person}}\n" +
  "\n" +
  "## Problem\n";

describe("fillTemplate", () => {
  it("fills {{today}}, {{source}} and {{contact_person}}", () => {
    const out = fillTemplate(STORY, { source: "Teams", contact_person: "Jane" }, TODAY);
    expect(out).toBe(
      "**Received Date:** 2026-12-31\n" +
        "**Source:** Teams\n" +
        "**Contact:** Jane\n" +
        "\n## Problem\n\n\n## Solution\n",
    );
  });

  it("reads {{contact}} as contact_person and {{date}} as today", () => {
    const out = fillTemplate("C: {{contact}}\nD: {{date}}", { contact_person: "Jane" }, TODAY);
    expect(out).toBe("C: Jane\nD: 2026-12-31");
  });

  it("takes spaces inside the braces", () => {
    expect(fillTemplate("S: {{ source }} on {{  today}}", { source: "Call" }, TODAY)).toBe(
      "S: Call on 2026-12-31",
    );
  });

  it("fills an empty or missing value with nothing, and leaves an unknown one as written", () => {
    const raw = "C: {{contact}}\nX: {{no_such_field}}";
    const out = fillTemplate(raw, { contact_person: null }, TODAY);
    expect(out).toBe("C: \nX: {{no_such_field}}");
  });

  it("fills the old single-brace forms, each of them", () => {
    const out = fillTemplate(
      "Date: {{today}} / {today}\nSrc: {{source}}\nOld: {source} and {source}",
      { source: "Email" },
      TODAY,
    );
    expect(out).toBe("Date: 2026-12-31 / 2026-12-31\nSrc: Email\nOld: Email and Email");
  });

  it("gives an empty template as nothing", () => {
    expect(fillTemplate("", { source: "Teams" }, TODAY)).toBe("");
  });
});

describe("templateHasField", () => {
  it("sees the fields by their aliases", () => {
    expect(templateHasField("x {{contact}} y", "contact_person")).toBe(true);
    expect(templateHasField("x {{ contact_person }}", "contact_person")).toBe(true);
    expect(templateHasField("x {{date}}", "today")).toBe(true);
    expect(templateHasField("x {{source}}", "source")).toBe(true);
    expect(templateHasField("x {{source}}", "contact_person")).toBe(false);
    expect(templateHasField("no placeholders", "source")).toBe(false);
    // The old single-brace form is no placeholder of the field's.
    expect(templateHasField("**Source:** {source}", "source")).toBe(false);
  });
});

describe("syncTemplateText", () => {
  it("writes the {{source}} line again when Source changes, the rest kept", () => {
    const text = fillTemplate(STORY, { source: "", contact_person: "" }, TODAY);
    const edited = text.replace("## Problem\n", "## Problem\nThe search is slow.\n");
    const out = syncTemplateText(edited, STORY, { source: "Email", contact_person: "" }, TODAY);
    expect(out).toBe(
      "**Received Date:** 2026-12-31\n" +
        "**Source:** Email\n" +
        "**Contact:** \n" +
        "\n## Problem\nThe search is slow.\n\n\n## Solution\n",
    );
  });

  it("follows lines with two placeholders, the aliases and a field on two lines", () => {
    let text = fillTemplate(CRAZY, { source: "", contact_person: "" }, TODAY);
    expect(text).toContain("**Source:** HALLA  arst ntr \n");

    text = syncTemplateText(text, CRAZY, { source: "Email", contact_person: "" }, TODAY);
    expect(text).toContain("**Source:** HALLA Email arst ntr \n");

    // Then a contact: both its lines follow, the source stays.
    text = syncTemplateText(text, CRAZY, { source: "Email", contact_person: "Jane" }, TODAY);
    expect(text).toContain("**Source:** HALLA Email arst ntr Jane\n");
    expect(text).toContain("**Contact:** Jane\n");
    expect(text).toContain("## Problem");
  });

  it("finds a line the user moved, and one in a template with its own labels", () => {
    const raw = "# Head\n**Ursprung:** {{source}} (given)\nBody";
    const text = fillTemplate(raw, { source: "Teams" }, TODAY);
    const moved = "Body\nMore\n**Ursprung:** Teams (given)";
    expect(syncTemplateText(text, raw, { source: "Email" }, TODAY)).toBe(
      "# Head\n**Ursprung:** Email (given)\nBody",
    );
    expect(syncTemplateText(moved, raw, { source: "Email" }, TODAY)).toBe(
      "Body\nMore\n**Ursprung:** Email (given)",
    );
  });

  it("writes {{today}} lines again with today", () => {
    const raw = "**Received Date:** {{today}}\n**Source:** {{source}}";
    const out = syncTemplateText(
      "**Received Date:** 2026-12-01\n**Source:** Teams",
      raw,
      { source: "Call" },
      TODAY,
    );
    expect(out).toBe("**Received Date:** 2026-12-31\n**Source:** Call");
  });

  it("leaves a line of placeholders only, and a line the user deleted, alone", () => {
    const raw = "{{source}}\n**Src:** {{source}}";
    const text = fillTemplate(raw, { source: "A" }, TODAY);
    expect(syncTemplateText(text, raw, { source: "B" }, TODAY)).toBe("A\n**Src:** B");
    expect(syncTemplateText("only this line", raw, { source: "C" }, TODAY)).toBe("only this line");
  });

  it("takes letters that mean something in a pattern literally", () => {
    const raw = "(Source) [x] a.b*: {{source}} $1";
    const text = fillTemplate(raw, { source: "Teams" }, TODAY);
    expect(syncTemplateText(text, raw, { source: "Email" }, TODAY)).toBe(
      "(Source) [x] a.b*: Email $1",
    );
    // Not one that only looks like it.
    expect(syncTemplateText("(Source) [x] aXb*: Teams $1", raw, { source: "Email" }, TODAY)).toBe(
      "(Source) [x] aXb*: Teams $1",
    );
  });

  it("changes nothing for a template without placeholders", () => {
    expect(syncTemplateText("## Goal\nMine", "## Goal\n", { source: "Teams" }, TODAY)).toBe(
      "## Goal\nMine",
    );
  });
});

describe("syncTemplateField", () => {
  it("writes the placeholder lines again when the template has the field's", () => {
    const text = fillTemplate(STORY, { source: "Teams", contact_person: "" }, TODAY);
    const out = syncTemplateField(
      text,
      STORY,
      "contact_person",
      { source: "Teams", contact_person: "Jane" },
      TODAY,
    );
    expect(out).toContain("**Source:** Teams\n**Contact:** Jane\n");
  });

  it("finds {{contact}} as the contact person's", () => {
    const raw = "Asked by {{contact}}.";
    const text = fillTemplate(raw, { contact_person: "" }, TODAY);
    expect(syncTemplateField(text, raw, "contact_person", { contact_person: "Jane" }, TODAY)).toBe(
      "Asked by Jane.",
    );
  });

  it("writes the old **Source:** line for a template without {{source}}", () => {
    const raw = "## Problem\n**Source:**\n**Contact:**\n";
    const text = "Notes\n**Source:** Teams\n**Contact:** Jane\n**Source:** again";
    expect(syncTemplateField(text, raw, "source", { source: "Email" }, TODAY)).toBe(
      "Notes\n**Source:** Email\n**Contact:** Jane\n**Source:** again",
    );
  });

  it("writes the old **Contact:** line for a template without the contact's placeholder", () => {
    const raw = "**Source:** {{source}}\n**Contact:**";
    const text = "**Source:** Teams\n**Contact:** Jane";
    const values = { source: "Teams", contact_person: "" };
    expect(syncTemplateField(text, raw, "contact_person", values, TODAY)).toBe(
      "**Source:** Teams\n**Contact:** ",
    );
  });

  it("changes nothing without the old label line", () => {
    expect(syncTemplateField("## Goal\nMine", "", "source", { source: "Email" }, TODAY)).toBe(
      "## Goal\nMine",
    );
  });
});
