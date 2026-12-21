/**
 * The tracker form (spec next-ui-build-3, ticket 06; decisions 39 and 40;
 * C6, C7, C9; the mockup's), Add tracker and Update tracker in one, 440 px,
 * opened from the Trackers list or the customer form's TRACKER section,
 * with the back arrow there.
 *
 * Name; Type, Azure DevOps or Jira, chosen on Add and plain text on Update
 * (it never changes); Azure DevOps its organisation (after "dev.azure.com/")
 * and personal access token, Jira its site, account email and API token. A
 * token is never shown: on Update its field starts empty, "Leave empty to
 * keep the current token", with the note that it is never shown again; Jira's
 * account email shows as stored (C9), and left empty it stays too. Token
 * expires is a date that can be cleared. Test connection (POST
 * /api/trackers/test, C6) tries the form's values, on Update with the
 * tracker's stored token and email for the fields left empty, and shows the
 * answer beside it; nothing is saved, and changing the type, the address, the
 * email or the token clears it. Update says which customers use the tracker.
 * The Demo tracker (development and tests only, C7) has its name and expiry
 * only.
 *
 * Names count as the server counts them, spaces around them dropped and
 * letter case as typed: another tracker's is refused as you type, in the
 * server's words ("A tracker named X exists already."). Save waits for the
 * user's trackers, a name, what the type needs (a token too on Add), a whole
 * expiry date or none, and on Update a change.
 *
 * Saving adds (POST /api/trackers) or updates (PUT /api/trackers/{name});
 * Delete (Update only) asks in the footer first, naming every customer that
 * loses its tracker, the disabled ones marked "(disabled)" (decision 49, Q21),
 * then deletes (POST /api/trackers/{name}/delete). Each goes with a request id
 * (C2) and restarts the user's tracker connection (C5). The notification names
 * what happened ("Company Jira added", "… added and picked for this customer"
 * from a customer form with no tracker picked, "… updated", "… deleted · Acme
 * has no tracker now"); the trackers, the customer form's choices and the
 * cards load again, and the form goes back to the one it was opened from, or
 * closes (`onDone`). A refusal (409, 422) keeps it open with its message.
 *
 * Cancel goes back when the form was opened from another, else closes, at
 * once (build 2's C15). ✕, Esc and a click beside it ask first with changes
 * (decision 30), and also while the customer form behind it has unsaved edits
 * (`closeAsks`).
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { isPickedDay } from "../time/format";
import { useRequestId } from "../timers/useTimers";
import { RESTARTS } from "./CustomerForm";
import {
  DISCARD,
  DISCARD_TITLE,
  FormDrawer,
  KEEP_EDITING,
  type Confirmation,
} from "./FormDrawer";

type Tracker = components["schemas"]["Tracker"];
type TrackerType = Tracker["type"];
type NewTrackerType = components["schemas"]["AddTracker"]["type"];
type ConnectionTest = components["schemas"]["ConnectionTest"];

export const ADD_TITLE = "Add tracker";
export const UPDATE_TITLE = "Update tracker";
export const ADD_SUB = "A new sign-in";
export const NAME_PLACEHOLDER = "e.g. Kestrel Jira";
export const NEW_TOKEN_PLACEHOLDER = "Paste the token";
export const KEEP_TOKEN_PLACEHOLDER = "Leave empty to keep the current token";
export const TOKEN_NOTE =
  "The token is stored encrypted and never shown again. Paste a new one only to replace it.";
export const EXPIRES_NOTE = "Optional. WorkTimer warns you 30 days before.";
export const BAD_EXPIRES = "Pick the day the token expires, or clear it.";
export const CLEAR_EXPIRES = "Clear the expiry date";
export const TEST_CONNECTION = "Test connection";
export const TESTING = "Testing…";
export const USED_BY = "Used by";
export const NOT_USED = "No customer uses it yet.";
export const PICKED = " and picked for this customer";
export const KEEP_IT = "Keep it";

/** What a save or a delete changed: the customer form behind it follows (FormHost). */
export type TrackerChange =
  | { kind: "added"; name: string }
  | { kind: "updated"; from: string; name: string }
  | { kind: "deleted"; name: string };

/** How a tracker's type reads on Update. */
const TYPE_NAMES: Record<TrackerType, string> = {
  devops: "Azure DevOps",
  jira: "Jira",
  demo: "Demo",
};

/** The types a tracker is added as (the Demo tracker is only ever seeded, C7). */
const NEW_TYPES: readonly NewTrackerType[] = ["devops", "jira"];

/** What the form holds: the organisation and the site each keep their own, as typed. */
interface Values {
  name: string;
  type: TrackerType;
  org: string;
  site: string;
  email: string;
  token: string;
  expires: string;
}

/** The values a tracker starts from: an update's (never its token), or an empty DevOps one. */
function startingValues(tracker: Tracker | undefined): Values {
  if (!tracker) {
    return { name: "", type: "devops", org: "", site: "", email: "", token: "", expires: "" };
  }
  return {
    name: tracker.name,
    type: tracker.type,
    org: tracker.type === "devops" ? (tracker.address ?? "") : "",
    site: tracker.type === "jira" ? (tracker.address ?? "") : "",
    email: tracker.email ?? "",
    token: "",
    expires: tracker.token_expires ?? "",
  };
}

/** "Acme", "Acme and Globex", "Acme, Globex and Initech". */
function names(list: readonly string[]): string {
  if (list.length <= 1) return list.join("");
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** The customers on a tracker: the enabled ones, then the disabled ones marked "(disabled)". */
function everyCustomer(tracker: Tracker): string[] {
  return [...tracker.customers, ...tracker.disabled_customers.map((name) => `${name} (disabled)`)];
}

/** Delete's question: every customer that loses the tracker, enabled or not. */
function losesText(customers: readonly string[]): string {
  if (!customers.length) return "No customer uses it.";
  return customers.length === 1
    ? `${customers[0]} loses its tracker. Its time entries stay as they are.`
    : `${names(customers)} lose their tracker. Their time entries stay as they are.`;
}

/** Delete's notification: "Board deleted · Acme has no tracker now", and the restart. */
function deletedText(name: string, customers: readonly string[]): string {
  const lost = customers.length
    ? ` · ${names(customers)} ${customers.length === 1 ? "has" : "have"} no tracker now`
    : "";
  return `${name} deleted${lost}${RESTARTS}`;
}

/** After a write: the trackers, the customer form's tracker parts and the cards load again. */
function reloadAfterWrite(queryClient: QueryClient) {
  return Promise.all(
    [["trackers"], ["customer"], ["tracker-projects"], ["time"]].map((queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  );
}

/** Save: an add, or an update of `saved`, with the form's request id. */
function useSaveTracker(saved: Tracker | undefined) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (values: Values): Promise<Tracker> => {
      const name = values.name.trim();
      const expires = values.expires || null;
      const address = (values.type === "jira" ? values.site : values.org).trim();
      const email = values.email.trim();
      const token = values.token.trim();
      if (!saved) {
        const type: NewTrackerType = values.type === "jira" ? "jira" : "devops";
        return api.post("/api/trackers", {
          body: requestId.stamp("POST /api/trackers", {
            name,
            type,
            address,
            email: type === "jira" ? email : null,
            token,
            token_expires: expires,
          }),
        });
      }
      const demo = saved.type === "demo";
      return api.put("/api/trackers/{tracker_name}", {
        path: { tracker_name: saved.name },
        body: requestId.stamp(`PUT /api/trackers/${saved.name}`, {
          name,
          token_expires: expires,
          // The Demo tracker has its name and expiry only (C7).
          ...(demo ? {} : { address }),
          // Left out (empty), the stored token and Jira email stay.
          ...(saved.type === "jira" && email !== "" ? { email } : {}),
          ...(!demo && token !== "" ? { token } : {}),
        }),
      });
    },
    onSettled: (_, error) => {
      requestId.settle(error);
      return reloadAfterWrite(queryClient);
    },
  });
}

/** Delete, `mutate(name)`, with the form's request id. */
function useDeleteTracker() {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (name: string) =>
      api.post("/api/trackers/{tracker_name}/delete", {
        path: { tracker_name: name },
        body: requestId.stamp(`POST /api/trackers/${name}/delete`, {}),
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      return reloadAfterWrite(queryClient);
    },
  });
}

const useStyles = makeStyles({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
  group: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  types: {
    display: "flex",
    flexWrap: "wrap",
    gap: tokens.spacingHorizontalS,
  },
  typeName: { color: tokens.colorNeutralForeground2 },
  prefix: { color: tokens.colorNeutralForeground3 },
  expires: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
  },
  dateInput: { width: "170px" },
  test: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px 12px",
  },
  answer: {
    minWidth: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    overflowWrap: "anywhere",
  },
  ok: { color: tokens.colorPaletteGreenForeground1 },
  failed: { color: tokens.colorPaletteRedForeground1 },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: "4px",
    paddingTop: "4px",
  },
  heading: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  usedBy: { color: tokens.colorNeutralForeground2 },
  deleteButton: {
    color: tokens.colorPaletteRedForeground1,
    ":hover": { color: tokens.colorPaletteRedForeground1 },
    ":hover:active": { color: tokens.colorPaletteRedForeground1 },
  },
  spacer: { flexGrow: 1 },
});

export interface TrackerFormProps {
  /** The tracker to update; none to add one. */
  tracker?: Tracker;
  onClose: () => void;
  /** Opened from another form: its back arrow and Cancel return there. */
  onBack?: () => void;
  /** The back arrow's name, "Back" unless said. */
  backLabel?: string;
  /** A form behind it has unsaved edits: closing asks "Discard your changes?" first. */
  closeAsks?: boolean;
  /**
   * Opened from a customer form with no tracker picked, which picks a tracker
   * added here: the notification says so.
   */
  picksForCustomer?: boolean;
  /** Saved or deleted, and what changed; without it the form goes back, or closes. */
  onDone?: (change: TrackerChange) => void;
}

export function TrackerForm({
  tracker,
  onClose,
  onBack,
  backLabel,
  closeAsks = false,
  picksForCustomer = false,
  onDone,
}: TrackerFormProps) {
  const styles = useStyles();
  const formId = useId();
  const adding = tracker === undefined;
  const leave = onBack ?? onClose;

  const trackers = useQuery({
    queryKey: ["trackers"],
    queryFn: ({ signal }) => api.get("/api/trackers", { signal }),
  });
  const [initial] = useState(() => startingValues(tracker));
  const [values, setValues] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [askingDelete, setAskingDelete] = useState(false);
  const [askingClose, setAskingClose] = useState(false);
  const save = useSaveTracker(tracker);
  const remove = useDeleteTracker();
  const test = useMutation({
    mutationFn: (body: ConnectionTest) => api.post("/api/trackers/test", { body }),
  });
  const busy = save.isPending || remove.isPending;
  // While Delete asks, the form waits for its answer.
  const frozen = busy || askingDelete;

  const { type } = values;
  const devops = type === "devops";
  const jira = type === "jira";
  const demo = type === "demo";
  const trimmed = values.name.trim();
  const address = (jira ? values.site : values.org).trim();
  const email = values.email.trim();
  const token = values.token.trim();
  const storedEmail = tracker?.email ?? "";
  const hasToken = tracker?.has_token ?? false;

  const clash = trimmed
    ? trackers.data?.trackers.find(
        (other) => other.name === trimmed && other.name !== tracker?.name,
      )
    : undefined;
  const taken = clash ? `A tracker named ${trimmed} exists already.` : undefined;
  const expiresOk = values.expires === "" || isPickedDay(values.expires);
  // What the type needs, typed or (on Update) stored.
  const connectionOk =
    demo ||
    (address !== "" &&
      (devops
        ? !adding || token !== ""
        : (email !== "" || storedEmail !== "") && (token !== "" || hasToken)));
  const changed =
    tracker === undefined ||
    trimmed !== tracker.name ||
    values.expires !== (tracker.token_expires ?? "") ||
    (!demo &&
      (address !== (tracker.address ?? "") ||
        token !== "" ||
        (jira && email !== "" && email !== storedEmail)));
  const loaded = trackers.data !== undefined;
  const canSave =
    loaded && trimmed !== "" && !taken && connectionOk && expiresOk && changed && !frozen;
  const dirty = (Object.keys(initial) as (keyof Values)[]).some(
    (key) => values[key] !== initial[key],
  );

  const edit = (changes: Partial<Values>) => {
    setValues((current) => ({ ...current, ...changes }));
    // Another type, place or token: the last answer is not about this one.
    const connection: (keyof Values)[] = ["type", "org", "site", "email", "token"];
    if (connection.some((key) => key in changes)) test.reset();
  };

  // A signed-out tab says so in its banner.
  const failed = (failure: unknown) =>
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));
  const finish = (change: TrackerChange) => (onDone ? onDone(change) : leave());

  const submit = () => {
    if (!canSave) return;
    setError(null);
    save.mutate(values, {
      onSuccess: (saved) => {
        if (!tracker) {
          notify(`${saved.name} added${picksForCustomer ? PICKED : ""}${RESTARTS}`, "success");
          finish({ kind: "added", name: saved.name });
        } else {
          notify(`${saved.name} updated${RESTARTS}`, "success");
          finish({ kind: "updated", from: tracker.name, name: saved.name });
        }
      },
      onError: failed,
    });
  };

  const runTest = () =>
    test.mutate({
      type,
      address: demo ? null : address,
      email: jira ? email : null,
      token: demo ? null : token,
      // Update: the stored token and email stand in for the fields left empty.
      stored: tracker?.name ?? null,
    });
  let answer: { ok: boolean; text: string } | null = null;
  if (test.data) answer = { ok: test.data.ok, text: test.data.message };
  else if (test.isError && !(test.error instanceof SignedOutError)) {
    answer = { ok: false, text: errorMessage(test.error) };
  }

  const deleteQuestion: Confirmation | null =
    askingDelete && tracker
      ? {
          title: `Delete ${tracker.name}?`,
          children: losesText(everyCustomer(tracker)),
          confirmLabel: "Delete",
          cancelLabel: KEEP_IT,
          danger: true,
          busy: remove.isPending,
          onCancel: () => setAskingDelete(false),
          onConfirm: () => {
            setError(null);
            remove.mutate(tracker.name, {
              onSuccess: (deleted) => {
                notify(deletedText(deleted.name, deleted.customers), "success");
                finish({ kind: "deleted", name: deleted.name });
              },
              onError: (failure) => {
                setAskingDelete(false);
                failed(failure);
              },
            });
          },
        }
      : null;
  // Closing without changes of its own, while the customer form behind has some: ask first.
  const close = () => (closeAsks && !dirty ? setAskingClose(true) : onClose());
  const closeQuestion: Confirmation | null = askingClose
    ? {
        title: DISCARD_TITLE,
        cancelLabel: KEEP_EDITING,
        confirmLabel: DISCARD,
        danger: true,
        onCancel: () => setAskingClose(false),
        onConfirm: onClose,
      }
    : null;

  const tokenPlaceholder = adding || !hasToken ? NEW_TOKEN_PLACEHOLDER : KEEP_TOKEN_PLACEHOLDER;
  const tokenHint = adding ? undefined : TOKEN_NOTE;
  const tokenField = (label: string) => (
    <Field label={label} hint={tokenHint}>
      <Input
        type="password"
        autoComplete="off"
        value={values.token}
        placeholder={tokenPlaceholder}
        disabled={frozen}
        onChange={(_, data) => edit({ token: data.value })}
      />
    </Field>
  );

  return (
    <FormDrawer
      title={adding ? ADD_TITLE : UPDATE_TITLE}
      sub={tracker ? tracker.name : ADD_SUB}
      dirty={dirty}
      busy={busy}
      onClose={close}
      onBack={onBack}
      backLabel={backLabel}
      confirmation={deleteQuestion ?? closeQuestion}
      footer={
        <>
          {!adding && (
            <>
              <Button
                appearance="subtle"
                className={styles.deleteButton}
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setAskingClose(false);
                  setAskingDelete(true);
                }}
              >
                Delete
              </Button>
              <span className={styles.spacer} />
            </>
          )}
          <Button disabled={busy} onClick={leave}>
            Cancel
          </Button>
          <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
            {adding ? "Add" : "Save"}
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
        <Field label="Name" validationState={taken ? "error" : "none"} validationMessage={taken}>
          <Input
            value={values.name}
            placeholder={NAME_PLACEHOLDER}
            disabled={frozen}
            onChange={(_, data) => edit({ name: data.value })}
          />
        </Field>

        <div role="group" aria-label="Type" className={styles.group}>
          <span className={styles.label}>Type</span>
          {adding ? (
            <div className={styles.types}>
              {NEW_TYPES.map((choice) => (
                <Button
                  key={choice}
                  appearance={type === choice ? "primary" : "secondary"}
                  aria-pressed={type === choice}
                  disabled={frozen}
                  onClick={() => edit({ type: choice })}
                >
                  {TYPE_NAMES[choice]}
                </Button>
              ))}
            </div>
          ) : (
            <span className={styles.typeName}>{TYPE_NAMES[type]}</span>
          )}
        </div>

        {devops && (
          <>
            <Field label="Organisation">
              <Input
                contentBefore={<span className={styles.prefix}>dev.azure.com/</span>}
                value={values.org}
                placeholder="your-organisation"
                disabled={frozen}
                onChange={(_, data) => edit({ org: data.value })}
              />
            </Field>
            {tokenField("Personal access token")}
          </>
        )}
        {jira && (
          <>
            <Field label="Site">
              <Input
                value={values.site}
                placeholder="yoursite.atlassian.net"
                disabled={frozen}
                onChange={(_, data) => edit({ site: data.value })}
              />
            </Field>
            <Field label="Account email">
              <Input
                type="email"
                value={values.email}
                // Left empty on Update, the stored email stays.
                placeholder={storedEmail || "you@company.com"}
                disabled={frozen}
                onChange={(_, data) => edit({ email: data.value })}
              />
            </Field>
            {tokenField("API token")}
          </>
        )}

        <Field
          label="Token expires"
          hint={EXPIRES_NOTE}
          validationState={expiresOk ? "none" : "error"}
          validationMessage={expiresOk ? undefined : BAD_EXPIRES}
        >
          {(fieldProps) => (
            <div className={styles.expires}>
              <Input
                {...fieldProps}
                className={styles.dateInput}
                type="date"
                value={values.expires}
                disabled={frozen}
                onChange={(_, data) => edit({ expires: data.value })}
              />
              {values.expires !== "" && (
                <Button
                  appearance="subtle"
                  aria-label={CLEAR_EXPIRES}
                  title={CLEAR_EXPIRES}
                  disabled={frozen}
                  onClick={() => edit({ expires: "" })}
                >
                  Clear
                </Button>
              )}
            </div>
          )}
        </Field>

        <div className={styles.test}>
          <Button
            icon={<Icon name="plug" size={18} />}
            disabled={frozen || test.isPending}
            onClick={runTest}
          >
            {test.isPending ? TESTING : TEST_CONNECTION}
          </Button>
          <span
            role="status"
            className={mergeClasses(
              styles.answer,
              answer !== null && (answer.ok ? styles.ok : styles.failed),
            )}
          >
            {answer?.text ?? ""}
          </span>
        </div>

        {tracker && (
          <div role="group" aria-label={USED_BY} className={styles.section}>
            <span className={styles.heading}>{USED_BY}</span>
            <span className={styles.usedBy}>
              {tracker.customers.length ? tracker.customers.join(", ") : NOT_USED}
            </span>
          </div>
        )}

        {trackers.isError && !(trackers.error instanceof SignedOutError) && (
          <MessageBar intent="error">
            <MessageBarBody>{errorMessage(trackers.error)}</MessageBarBody>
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
