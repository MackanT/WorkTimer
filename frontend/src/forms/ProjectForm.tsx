/**
 * The project form (spec next-ui-build-2, ticket 02; decisions 30 and 32; the
 * mockup's Drawer mode), Add project and Update project in one: its customer
 * with the customer's dot, shown and not changeable; the name; the default
 * work item (Git ID), a whole number, with Clear.
 *
 * The customer's projects, enabled or not (GET /api/projects), say as you
 * type whether the name is taken: an enabled project's name is refused, and
 * so is a disabled one's when updating; adding a disabled one's name says
 * that saving enables it again, its own work item kept (shown, not editable),
 * and the button reads "Enable again". Names count as the server counts them:
 * spaces around them dropped, letter case as typed. Save waits for that list
 * (an update's work item comes with it), and stays disabled while the name is
 * empty, taken, the work item not a number, or, when updating, nothing
 * changed.
 *
 * Saving adds (POST /api/projects) or updates (PUT /api/projects/{id}) with a
 * request id (C2): a retry after a network error sends the lost request's.
 * It notifies "<name> added", "<name> enabled again" or "<name> updated" and
 * the cards load again; a refusal keeps the form open with its message.
 *
 * Adding lists the customer's disabled projects under the form, "Disabled
 * projects on <customer>" (spec next-ui-build-3, ticket 04; decision 43), each
 * with Enable (POST /api/projects/{id}/enable, as the card ⋮'s "Enable a
 * project" does it): the drawer closes, the project is back on its card, and a
 * notification says "<name> enabled again"; a failure keeps the form open with
 * its message. The list is left out when there are none, when updating, and
 * while the name typed is a disabled project's (Save enables it then).
 * EnableList draws it, and Add customer's list of disabled customers too.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import { useRequestId } from "../timers/useTimers";
import { FormDrawer } from "./FormDrawer";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
type Project = components["schemas"]["Project"];

export const ADD_TITLE = "Add project";
export const UPDATE_TITLE = "Update project";
export const NAME_PLACEHOLDER = "e.g. Data platform";
export const WORK_ITEM_LABEL = "Default work item (Git ID)";
export const NOT_A_NUMBER = "A work item is a number.";

/** The heading of Add project's list of the customer's disabled projects. */
function disabledProjectsTitle(customer: string): string {
  return `Disabled projects on ${customer}`;
}

/** An enabled project of the customer has the name. */
function takenText(customer: string, project: string): string {
  return `${customer} already has a project named ${project}.`;
}

/** Updating: a disabled project of the customer has the name. */
function disabledTakenText(customer: string, project: string): string {
  return `A disabled project of ${customer} is named ${project}.`;
}

/** Adding: the name is a disabled project's, which saving enables again. */
function enablesAgainText(project: string): string {
  return `${project} was disabled. Saving enables it again, with its time as it was.`;
}

/** The query key of a customer's projects (GET /api/projects). */
function customerProjectsKey(customerId: number) {
  return ["customer-projects", customerId] as const;
}

const useStyles = makeStyles({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  customer: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalXXS,
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  customerName: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    color: tokens.colorNeutralForeground2,
  },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  workItem: {
    display: "flex",
    gap: tokens.spacingHorizontalS,
  },
  workItemInput: { width: "140px" },
});

const useListStyles = makeStyles({
  section: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  heading: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  list: {
    margin: 0,
    padding: 0,
    listStyleType: "none",
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minHeight: "44px",
    padding: "4px 6px 4px 12px",
    boxSizing: "border-box",
    ":not(:first-child)": {
      borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke1}`,
    },
  },
  dot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: "50%",
  },
  rowName: {
    flex: 1,
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
});

export interface EnableListProps {
  /** Its heading, and the group's name. */
  title: string;
  /** A line under the heading. */
  note?: string;
  /** The disabled items, in the user's order; a customer's with its colour (#rrggbb, or none). */
  items: readonly { id: number; name: string; color?: string | null }[];
  /** While the form saves: no Enable. */
  disabled: boolean;
  onEnable: (id: number) => void;
}

/**
 * Add customer's and Add project's list of what is disabled (spec
 * next-ui-build-3, ticket 04; decision 43; the mockup's): a heading, each item
 * on a row with Enable ("Enable <name>"). A customer's row starts with its
 * colour dot (decision 49, Q22), round and 8 px as the mockup draws it, and
 * like a card's none without a colour.
 */
export function EnableList({ title, note, items, disabled, onEnable }: EnableListProps) {
  const styles = useListStyles();
  return (
    <div role="group" aria-label={title} className={styles.section}>
      <span className={styles.heading}>{title}</span>
      {note && <span className={styles.note}>{note}</span>}
      <ul className={styles.list}>
        {items.map((item) => (
          <li key={item.id} className={styles.row}>
            {item.color && (
              <span
                className={styles.dot}
                style={{ backgroundColor: item.color }}
                aria-hidden="true"
                data-dot=""
              />
            )}
            <span className={styles.rowName} title={item.name}>
              {item.name}
            </span>
            <Button
              size="small"
              aria-label={`Enable ${item.name}`}
              disabled={disabled}
              onClick={() => onEnable(item.id)}
            >
              Enable
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Enables one of the customer's disabled projects again, `mutate(projectId)`
 * (POST /api/projects/{id}/enable), with a request id (C2): a retry of the
 * same project after a network error sends the lost request's. Afterwards the
 * cards and the customer's projects load again. (The card ⋮'s "Enable a
 * project" has a copy in src/time/menus.tsx: a component file exports only
 * components.)
 */
function useEnableProject(
  customerId: number,
  onEnabled: (project: Project) => void,
  onFailed: (failure: unknown) => void,
) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (projectId: number) =>
      api.post("/api/projects/{project_id}/enable", {
        path: { project_id: projectId },
        body: requestId.stamp(`POST /api/projects/${projectId}/enable`, {}),
      }),
    onSuccess: (project) => onEnabled(project),
    onError: (failure) => onFailed(failure),
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["time"] }),
        queryClient.invalidateQueries({ queryKey: customerProjectsKey(customerId) }),
      ]);
    },
  });
}

/** A work item field's value: none (empty), its id, or not a whole number above 0. */
function parseWorkItem(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+$/.test(value)) return "bad";
  const id = Number(value);
  return id >= 1 && Number.isSafeInteger(id) ? id : "bad";
}

function workItemText(id: number | null | undefined): string {
  return id === null || id === undefined ? "" : String(id);
}

/** Save: an add or an update, with the form's request id; answers the notification's text. */
function useSaveProject(customerId: number, projectId: number | undefined) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: async ({ name, workItemId }: { name: string; workItemId: number | null }) => {
      if (projectId === undefined) {
        const added = await api.post("/api/projects", {
          body: requestId.stamp("POST /api/projects", {
            customer_id: customerId,
            name,
            work_item_id: workItemId,
          }),
        });
        return added.enabled_again ? `${name} enabled again` : `${name} added`;
      }
      await api.put("/api/projects/{project_id}", {
        path: { project_id: projectId },
        body: requestId.stamp(`PUT /api/projects/${projectId}`, {
          name,
          work_item_id: workItemId,
        }),
      });
      return `${name} updated`;
    },
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["time"] }),
        queryClient.invalidateQueries({ queryKey: customerProjectsKey(customerId) }),
      ]);
    },
  });
}

export interface ProjectFormProps {
  /** The customer the project is, or is to be, one of. */
  customer: TimeCustomer;
  /** The project to update; none to add one. */
  project?: TimeProject;
  onClose: () => void;
  /** Opened from another form: its back arrow returns there. */
  onBack?: () => void;
}

export function ProjectForm({ customer, project, onClose, onBack }: ProjectFormProps) {
  const styles = useStyles();
  const formId = useId();
  const adding = project === undefined;

  const projects = useQuery({
    queryKey: customerProjectsKey(customer.id),
    queryFn: ({ signal }) =>
      api.get("/api/projects", { query: { customer_id: customer.id }, signal }),
  });
  const listed: Project[] | undefined = projects.data?.projects;
  const own = project && listed?.find((p) => p.id === project.id);

  const initialName = project?.name ?? "";
  const initialWorkItem = own?.work_item_id ?? null;
  const [name, setName] = useState(initialName);
  // undefined: not edited, the project's own (an update's, once listed) holds
  const [workItemEdited, setWorkItem] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveProject(customer.id, project?.id);
  const enable = useEnableProject(
    customer.id,
    (enabled) => {
      notify(`${enabled.name} enabled again`, "success");
      onClose();
    },
    // A signed-out tab says so in its banner.
    (failure) => setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
  );
  const busy = save.isPending || enable.isPending;

  const trimmed = name.trim();
  const match = trimmed
    ? listed?.find((p) => p.name === trimmed && p.id !== project?.id)
    : undefined;
  let taken: string | undefined;
  if (match?.enabled) taken = takenText(customer.name, match.name);
  else if (match && !adding) taken = disabledTakenText(customer.name, match.name);
  // Adding a disabled project's name enables it again, with its own work item.
  const enablesAgain = adding && match !== undefined && !match.enabled;

  const workItemShown = enablesAgain
    ? workItemText(match.work_item_id)
    : (workItemEdited ?? workItemText(initialWorkItem));
  const workItem = parseWorkItem(workItemShown);
  const badWorkItem = workItem === "bad";
  const changed = adding || trimmed !== initialName || workItem !== initialWorkItem;
  const dirty = name !== initialName || workItemShown !== workItemText(initialWorkItem);
  const loaded = listed !== undefined && (adding || own !== undefined);
  const canSave = loaded && trimmed !== "" && changed && !taken && !badWorkItem && !busy;
  const saveLabel = enablesAgain ? "Enable again" : adding ? "Add" : "Save";
  // Adding: the customer's disabled projects, to enable one again.
  const disabled = adding && !enablesAgain ? (listed ?? []).filter((p) => !p.enabled) : [];

  const submit = () => {
    if (!canSave) return;
    setError(null);
    save.mutate(
      { name: enablesAgain ? match.name : trimmed, workItemId: workItem },
      {
        onSuccess: (text) => {
          notify(text, "success");
          onClose();
        },
        // A signed-out tab says so in its banner.
        onError: (failure) =>
          setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
      },
    );
  };

  const loadError =
    projects.isError && !(projects.error instanceof SignedOutError)
      ? errorMessage(projects.error)
      : null;

  return (
    <FormDrawer
      title={adding ? ADD_TITLE : UPDATE_TITLE}
      sub={customer.name}
      dot={customer.color}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      onBack={onBack}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
            {saveLabel}
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className={styles.customer}>
          <span className={styles.label}>Customer</span>
          <span className={styles.customerName}>
            {customer.color && (
              <span
                className={styles.dot}
                style={{ backgroundColor: customer.color }}
                aria-hidden="true"
                data-dot=""
              />
            )}
            {customer.name}
          </span>
        </div>

        <Field
          label="Name"
          validationState={taken ? "error" : "none"}
          validationMessage={taken}
        >
          <Input
            value={name}
            placeholder={NAME_PLACEHOLDER}
            disabled={busy}
            onChange={(_, data) => setName(data.value)}
          />
        </Field>

        {enablesAgain && (
          <MessageBar intent="info">
            <MessageBarBody>{enablesAgainText(match.name)}</MessageBarBody>
          </MessageBar>
        )}

        <Field
          label={WORK_ITEM_LABEL}
          validationState={badWorkItem ? "error" : "none"}
          validationMessage={badWorkItem ? NOT_A_NUMBER : undefined}
        >
          {(fieldProps) => (
            <div className={styles.workItem}>
              <Input
                {...fieldProps}
                className={styles.workItemInput}
                inputMode="numeric"
                placeholder="None"
                value={workItemShown}
                disabled={busy || enablesAgain || (!adding && own === undefined)}
                onChange={(_, data) => setWorkItem(data.value)}
              />
              {workItemShown !== "" && !enablesAgain && (
                <Button disabled={busy} onClick={() => setWorkItem("")}>
                  Clear
                </Button>
              )}
            </div>
          )}
        </Field>

        {disabled.length > 0 && (
          <EnableList
            title={disabledProjectsTitle(customer.name)}
            items={disabled}
            disabled={busy}
            onEnable={(id) => {
              setError(null);
              enable.mutate(id);
            }}
          />
        )}

        {projects.isPending && <Spinner size="tiny" label="Loading the projects…" />}
        {loadError && (
          <MessageBar intent="error">
            <MessageBarBody>{loadError}</MessageBarBody>
          </MessageBar>
        )}
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </form>
    </FormDrawer>
  );
}
