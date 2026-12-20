/**
 * The stop dialog's tracker section (spec next-ui-build-1, ticket 08; the
 * mockup's variant B), shown when the timer's customer has a connected
 * tracker: what GET /api/tracker/options answers, as the NiceGUI dialog lists
 * it. A customer with several tracker projects gets "Tracker project" first;
 * "Tracker-ID" is a searchable list of the open work items, the project's
 * default item and its subtree first (marked ★), then newest first, the
 * default item chosen; "Store to tracker" posts the comment to the chosen item
 * when the entry is saved, as its hint says: off and disabled while no item is
 * chosen, on from the start only when the server preselected one. While the
 * user's first sync with the tracker runs, the list holds what was cached
 * before it and says so.
 *
 * The section shows the choice its form keeps, made with useTracker
 * (frontend/src/timers/useTracker.ts) by the stop dialog and by the entry form
 * (spec next-ui-build-2, tickets 06 and 07): the options, the work item chosen
 * and the switch.
 */
import {
  Combobox,
  Field,
  makeStyles,
  Option,
  Select,
  Switch,
  tokens,
} from "@fluentui/react-components";
import { useState } from "react";
import type { components } from "../api/schema";

export type TrackerOptions = components["schemas"]["TrackerOptions"];
export type TrackerItem = components["schemas"]["TrackerItem"];

export const STORE_LABEL = "Store to tracker";
export const STORE_HINT = "Posts the comment to the work item when you save.";
export const SYNCING_HINT = "Syncing with the tracker: newer items show when it is done";
export const NO_ITEMS_HINT = "No open work items";
export const SEARCH_PLACEHOLDER = "Search by number or title";

/** The dialog's tracker choice and what changes it. */
export interface Tracker {
  /** The section's options: undefined while they load, and when the customer has no tracker. */
  options: TrackerOptions | undefined;
  /** The tracker project shown (the select's value). */
  project: string | null;
  /** The Tracker-ID chosen: the work item the entry is for. */
  workItemId: number | null;
  /** "Store to tracker": post the comment to the work item. Never on without one. */
  store: boolean;
  setProject: (project: string) => void;
  pick: (workItemId: number | null) => void;
  setStore: (store: boolean) => void;
}

const useStyles = makeStyles({
  section: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    padding: tokens.spacingHorizontalM,
    border: `1px solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  heading: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  combobox: { width: "100%", minWidth: 0 },
  listbox: { maxHeight: "min(320px, 50vh)" },
  store: { alignSelf: "flex-start", marginLeft: `calc(-1 * ${tokens.spacingHorizontalS})` },
});

/** The items whose label holds every word typed, case ignored: "story 103", "summary". */
function matching(items: TrackerItem[], query: string): TrackerItem[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((item) => {
    const label = item.label.toLowerCase();
    return words.every((word) => label.includes(word));
  });
}

export interface TrackerSectionProps {
  tracker: Tracker;
  /** While the dialog saves or deletes. */
  disabled?: boolean;
}

/** The section, or nothing while the customer has no connected tracker (or before it is known). */
export function TrackerSection({ tracker, disabled = false }: TrackerSectionProps) {
  const styles = useStyles();
  // What is typed into Tracker-ID; null shows the chosen item's label.
  const [query, setQuery] = useState<string | null>(null);
  const options = tracker.options;
  if (!options) return null;

  const items = options.items;
  const chosen = items.find((item) => item.id === tracker.workItemId);
  const shown = query === null ? items : matching(items, query);
  const hint = options.syncing ? SYNCING_HINT : items.length ? undefined : NO_ITEMS_HINT;
  const several = options.project !== null && options.projects.length > 1;

  return (
    <section className={styles.section} aria-label="Tracker">
      <div className={styles.heading} aria-hidden="true">
        Tracker
      </div>
      {several && (
        <Field label="Tracker project">
          <Select
            value={tracker.project ?? options.project ?? ""}
            disabled={disabled}
            onChange={(_, data) => tracker.setProject(data.value)}
          >
            {options.projects.map((project) => (
              <option key={project} value={project}>
                {project}
              </option>
            ))}
          </Select>
        </Field>
      )}
      <Field label="Tracker-ID" hint={hint}>
        <Combobox
          className={styles.combobox}
          listbox={{ className: styles.listbox }}
          placeholder={SEARCH_PLACEHOLDER}
          clearable
          disabled={disabled}
          value={query ?? chosen?.label ?? ""}
          selectedOptions={chosen ? [String(chosen.id)] : []}
          onChange={(event) => setQuery(event.target.value)}
          onOptionSelect={(_, data) => {
            setQuery(null);
            tracker.pick(data.optionValue ? Number(data.optionValue) : null);
          }}
          onOpenChange={(_, data) => {
            if (!data.open) setQuery(null);
          }}
        >
          {shown.map((item) => (
            <Option key={item.id} value={String(item.id)} text={item.label}>
              {item.recommended ? `★ ${item.label}` : item.label}
            </Option>
          ))}
        </Combobox>
      </Field>
      <Field hint={STORE_HINT}>
        <Switch
          className={styles.store}
          label={STORE_LABEL}
          checked={tracker.store && tracker.workItemId !== null}
          disabled={disabled || tracker.workItemId === null}
          onChange={(_, data) => tracker.setStore(data.checked)}
        />
      </Field>
    </section>
  );
}
