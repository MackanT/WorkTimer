/**
 * Settings › Work items › Form defaults (spec next-ui-build-8 D15, D2, D10;
 * decision 57's Q1, Q15; ticket 16; the mockup's "Build 8" card): what a new
 * work item starts with, per tracker and work-item type, as NiceGUI's
 * "Work-item form defaults" card keeps them. Both save through
 * src/work_item_settings.py, one tracker + type entry at a time, read fresh,
 * so each app shows what the other saved and two tabs saving different
 * entries both keep theirs.
 *
 * The card is a region its h3 title names from the first render on, while
 * GET /api/settings/work-items/form-defaults loads and when it cannot be had.
 * Without a tracker it says "No trackers configured yet.".
 *
 * - **Tracker** (the user's trackers, by name; the first at first, as
 *   NiceGUI's card) and **Work item type** ("All types", then the tracker's
 *   types root → leaf, as the API lists them).
 * - Then that tracker + type's defaults as stored: **State** (the type's
 *   states to pick, or anything typed), **Priority** (1 Critical … 4 Low),
 *   **Initial board column** (the type's columns, as the add form offers
 *   them; hidden on Jira, whose status is its column, and where the type has
 *   none: the task level, or a tracker not connected yet, unless one is
 *   stored), **Source** (config_ui.yml's list, or anything typed), **Contact
 *   person** (text) and **Branch name template** (trackers with branches).
 *   Each field can be left at "No default".
 * - **Save defaults** (PUT …/form-defaults) makes them the defaults of that
 *   tracker + type alone; the toast says "Defaults saved for <tracker>
 *   (<type>)", and the card takes the entry as the API saved it. A refusal
 *   is an error toast with the API's message, the edits kept. **Undo
 *   changes** puts the stored ones back. Both are disabled while nothing is
 *   changed (spaces around a value are no change), and the fields while a
 *   save runs. Another tracker or type shows its own stored defaults: edits
 *   not saved are dropped then (the mockup's).
 *
 * The choices come from the connected customers: while the trackers connect
 * (`state` "connecting") the card asks again every 2 s, and the types,
 * states and columns follow once they are ready.
 *
 * The fields wrap in a grid, three to a row on a desktop's section and one
 * a row, each the card's whole width, on a phone.
 */
import {
  Button,
  Combobox,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  Option,
  Select,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { PRIORITIES } from "../board/labels";
import { notify } from "../shell/notify";

type Settings = components["schemas"]["FormDefaultsSettings"];
type Tracker = components["schemas"]["FormDefaultsTracker"];
type Defaults = components["schemas"]["FormDefaults"];
type Save = components["schemas"]["SaveFormDefaults"];

/** GET /api/settings/work-items/form-defaults's query. */
const FORM_DEFAULTS_KEY = ["settings", "work-items", "form-defaults"] as const;

/** How often the card asks again while the trackers connect. */
export const CONNECTING_POLL_MS = 2_000;

/** All types' key: what a save names (src/tracker_defaults.py's ALL_TYPES). */
export const ALL_TYPES = "*";

export const TITLE = "Form defaults";
export const INTRO = "What a new work item starts with, per tracker and type.";
export const NO_TRACKERS = "No trackers configured yet.";
export const NO_DEFAULT = "No default";
export const SAVE = "Save defaults";
export const UNDO = "Undo changes";
export const NOT_SAVED = "Not saved yet.";
export const BRANCH_PLACEHOLDER = "{{type}}/{{id}}-{{title}}";
export const BRANCH_HELP = "Uses {{type}}, {{id}} and {{title}}.";

/** The longest value a field takes (models.MAX_FIELD_CHARS). */
const MAX_FIELD_CHARS = 255;

/** The toast once a save is done: "Defaults saved for Demo tracker (All types)". */
function savedText(tracker: string, type: string): string {
  return `Defaults saved for ${tracker} (${type})`;
}

/** The fields' texts; "" for no default. */
interface Values {
  state: string;
  priority: string;
  column: string;
  source: string;
  contact: string;
  branch: string;
}

/** What the user changed, on the tracker and type it was changed on. */
interface Draft {
  tracker: string;
  type: string;
  values: Values;
}

/** A stored entry as the fields' texts. */
function storedValues(defaults: Defaults): Values {
  return {
    state: defaults.state ?? "",
    priority: defaults.priority === null ? "" : String(defaults.priority),
    column: defaults.column ?? "",
    source: defaults.source ?? "",
    contact: defaults.contact_person ?? "",
    branch: defaults.branch_template ?? "",
  };
}

/** Whether the texts mean the same defaults: spaces around a value are none. */
function sameValues(a: Values, b: Values): boolean {
  return (Object.keys(a) as (keyof Values)[]).every((key) => a[key].trim() === b[key].trim());
}

function orNull(text: string): string | null {
  const trimmed = text.trim();
  return trimmed === "" ? null : trimmed;
}

/** The save's body: the tracker + type, each field's value or null. */
function saveBody(tracker: Tracker, type: string, values: Values): Save {
  return {
    tracker: tracker.tracker,
    type,
    state: orNull(values.state),
    priority: values.priority === "" ? null : Number(values.priority),
    column: tracker.board_column ? orNull(values.column) : null,
    source: orNull(values.source),
    contact_person: orNull(values.contact),
    branch_template: tracker.branches ? orNull(values.branch) : null,
  };
}

/** The settings with that tracker + type's defaults as saved. */
function withSaved(settings: Settings, tracker: string, type: string, saved: Defaults): Settings {
  return {
    ...settings,
    trackers: settings.trackers.map((one) =>
      one.tracker !== tracker
        ? one
        : {
            ...one,
            types: one.types.map((it) => (it.type === type ? { ...it, defaults: saved } : it)),
          },
    ),
  };
}

/** A failed save's toast; a signed-out tab's banner says it instead. */
function failed(error: unknown): void {
  if (error instanceof SignedOutError) return;
  notify(errorMessage(error), "error");
}

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  head: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  spinner: { justifyContent: "flex-start" },
  // Tracker and Work item type side by side; one under the other on a phone.
  pickers: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(240px, 100%), 1fr))",
    gap: "12px",
  },
  divider: {
    height: tokens.strokeWidthThin,
    backgroundColor: tokens.colorNeutralStroke2,
  },
  // Three to a row on a desktop's section, one on a phone.
  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(220px, 100%), 1fr))",
    gap: "12px",
  },
  field: { minWidth: 0 },
  // Each control the whole width of its field (Fluent's Combobox has a min-width of its own).
  control: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
  },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  footer: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "10px",
  },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
});

export function FormDefaultsCard() {
  const styles = useStyles();
  const headingId = useId();
  const settings = useQuery({
    queryKey: FORM_DEFAULTS_KEY,
    queryFn: ({ signal }) => api.get("/api/settings/work-items/form-defaults", { signal }),
    // The choices follow the trackers once they are connected.
    refetchInterval: (query) =>
      query.state.data?.state === "connecting" ? CONNECTING_POLL_MS : false,
  });

  let body;
  if (settings.isPending) {
    body = <Spinner size="small" label="Loading…" className={styles.spinner} />;
  } else if (!settings.data) {
    // A signed-out tab's banner says it instead.
    body =
      settings.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(settings.error)}</MessageBarBody>
        </MessageBar>
      );
  } else if (settings.data.trackers.length === 0) {
    body = <p className={styles.text}>{NO_TRACKERS}</p>;
  } else {
    body = <DefaultsForm settings={settings.data} />;
  }

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.head}>
        <h3 id={headingId} className={styles.heading}>
          {TITLE}
        </h3>
        <p className={styles.text}>{INTRO}</p>
      </div>
      {body}
    </section>
  );
}

/** The pickers, the chosen tracker + type's fields, and Save / Undo changes. */
function DefaultsForm({ settings }: { settings: Settings }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const [trackerName, setTrackerName] = useState(settings.trackers[0].tracker);
  const [typeKey, setTypeKey] = useState(ALL_TYPES);
  const [draft, setDraft] = useState<Draft | null>(null);

  // One gone meanwhile (a refetch): the first tracker; its first type is All types.
  const tracker =
    settings.trackers.find((one) => one.tracker === trackerName) ?? settings.trackers[0];
  const wtype = tracker.types.find((one) => one.type === typeKey) ?? tracker.types[0];
  const saved = storedValues(wtype.defaults);
  const values =
    draft !== null && draft.tracker === tracker.tracker && draft.type === wtype.type
      ? draft.values
      : saved;
  const changed = !sameValues(values, saved);

  const save = useMutation({
    mutationFn: ({ body }: { body: Save; label: string }) =>
      api.put("/api/settings/work-items/form-defaults", { body }),
    onSuccess: (answer, { body, label }) => {
      queryClient.setQueryData<Settings>(FORM_DEFAULTS_KEY, (old) =>
        old ? withSaved(old, body.tracker, body.type, answer) : old,
      );
      setDraft(null);
      notify(savedText(body.tracker, label), "success");
    },
    onError: failed,
  });
  const busy = save.isPending;

  const edit = (key: keyof Values, value: string) =>
    setDraft({ tracker: tracker.tracker, type: wtype.type, values: { ...values, [key]: value } });
  const onSave = () => {
    if (!changed || busy) return;
    save.mutate({ body: saveBody(tracker, wtype.type, values), label: wtype.label });
  };

  const columns = wtype.columns;
  // Where the type has columns to start in, or one is stored (kept, never dropped unseen).
  const showColumn = tracker.board_column && (columns.length > 0 || saved.column !== "");

  return (
    <>
      <div className={styles.pickers}>
        <Field className={styles.field} label={{ children: "Tracker", weight: "semibold" }}>
          <Select
            className={styles.control}
            value={tracker.tracker}
            disabled={busy}
            onChange={(_, data) => {
              setTrackerName(data.value);
              setTypeKey(ALL_TYPES);
              setDraft(null);
            }}
          >
            {settings.trackers.map((one) => (
              <option key={one.tracker} value={one.tracker}>
                {one.tracker}
              </option>
            ))}
          </Select>
        </Field>
        <Field className={styles.field} label={{ children: "Work item type", weight: "semibold" }}>
          <Select
            className={styles.control}
            value={wtype.type}
            disabled={busy}
            onChange={(_, data) => {
              setTypeKey(data.value);
              setDraft(null);
            }}
          >
            {tracker.types.map((one) => (
              <option key={one.type} value={one.type}>
                {one.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <div className={styles.divider} role="presentation" />
      <div className={styles.fields}>
        <FreeChoice
          label="State"
          value={values.state}
          options={wtype.states}
          disabled={busy}
          onChange={(value) => edit("state", value)}
        />
        <Choice
          label="Priority"
          value={values.priority}
          options={Object.entries(PRIORITIES).map(([n, { name }]) => [n, `${n} · ${name}`])}
          disabled={busy}
          onChange={(value) => edit("priority", value)}
        />
        {showColumn && (
          <Choice
            label="Initial board column"
            value={values.column}
            options={columns.map((column) => [column, column])}
            disabled={busy}
            onChange={(value) => edit("column", value)}
          />
        )}
        <FreeChoice
          label="Source"
          value={values.source}
          options={settings.sources}
          disabled={busy}
          onChange={(value) => edit("source", value)}
        />
        <Field className={styles.field} label={{ children: "Contact person", weight: "semibold" }}>
          <Input
            className={styles.control}
            value={values.contact}
            placeholder={NO_DEFAULT}
            maxLength={MAX_FIELD_CHARS}
            disabled={busy}
            onChange={(_, data) => edit("contact", data.value)}
          />
        </Field>
        {tracker.branches && (
          <Field
            className={styles.field}
            label={{ children: "Branch name template", weight: "semibold" }}
            hint={{ children: BRANCH_HELP, className: styles.help }}
          >
            <Input
              className={styles.control}
              value={values.branch}
              placeholder={BRANCH_PLACEHOLDER}
              maxLength={MAX_FIELD_CHARS}
              disabled={busy}
              onChange={(_, data) => edit("branch", data.value)}
            />
          </Field>
        )}
      </div>
      <div className={styles.footer}>
        <Button appearance="primary" disabled={!changed || busy} onClick={onSave}>
          {SAVE}
        </Button>
        <Button disabled={!changed || busy} onClick={() => setDraft(null)}>
          {UNDO}
        </Button>
        {changed && <span className={styles.note}>{NOT_SAVED}</span>}
      </div>
    </>
  );
}

interface ChoiceProps {
  label: string;
  value: string;
  /** [value, text], in order, after "No default". */
  options: readonly (readonly [string, string])[];
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A select: "No default", then its options (and a stored value it lacks, kept). */
function Choice({ label, value, options, disabled, onChange }: ChoiceProps) {
  const styles = useStyles();
  const offered = value === "" || options.some(([option]) => option === value);
  return (
    <Field className={styles.field} label={{ children: label, weight: "semibold" }}>
      <Select
        className={styles.control}
        value={value}
        disabled={disabled}
        onChange={(_, data) => onChange(data.value)}
      >
        <option value="">{NO_DEFAULT}</option>
        {options.map(([option, text]) => (
          <option key={option} value={option}>
            {text}
          </option>
        ))}
        {!offered && <option value={value}>{value}</option>}
      </Select>
    </Field>
  );
}

interface FreeChoiceProps {
  label: string;
  value: string;
  /** What it offers after "No default"; anything else can be typed. */
  options: readonly string[];
  disabled: boolean;
  onChange: (value: string) => void;
}

/** A text with choices to pick from, or anything typed (State, Source). */
function FreeChoice({ label, value, options, disabled, onChange }: FreeChoiceProps) {
  const styles = useStyles();
  const listed = [...new Set(options.filter((option) => option !== ""))];
  // No default for no value, else the option typed or picked.
  const chosen = value === "" ? [""] : listed.filter((one) => one === value);
  return (
    <Field className={styles.field} label={{ children: label, weight: "semibold" }}>
      <Combobox
        freeform
        className={styles.control}
        value={value}
        selectedOptions={chosen}
        placeholder={NO_DEFAULT}
        maxLength={MAX_FIELD_CHARS}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        // Typing past an option picked clears Fluent's selection (no value): the text typed holds.
        onOptionSelect={(_, data) => {
          if (data.optionValue !== undefined) onChange(data.optionValue);
        }}
      >
        <Option value="" text={NO_DEFAULT}>
          {NO_DEFAULT}
        </Option>
        {listed.map((option) => (
          <Option key={option} value={option}>
            {option}
          </Option>
        ))}
      </Combobox>
    </Field>
  );
}
