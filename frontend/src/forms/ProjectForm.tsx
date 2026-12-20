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
  const busy = save.isPending;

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
            autoFocus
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
