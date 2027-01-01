/**
 * A new work item's description template, kept in step with the add form
 * (spec next-ui-build-8 D11, ticket 11): a port of NiceGUI's
 * helpers.fill_template, template_has_field and sync_template_text, and of
 * setup_template_handling's rule for a Source or Contact person change, so
 * both apps fill and follow a template alike.
 *
 * - **Placeholders:** `{{name}}` (spaces inside the braces allowed), read by
 *   their aliases: `{{contact}}` is `{{contact_person}}`, `{{date}}` is
 *   `{{today}}`. `{{today}}` is always given (the date in the user's zone, GET
 *   /api/work-items/new's `today`); the form gives `source` and
 *   `contact_person`. A placeholder nothing gives stays as written, so a typo
 *   shows. The old single-brace forms (`{today}`, `{source}`) are filled too.
 * - **Following the dropdowns** (syncTemplateText): each line of the raw
 *   template with a placeholder is found in the text by its literal parts
 *   (each placeholder matching anything on the line, so lines can be moved
 *   and several placeholders share one), and written again with the values
 *   now. A line that is only placeholders can't be found once filled, and is
 *   left alone.
 * - **A template without the field's placeholder** (syncTemplateField): the
 *   old convention, the first line holding `**Source:**` or `**Contact:**`
 *   becomes that label and the value.
 */

/** A `{{placeholder}}`, its name captured: helpers._TEMPLATE_PLACEHOLDER_RE. */
const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/;
const PLACEHOLDERS = new RegExp(PLACEHOLDER.source, "g");

/** The friendlier names, by the field they fill from (helpers._TEMPLATE_ALIASES). */
const ALIASES: Readonly<Record<string, string>> = { contact: "contact_person", date: "today" };

/** The form's fields a template follows: Source and Contact person. */
export type TemplateField = "source" | "contact_person";

/** What the placeholders are filled with, by field; none or null fills "". */
export type TemplateValues = Readonly<Record<string, string | null | undefined>>;

/** The old templates' label lines, by the field they follow. */
const LEGACY_LABELS: Readonly<Record<TemplateField, string>> = {
  source: "**Source:**",
  contact_person: "**Contact:**",
};

/** The field a placeholder name fills from. */
function canonical(name: string): string {
  return ALIASES[name] ?? name;
}

/** `text` as a regular expression that matches it literally (Python's re.escape). */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * `template` with its placeholders filled from `values`, `{{today}}` (and
 * `{today}`) with `today`; one nothing gives stays as written.
 */
export function fillTemplate(template: string, values: TemplateValues, today: string): string {
  const filled = new Map<string, string>([["today", today]]);
  for (const [name, value] of Object.entries(values)) filled.set(name, value ?? "");
  let out = (template ?? "").replace(
    PLACEHOLDERS,
    (whole, name: string) => filled.get(canonical(name)) ?? whole,
  );
  // The legacy single-brace forms, every one of them.
  for (const [name, value] of filled) out = out.split(`{${name}}`).join(value);
  return out;
}

/** Whether `template` has a placeholder that fills from `field`, aliases included. */
export function templateHasField(template: string, field: string): boolean {
  for (const match of (template ?? "").matchAll(PLACEHOLDERS)) {
    if (canonical(match[1]) === field) return true;
  }
  return false;
}

/**
 * `text` with each of the raw template's placeholder lines written again
 * from `values` and `today`, wherever it is in the text.
 */
export function syncTemplateText(
  text: string,
  rawTemplate: string,
  values: TemplateValues,
  today: string,
): string {
  let out = text ?? "";
  for (const rawLine of (rawTemplate ?? "").split(/\r\n|\r|\n/)) {
    if (!PLACEHOLDER.test(rawLine)) continue;
    // A capturing group's split interleaves [literal, name, literal, …].
    const literals = rawLine.split(PLACEHOLDER).filter((_, at) => at % 2 === 0);
    // Nothing to find it by.
    if (!literals.some((literal) => literal.trim() !== "")) continue;
    const line = new RegExp(`^${literals.map(escapeRegExp).join(".*")}$`, "m");
    const found = line.exec(out);
    if (found === null) continue;
    const end = found.index + found[0].length;
    out = out.slice(0, found.index) + fillTemplate(rawLine, values, today) + out.slice(end);
  }
  return out;
}

/**
 * `text` after `field` changed to its value in `values`: its placeholder
 * lines written again from the raw template, or, for a template without
 * the field's placeholder, the old label line (`**Source:** <value>`).
 */
export function syncTemplateField(
  text: string,
  rawTemplate: string,
  field: TemplateField,
  values: TemplateValues,
  today: string,
): string {
  if (templateHasField(rawTemplate, field)) {
    return syncTemplateText(text, rawTemplate, values, today);
  }
  const label = LEGACY_LABELS[field];
  const lines = (text ?? "").split("\n");
  const at = lines.findIndex((line) => line.includes(label));
  if (at === -1) return text ?? "";
  lines[at] = `${label} ${values[field] ?? ""}`;
  return lines.join("\n");
}
