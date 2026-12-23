/**
 * Settings › General (spec next-ui-build-5 D1, D5, D6, D11; decision 54; the
 * mockup): three cards under the title and description SettingsPage.tsx
 * shows, from GET /api/settings/general.
 *
 * - **Time zone:** a select of the zones the user can pick, saved the moment
 *   one is picked (PUT /api/settings/timezone, a toast "Time zone saved:
 *   <zone>"), with the time there now. The API reads the zone on every
 *   request, so every page's dates follow it at once: the other queries are
 *   refreshed.
 * - **Time and targets:** Target hours per day, Target % and Warn after, each
 *   with its unit and help line. A value outside its bounds turns that line
 *   into "Enter a number from 0 to N." and disables Save; Save and Undo
 *   changes are disabled while nothing is changed, by what the fields mean
 *   ("8.0" over a saved 8 changes nothing). Save sends all three (PUT
 *   /api/settings/time) and refreshes the other queries: Reports and the
 *   running timers' warnings use the new values at once. Billing rounding
 *   stays in the old Settings, which its note links to.
 * - **Accent colour:** the seven accents (theme.ts), the selected one ringed
 *   and ticked, each saved the moment it is picked (PUT
 *   /api/settings/accent). /api/me's cache takes the answer's accent, so
 *   App.tsx's theme, and with it the whole app, changes colour at once. A
 *   preview shows a button, a link, a ticked box and a selected tab in it.
 *
 * Every write answers the general settings, which this card and /api/me's
 * cache take over. Saves of one kind run one after another, so the last pick
 * is the one that stays.
 */
import {
  Button,
  Checkbox,
  createFocusOutlineStyle,
  Field,
  Input,
  Link,
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Select,
  Spinner,
  Tab,
  TabList,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { ACCENTS, accentOf, slate, type Accent } from "../theme";
import { useNow } from "../timers/useTimers";

type General = components["schemas"]["GeneralSettings"];
type Me = components["schemas"]["Me"];
type SaveTime = components["schemas"]["SaveTimeSettings"];

/** GET /api/settings/general's query. */
const GENERAL_KEY = ["settings", "general"] as const;

export const TIMEZONE_TITLE = "Time zone";
export const TIMEZONE_LABEL = "Your time zone";
export const TIME_TITLE = "Time and targets";
export const ACCENT_TITLE = "Accent colour";

export const ACCENT_NOTE =
  "Buttons, selected items, focus rings and links. Customer colours and the charts keep " +
  "their own. Saved for you, on every device, as soon as you pick one.";
export const ROUNDING_NOTE =
  "Billing rounding stays in the old Settings for now: only the old Reports uses it.";
export const OPEN_OLD_SETTINGS = "Open the old Settings";
/** NiceGUI's Settings on its Data tab, where the billing rounding is (src/pages/settings.py). */
export const OLD_DATA_SETTINGS = "/settings?tab=data";

export const UNDO = "Undo changes";
export const SAVE = "Save";
export const TIME_SAVED = "Saved. Reports use the new targets at once.";

/** The toast once a zone is saved: "Time zone saved: Europe/Stockholm". */
function zoneSaved(zone: string): string {
  return `Time zone saved: ${zone}`;
}

/** The toast once an accent is saved: "Accent colour: Violet. Saved for you." */
function accentSaved(accent: Accent): string {
  return `Accent colour: ${accentOf(accent).name}. Saved for you.`;
}

/** What a field outside its bounds says instead of its help. */
function outOfBounds(max: number): string {
  return `Enter a number from 0 to ${max}.`;
}

type TimeKey = keyof SaveTime;

interface TimeField {
  key: TimeKey;
  label: string;
  unit: string;
  /** The API's bound (D1); 0 is the least. */
  max: number;
  help: string;
}

/** The three time settings, as the mockup has them. */
const TIME_FIELDS: readonly TimeField[] = [
  {
    key: "target_hours_per_day",
    label: "Target hours per day",
    unit: "h",
    max: 24,
    help: "Your working day, for the target. 0 means no target.",
  },
  {
    key: "target_percent",
    label: "Target %",
    unit: "%",
    max: 1000,
    help: "Used when the customers you look at have no expected work %. 0 means no target.",
  },
  {
    key: "long_timer_hours",
    label: "Warn after",
    unit: "h",
    max: 24,
    help: "A timer running longer than this gets a warning. 0 turns it off.",
  },
];

type TimeTexts = Record<TimeKey, string>;

/**
 * A typed number: digits with a decimal point or comma ("7.5", "7,5"),
 * spaces around it allowed; null for anything else, an empty field too.
 */
function parseNumber(text: string): number | null {
  const trimmed = text.trim();
  if (!/^(\d+([.,]\d*)?|[.,]\d+)$/.test(trimmed)) return null;
  return Number(trimmed.replace(",", "."));
}

/** The field's text for a value: 8 → "8", 7.5 → "7.5". */
function numberText(value: number): string {
  return String(value);
}

/** The value a field's text holds, or null when it is not a number within 0 and `max`. */
function fieldValue(text: string, max: number): number | null {
  const value = parseNumber(text);
  return value !== null && value >= 0 && value <= max ? value : null;
}

/**
 * Whether a field's text means other than its saved value: "8.0" or "08"
 * over a saved 8 is no change. A text that is no number (empty, "lots") is
 * one, so its error shows with Undo changes on, as any other change's would.
 */
function fieldChanged(text: string, saved: number): boolean {
  const value = parseNumber(text);
  return value === null || value !== saved;
}

/**
 * "15:42 on Wednesday 23 December": the time and day at `instant` (ms) in
 * `zone`; null for a zone this browser does not know.
 */
function zoneNow(zone: string, instant: number): string | null {
  let parts: Record<string, string>;
  try {
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "long",
      day: "numeric",
      month: "long",
    });
    parts = Object.fromEntries(
      format.formatToParts(new Date(instant)).map((part) => [part.type, part.value]),
    );
  } catch {
    return null;
  }
  return `${parts.hour}:${parts.minute} on ${parts.weekday} ${parts.day} ${parts.month}`;
}

/** Whether `key` is a query a save's answer sets itself, or one no setting changes. */
function keptAfterSave(key: readonly unknown[]): boolean {
  if (key[0] === "settings" && key[1] === "general") return true;
  return key[0] === "me" || key[0] === "update";
}

/**
 * A save's answer taken over: the general settings, and /api/me's copy of
 * the zone, the long-timer limit and the accent (the theme). With `refresh`,
 * every other query is refreshed, as the zone and the targets change what
 * they answer (dates, report targets, timers' warnings).
 */
function takeAnswer(queryClient: QueryClient, answer: General, refresh: boolean): void {
  queryClient.setQueryData<General>(GENERAL_KEY, answer);
  queryClient.setQueryData<Me>(["me"], (me) =>
    me
      ? {
          ...me,
          timezone: answer.timezone,
          long_timer_hours: answer.long_timer_hours,
          accent: answer.accent,
        }
      : me,
  );
  if (refresh) {
    void queryClient.invalidateQueries({ predicate: (query) => !keptAfterSave(query.queryKey) });
  }
}

/** A failed save's toast; a signed-out tab's banner says it instead. */
function failed(error: unknown): void {
  if (error instanceof SignedOutError) return;
  notify(errorMessage(error), "error");
}

const useStyles = makeStyles({
  cards: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
    minWidth: 0,
  },
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  timeCard: { gap: "14px" },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  zone: { width: "280px", maxWidth: "100%" },

  fields: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(min(200px, 100%), 1fr))",
    gap: "16px 20px",
  },
  field: { minWidth: 0 },
  numberRow: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
  },
  number: { width: "96px" },
  unit: { color: tokens.colorNeutralForeground3 },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  footer: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "10px 12px",
    paddingTop: "12px",
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  note: {
    flex: "1 1 280px",
    minWidth: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  noteLink: {
    fontSize: "inherit",
    fontWeight: tokens.fontWeightSemibold,
    textDecorationLine: "underline",
    textUnderlineOffset: "2px",
  },

  swatches: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px 10px",
  },
  swatch: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: "6px",
    width: "64px",
    padding: "4px 0",
    border: "none",
    borderRadius: "6px",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightRegular,
    cursor: "pointer",
    ":hover": { color: tokens.colorNeutralForeground1 },
    ...createFocusOutlineStyle(),
  },
  swatchSelected: {
    color: "#f8fafc",
    fontWeight: tokens.fontWeightSemibold,
  },
  dot: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "40px",
    height: "40px",
    borderRadius: "20px",
    color: slate[900],
  },
  // The mockup's ring: the card's slate, then a light one around it.
  dotSelected: { boxShadow: `0 0 0 2px ${slate[800]}, 0 0 0 4px ${slate[100]}` },

  preview: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "12px 20px",
    padding: "12px 14px",
    backgroundColor: tokens.colorNeutralBackground2,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: "6px",
  },
  previewLabel: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  previewLink: {
    fontWeight: tokens.fontWeightSemibold,
    textDecorationLine: "underline",
    textUnderlineOffset: "2px",
  },
});

export function GeneralSection() {
  const general = useQuery({
    queryKey: GENERAL_KEY,
    queryFn: ({ signal }) => api.get("/api/settings/general", { signal }),
  });
  const styles = useStyles();

  if (general.isPending) return <Spinner label="Loading…" />;
  if (!general.data) {
    // A signed-out tab's banner says it instead.
    if (general.error instanceof SignedOutError) return null;
    return (
      <MessageBar intent="error">
        <MessageBarBody>{errorMessage(general.error)}</MessageBarBody>
      </MessageBar>
    );
  }
  return (
    <div className={styles.cards}>
      <TimeZoneCard general={general.data} />
      <TimeCard general={general.data} />
      <AccentCard general={general.data} />
    </div>
  );
}

/** A card: a section named by its h3. */
function Card({
  title,
  className,
  children,
}: {
  title: string;
  className?: string;
  children: ReactNode;
}) {
  const styles = useStyles();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={mergeClasses(styles.card, className)}>
      <h3 id={headingId} className={styles.heading}>
        {title}
      </h3>
      {children}
    </section>
  );
}

// ── Time zone ───────────────────────────────────────────────────────────────

function TimeZoneCard({ general }: { general: General }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const save = useMutation({
    // One at a time, in the order picked: the last pick stays.
    scope: { id: "settings-timezone" },
    mutationFn: (timezone: string) => api.put("/api/settings/timezone", { body: { timezone } }),
    onSuccess: (answer) => {
      takeAnswer(queryClient, answer, true);
      notify(zoneSaved(answer.timezone), "success");
    },
    onError: failed,
  });
  // The pick on its way shows at once; a refused one goes back to the saved zone.
  const zone = save.isPending && save.variables !== undefined ? save.variables : general.timezone;
  const zones = general.timezones.includes(zone) ? general.timezones : [zone, ...general.timezones];

  return (
    <Card title={TIMEZONE_TITLE}>
      <Field label={{ children: TIMEZONE_LABEL, weight: "semibold" }}>
        <Select
          className={styles.zone}
          value={zone}
          onChange={(_, data) => {
            if (data.value !== zone) save.mutate(data.value);
          }}
        >
          {zones.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </Select>
      </Field>
      <p className={styles.text}>
        Your days, weeks, reports and exports follow it. <ZoneNow zone={zone} />
        Saved as soon as you pick one.
      </p>
    </Card>
  );
}

/** "There it's 15:42 on Wednesday 23 December. ", ticking; nothing for a zone this browser lacks. */
function ZoneNow({ zone }: { zone: string }) {
  const now = useNow();
  const text = zoneNow(zone, now * 1000);
  if (text === null) return null;
  return <span data-zone-now="">{`There it's ${text}. `}</span>;
}

// ── Time and targets ────────────────────────────────────────────────────────

/** The saved settings as the fields' texts. */
function savedTexts(general: General): TimeTexts {
  return {
    target_hours_per_day: numberText(general.target_hours_per_day),
    target_percent: numberText(general.target_percent),
    long_timer_hours: numberText(general.long_timer_hours),
  };
}

function TimeCard({ general }: { general: General }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  // What the user typed; null while they have changed nothing, so the fields
  // follow the saved settings (another tab's save, a refetch).
  const [draft, setDraft] = useState<TimeTexts | null>(null);
  const saved = savedTexts(general);
  const texts = draft ?? saved;
  const changed = TIME_FIELDS.some((field) => fieldChanged(texts[field.key], general[field.key]));
  const values = TIME_FIELDS.map((field) => fieldValue(texts[field.key], field.max));
  const valid = values.every((value) => value !== null);

  const save = useMutation({
    mutationFn: (body: SaveTime) => api.put("/api/settings/time", { body }),
    onSuccess: (answer) => {
      takeAnswer(queryClient, answer, true);
      setDraft(null);
      notify(TIME_SAVED, "success");
    },
    onError: failed,
  });
  const busy = save.isPending;

  const onSave = () => {
    if (!changed || !valid || busy) return;
    const [target_hours_per_day, target_percent, long_timer_hours] = values as number[];
    save.mutate({ target_hours_per_day, target_percent, long_timer_hours });
  };

  return (
    <Card title={TIME_TITLE} className={styles.timeCard}>
      <div className={styles.fields}>
        {TIME_FIELDS.map((field, index) => {
          const bad = values[index] === null;
          return (
            <Field
              key={field.key}
              className={styles.field}
              label={{ children: field.label, weight: "semibold" }}
              validationState={bad ? "error" : "none"}
              validationMessage={bad ? outOfBounds(field.max) : undefined}
              validationMessageIcon={null}
              hint={bad ? undefined : { children: field.help, className: styles.help }}
            >
              {/* The Input takes the field's label, help and state from the Field itself. */}
              <div className={styles.numberRow}>
                <Input
                  className={styles.number}
                  inputMode="decimal"
                  value={texts[field.key]}
                  disabled={busy}
                  onChange={(_, data) => setDraft({ ...texts, [field.key]: data.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") onSave();
                  }}
                />
                <span className={styles.unit}>{field.unit}</span>
              </div>
            </Field>
          );
        })}
      </div>
      <div className={styles.footer}>
        <span className={styles.note}>
          {ROUNDING_NOTE} {/* A NiceGUI page: a plain link, so the browser loads it. */}
          <Link href={OLD_DATA_SETTINGS} className={styles.noteLink}>
            {OPEN_OLD_SETTINGS}
          </Link>
        </span>
        <Button disabled={!changed || busy} onClick={() => setDraft(null)}>
          {UNDO}
        </Button>
        <Button appearance="primary" disabled={!changed || !valid || busy} onClick={onSave}>
          {SAVE}
        </Button>
      </div>
    </Card>
  );
}

// ── Accent colour ───────────────────────────────────────────────────────────

function AccentCard({ general }: { general: General }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const save = useMutation({
    // One at a time, in the order picked: the last pick stays.
    scope: { id: "settings-accent" },
    mutationFn: (accent: Accent) => api.put("/api/settings/accent", { body: { accent } }),
    onSuccess: (answer) => {
      takeAnswer(queryClient, answer, false);
      notify(accentSaved(answer.accent), "success");
    },
    onError: failed,
  });
  // The pick on its way is ringed at once; the app recolours when it is saved.
  const selected = save.isPending && save.variables !== undefined ? save.variables : general.accent;

  return (
    <Card title={ACCENT_TITLE}>
      <p className={styles.text}>{ACCENT_NOTE}</p>
      <div role="group" aria-label={ACCENT_TITLE} className={styles.swatches}>
        {ACCENTS.map((accent) => {
          const isSelected = accent.key === selected;
          return (
            <button
              key={accent.key}
              type="button"
              aria-pressed={isSelected}
              data-accent={accent.key}
              className={mergeClasses(styles.swatch, isSelected && styles.swatchSelected)}
              onClick={() => {
                if (!isSelected) save.mutate(accent.key);
              }}
            >
              <span
                className={mergeClasses(styles.dot, isSelected && styles.dotSelected)}
                style={{ backgroundColor: accent.ramp[100] }}
                aria-hidden="true"
              >
                {isSelected && <Icon name="check" size={20} strokeWidth={2.5} />}
              </span>
              {accent.name}
            </button>
          );
        })}
      </div>
      <Preview />
    </Card>
  );
}

/**
 * The accent on a button, a link, a ticked box and a selected tab: Fluent's
 * own, in the app's theme. A picture only: inert, so nothing in it can be
 * clicked or focused, and screen readers skip it.
 */
function Preview() {
  const styles = useStyles();
  return (
    <div className={styles.preview} inert data-preview="">
      <span className={styles.previewLabel}>Preview</span>
      <Button appearance="primary">{SAVE}</Button>
      <Link as="button" className={styles.previewLink}>
        A link
      </Link>
      <Checkbox checked label="Ticked" />
      <TabList selectedValue="selected" size="small">
        <Tab value="selected">Selected tab</Tab>
      </TabList>
    </div>
  );
}
