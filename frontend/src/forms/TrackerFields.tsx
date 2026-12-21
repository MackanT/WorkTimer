/**
 * The customer form's TRACKER section (spec next-ui-build-2, ticket 04;
 * decision 31; the mockup's Drawer mode): a box that folds away, folded when
 * the customer has no tracker, its header saying what is chosen ("None", or
 * "DevOps · Board · Web · +2").
 *
 * Inside: Tracker, None or one of the user's trackers ("<type> · <name>");
 * with one, Tracker project, a list of the tracker's projects that takes a
 * typed name too, and for Azure DevOps and the Demo tracker (which stands in
 * for it locally and in tests, B8) "More tracker projects" as chips, each
 * with ✕, and a field with Add. The list is GET /api/trackers/{name}/projects
 * (C7): the projects a ready connection lists, else those the user's
 * customers on the tracker use. It never waits for a connection (B18).
 *
 * Choosing another tracker starts its project and more projects afresh. The
 * section shows what the form holds (`value`) and tells it every change.
 *
 * Under the tracker choice, "Manage trackers" (after the mockup's link icon,
 * ticket 16) opens the Trackers drawer, and with no trackers at all the
 * section says so and offers "Add a tracker" instead of the choice (spec
 * next-ui-build-3, ticket 06; decision 39).
 */
import {
  Button,
  Combobox,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  Option,
  Select,
  tokens,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api } from "../api/client";
import type { components } from "../api/schema";
import { Icon } from "../shell/icons";

type Tracker = components["schemas"]["Tracker"];
type TrackerType = Tracker["type"];

export const PROJECT_HINT =
  "From your tracker connection when it is up, else the projects your customers use. " +
  "A typed name works too.";
export const PROJECT_PLACEHOLDER = "Pick or type a project";
export const MORE_PROJECTS = "More tracker projects";
export const ADD_PROJECT_LABEL = "Add a tracker project";
export const NO_TRACKER = "None";
export const MANAGE_TRACKERS = "Manage trackers";
export const ADD_A_TRACKER = "Add a tracker";
export const NO_TRACKERS = "No trackers yet. Add one to store time to Azure DevOps or Jira.";

/** How a tracker's type reads in its choice: "DevOps · Board". */
const TYPE_LABELS: Record<TrackerType, string> = { devops: "DevOps", jira: "Jira", demo: "Demo" };

/** The tracker part of the customer form. */
export interface TrackerValue {
  /** The tracker's name; null for none. */
  tracker: string | null;
  /** Its main tracker project as typed ("" for none). */
  project: string;
  /** The tracker projects linked beyond the main one (Azure DevOps and the Demo tracker). */
  extras: string[];
}

const useStyles = makeStyles({
  box: {
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  toggle: {
    width: "100%",
    minHeight: "42px",
    justifyContent: "flex-start",
    gap: "10px",
    padding: "0 10px 0 12px",
    fontWeight: tokens.fontWeightRegular,
  },
  heading: {
    flexShrink: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  summary: {
    flexGrow: 1,
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    textAlign: "start",
    color: tokens.colorNeutralForeground2,
  },
  chevron: { flexShrink: 0, transform: "rotate(90deg)" },
  chevronOpen: { transform: "rotate(-90deg)" },
  fields: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
    padding: "4px 12px 12px",
  },
  combobox: { width: "100%", minWidth: 0 },
  listbox: { maxHeight: "min(320px, 50vh)" },
  more: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    gap: "6px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  chip: {
    display: "flex",
    alignItems: "center",
    gap: "2px",
    height: "28px",
    padding: "0 2px 0 10px",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke1}`,
    borderRadius: "14px",
    fontSize: tokens.fontSizeBase200,
  },
  chipRemove: { minWidth: "24px", height: "24px", borderRadius: "12px" },
  add: { display: "flex", gap: tokens.spacingHorizontalS },
  addInput: { flexGrow: 1, minWidth: 0 },
  manage: {
    alignSelf: "flex-start",
    minWidth: 0,
    height: "30px",
    marginTop: "-4px",
    marginLeft: "-8px",
    padding: "0 8px",
    gap: "4px",
    color: tokens.colorBrandForeground1,
    fontWeight: tokens.fontWeightSemibold,
    ":hover": { color: tokens.colorBrandForeground2 },
    ":hover:active": { color: tokens.colorBrandForeground2 },
  },
  empty: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: "10px",
    color: tokens.colorNeutralForeground2,
  },
});

/** A tracker as the select names it: "<type> · <name>". */
function trackerLabel(tracker: Tracker): string {
  return `${TYPE_LABELS[tracker.type]} · ${tracker.name}`;
}

/** The projects that hold what is typed, case ignored; all of them for none or an exact name. */
function matching(projects: string[], typed: string): string[] {
  const text = typed.trim().toLowerCase();
  if (!text || projects.some((project) => project.toLowerCase() === text)) return projects;
  return projects.filter((project) => project.toLowerCase().includes(text));
}

export interface TrackerFieldsProps {
  value: TrackerValue;
  onChange: (value: TrackerValue) => void;
  /** The user's trackers (GET /api/trackers); undefined while they load. */
  trackers: Tracker[] | undefined;
  /** While the form saves. */
  disabled?: boolean;
  /** Starts open whatever is chosen (else folded away while there is no tracker). */
  defaultOpen?: boolean;
  /** "Manage trackers" under the tracker choice opens the Trackers drawer; none without it. */
  onManage?: () => void;
  /** With no trackers, "Add a tracker" opens Add tracker; none without it. */
  onAddTracker?: () => void;
}

export function TrackerFields({
  value,
  onChange,
  trackers,
  disabled = false,
  defaultOpen,
  onManage,
  onAddTracker,
}: TrackerFieldsProps) {
  const styles = useStyles();
  const fieldsId = useId();
  const listId = useId();
  // Folded away while there is no tracker; the reader opens and closes it.
  const [open, setOpen] = useState(defaultOpen ?? value.tracker !== null);
  const [adding, setAdding] = useState("");

  const chosen = trackers?.find((tracker) => tracker.name === value.tracker);
  // No tracker to choose: the section offers to add one instead.
  const noTrackers =
    onAddTracker !== undefined && trackers?.length === 0 && value.tracker === null;
  const linksMore = chosen?.type === "devops" || chosen?.type === "demo";
  const projects = useQuery({
    queryKey: ["tracker-projects", value.tracker],
    queryFn: ({ signal }) =>
      api.get("/api/trackers/{tracker_name}/projects", {
        path: { tracker_name: value.tracker ?? "" },
        signal,
      }),
    enabled: value.tracker !== null,
  });
  const offered = projects.data?.projects ?? [];
  const main = value.project.trim();
  // The main project is never one of the more: saving leaves it out too.
  const extras = value.extras.filter((extra) => extra !== main);
  const addable = offered.filter((project) => project !== main && !extras.includes(project));

  const summary =
    value.tracker === null
      ? NO_TRACKER
      : [
          chosen ? trackerLabel(chosen) : value.tracker,
          main,
          linksMore && extras.length ? `+${extras.length}` : "",
        ]
          .filter(Boolean)
          .join(" · ");

  const change = (changes: Partial<TrackerValue>) => onChange({ ...value, ...changes });
  const addExtra = () => {
    const name = adding.trim();
    setAdding("");
    if (!name || name === main || extras.includes(name)) return;
    change({ extras: [...extras, name] });
  };

  return (
    <div className={styles.box}>
      <Button
        appearance="subtle"
        className={styles.toggle}
        aria-expanded={open}
        aria-controls={open ? fieldsId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={styles.heading}>Tracker</span>
        <span className={styles.summary}>{summary}</span>
        <Icon
          name="chevron"
          size={18}
          className={mergeClasses(styles.chevron, open && styles.chevronOpen)}
        />
      </Button>
      {open && (
        <div id={fieldsId} className={styles.fields}>
          {noTrackers ? (
            <div className={styles.empty}>
              <span>{NO_TRACKERS}</span>
              <Button disabled={disabled} onClick={onAddTracker}>
                {ADD_A_TRACKER}
              </Button>
            </div>
          ) : (
            <Field label="Tracker">
              <Select
                value={value.tracker ?? ""}
                disabled={disabled || trackers === undefined}
                onChange={(_, data) =>
                  // Another tracker: its own projects, chosen afresh.
                  onChange({ tracker: data.value || null, project: "", extras: [] })
                }
              >
                <option value="">{NO_TRACKER}</option>
                {trackers?.map((tracker) => (
                  <option key={tracker.name} value={tracker.name}>
                    {trackerLabel(tracker)}
                  </option>
                ))}
                {value.tracker !== null && trackers && !chosen && (
                  <option value={value.tracker}>{value.tracker}</option>
                )}
              </Select>
            </Field>
          )}
          {onManage && !noTrackers && (
            <Button
              appearance="transparent"
              className={styles.manage}
              icon={<Icon name="link" size={18} />}
              disabled={disabled}
              onClick={onManage}
            >
              {MANAGE_TRACKERS}
            </Button>
          )}

          {value.tracker !== null && (
            <>
              <Field label="Tracker project" hint={PROJECT_HINT}>
                <Combobox
                  freeform
                  className={styles.combobox}
                  listbox={{ className: styles.listbox }}
                  placeholder={PROJECT_PLACEHOLDER}
                  disabled={disabled}
                  value={value.project}
                  selectedOptions={offered.includes(main) ? [main] : []}
                  onChange={(event) => change({ project: event.target.value })}
                  onOptionSelect={(_, data) => {
                    if (data.optionText !== undefined) change({ project: data.optionText });
                  }}
                >
                  {matching(offered, value.project).map((project) => (
                    <Option key={project} value={project}>
                      {project}
                    </Option>
                  ))}
                </Combobox>
              </Field>

              {linksMore && (
                <div className={styles.more} role="group" aria-label={MORE_PROJECTS}>
                  <span className={styles.label}>{MORE_PROJECTS}</span>
                  {extras.length > 0 && (
                    <ul className={styles.chips}>
                      {extras.map((extra) => (
                        <li key={extra} className={styles.chip}>
                          {extra}
                          <Button
                            appearance="subtle"
                            size="small"
                            className={styles.chipRemove}
                            icon={<Icon name="close" size={14} strokeWidth={2} />}
                            aria-label={`Remove ${extra}`}
                            title={`Remove ${extra}`}
                            disabled={disabled}
                            onClick={() =>
                              change({ extras: extras.filter((other) => other !== extra) })
                            }
                          />
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className={styles.add}>
                    <Input
                      className={styles.addInput}
                      aria-label={ADD_PROJECT_LABEL}
                      placeholder="Add a project"
                      list={listId}
                      value={adding}
                      disabled={disabled}
                      onChange={(_, data) => setAdding(data.value)}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault(); // adds the project; the form is not saved
                        addExtra();
                      }}
                    />
                    <datalist id={listId}>
                      {addable.map((project) => (
                        <option key={project} value={project} />
                      ))}
                    </datalist>
                    <Button disabled={disabled || !adding.trim()} onClick={addExtra}>
                      Add
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
