/**
 * Settings › Work items › Contacts and assignees (spec next-ui-build-8 D15,
 * D2, D10; decision 57's Q1–Q3, Q15; ticket 18; the mockup's "Build 8" card):
 * the people the add form offers, per customer linked to a tracker, as
 * NiceGUI's contacts card keeps them in devops_contacts.yml. Both save
 * through src/work_item_settings.py, one change at a time, read fresh, so
 * each app shows what the other saved and two tabs changing different
 * customers (or lists) both keep theirs. The add form reads them each time
 * it opens (GET /api/work-items/new), so nothing here has to tell it.
 *
 * The card is a region its h3 title names from the first render on, while
 * GET /api/settings/work-items/contacts loads and when it cannot be had.
 * Without a customer linked to a tracker it says so.
 *
 * - **Customer** (the user's enabled customers linked to a tracker, in the
 *   Time Tracker's order; the first at first, as NiceGUI's card). Its lists
 *   come from GET …/contacts?customer_id=.
 * - **Contacts** (Contact person's choices) and **Assignees** (Assigned
 *   To's), each a group of chips with a ✕ (DELETE …/contacts/people;
 *   "Removed <name>."), "None added yet." while empty, and an input with Add
 *   (POST …/contacts/people; Enter adds too), disabled while the text is
 *   empty or the list has it, in any letter case ("alice smith" is "Alice
 *   Smith", as the server takes it; spec D21 Q20). Assignees' input says
 *   "Name or e-mail, as <tracker> knows them", and **Fetch members** beside
 *   it opens FetchMembersDialog.tsx, the tracker's people to import.
 * - **Default assignee** ("None", then the assignees): saved when chosen
 *   (PUT …/contacts/default-assignee; "Default assignee saved for
 *   <customer>."). Removing that person from the Assignees leaves no
 *   default: the API answers the lists so.
 *
 * No Add customer, Delete customer or Reset contacts, and nothing of the
 * file's `default` block (decision 57's Q2, Q3): those stay NiceGUI's.
 *
 * Each change answers the customer's lists as they are after it, which the
 * card shows; a read of them on its way is cancelled first (when a change
 * starts, and when Fetch members' import answers), so it can never put back
 * the lists from before the change. A refusal is an error toast with the
 * API's message, and the card asks for the lists again (another tab may have
 * changed them). Text typed and not added stays while another customer is
 * shown (the mockup's). While a change runs, Customer, Add, the ✕s and
 * Default assignee wait for it; the inputs take the next name meanwhile.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { slate } from "../theme";
import { FetchMembersDialog } from "./FetchMembersDialog";

type Customer = components["schemas"]["ContactsCustomer"];
type People = components["schemas"]["CustomerPeople"];
type AddPeople = components["schemas"]["AddPeople"];
type SaveDefault = components["schemas"]["SaveDefaultAssignee"];
type PeopleField = AddPeople["field"];

/** GET /api/settings/work-items/contacts's query: the customers. */
const CUSTOMERS_KEY = ["settings", "work-items", "contacts", "customers"] as const;

/** GET …/contacts?customer_id=: that customer's lists. */
function peopleKey(customerId: number) {
  return ["settings", "work-items", "contacts", "people", customerId] as const;
}

export const TITLE = "Contacts and assignees";
export const INTRO = "The people the add form offers, per customer linked to a tracker.";
export const NO_CUSTOMERS = "No customer is linked to a tracker yet.";
export const CUSTOMER = "Customer";
export const CONTACTS = "Contacts";
export const CONTACTS_HELP = 'The customer\'s people, for "Contact person".';
export const CONTACTS_PLACEHOLDER = "Name";
export const ASSIGNEES = "Assignees";
export const ASSIGNEES_HELP = "Who work items can be assigned to.";
export const NONE_YET = "None added yet.";
export const ADD = "Add";
export const FETCH_MEMBERS = "Fetch members";
export const DEFAULT_ASSIGNEE = "Default assignee";
export const NO_DEFAULT = "None";
export const DEFAULT_HELP =
  "Filled in on a new work item for this customer. Saved when you choose.";

/** The longest name a list takes (models.MAX_FIELD_CHARS). */
const MAX_NAME = 255;

/** Assignees' placeholder: "Name or e-mail, as Demo tracker knows them". */
function assigneesPlaceholder(tracker: string): string {
  return `Name or e-mail, as ${tracker} knows them`;
}

/** The toast once a person is out of a list: "Removed Alex Demo.". */
function removedText(name: string): string {
  return `Removed ${name}.`;
}

/** The toast once the default is saved: "Default assignee saved for Demo Webshop.". */
function defaultSavedText(customer: string): string {
  return `Default assignee saved for ${customer}.`;
}

/**
 * A name as the server compares it (Python's casefold, near enough: "ß" is
 * "ss"), so a name in another letter case is the person the list has.
 */
function folded(name: string): string {
  return name.toUpperCase().toLowerCase();
}

/** Whether `names` has `name`, in any letter case. */
function listed(names: readonly string[], name: string): boolean {
  const wanted = folded(name);
  return names.some((one) => folded(one) === wanted);
}

/** Takes the API's answer, a customer's lists, into the card's query. */
function takeAnswer(queryClient: QueryClient, people: People): void {
  queryClient.setQueryData<People | null>(peopleKey(people.customer_id), people);
}

/** The text typed in each list's input, not added yet. */
type Drafts = Record<PeopleField, string>;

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
  // The mockup's 320 px; the card's whole width on a phone.
  picker: { minWidth: 0, maxWidth: "320px" },
  control: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
  },
  list: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    minWidth: 0,
  },
  listHead: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    columnGap: "10px",
  },
  listLabel: { fontWeight: tokens.fontWeightSemibold },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  chips: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
  },
  // The mockup's chip: the name, then its ✕.
  chip: {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    maxWidth: "100%",
    height: "30px",
    boxSizing: "border-box",
    padding: "0 4px 0 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: "15px",
    fontSize: "13px",
  },
  chipName: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  none: { color: tokens.colorNeutralForeground3 },
  addRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
    minWidth: 0,
  },
  // The input takes the row, up to the mockup's 320 px.
  addInput: {
    flex: "1 1 200px",
    minWidth: 0,
    maxWidth: "320px",
  },
});

/** A failed change's toast; a signed-out tab's banner says it instead. */
function failed(error: unknown): void {
  if (error instanceof SignedOutError) return;
  notify(errorMessage(error), "error");
}

export function ContactsCard() {
  const styles = useStyles();
  const headingId = useId();
  const customers = useQuery({
    queryKey: CUSTOMERS_KEY,
    queryFn: async ({ signal }) =>
      (await api.get("/api/settings/work-items/contacts", { signal })).customers,
  });

  let body;
  if (customers.isPending) {
    body = <Spinner size="small" label="Loading…" className={styles.spinner} />;
  } else if (!customers.data) {
    // A signed-out tab's banner says it instead.
    body =
      customers.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(customers.error)}</MessageBarBody>
        </MessageBar>
      );
  } else if (customers.data.length === 0) {
    body = <p className={styles.text}>{NO_CUSTOMERS}</p>;
  } else {
    body = <ContactsForm customers={customers.data} />;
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

/** Customer, then the chosen customer's lists and default assignee. */
function ContactsForm({ customers }: { customers: Customer[] }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const [customerId, setCustomerId] = useState(customers[0].customer_id);
  const [drafts, setDrafts] = useState<Drafts>({ contacts: "", assignees: "" });
  const [fetching, setFetching] = useState(false);

  // One gone meanwhile (a refetch): the first customer.
  const customer = customers.find((one) => one.customer_id === customerId) ?? customers[0];
  const people = useQuery({
    queryKey: peopleKey(customer.customer_id),
    queryFn: async ({ signal }) =>
      (
        await api.get("/api/settings/work-items/contacts", {
          query: { customer_id: customer.customer_id },
          signal,
        })
      ).people,
  });

  /** A refused change: its toast, and the lists asked for again (another tab may have changed them). */
  const refused = (error: unknown, changed: number) => {
    failed(error);
    if (error instanceof SignedOutError) return;
    void queryClient.invalidateQueries({ queryKey: peopleKey(changed) });
    // The customer gone (disabled, or its tracker unlinked): the list of them too.
    if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
      void queryClient.invalidateQueries({ queryKey: CUSTOMERS_KEY });
    }
  };
  // An answer on its way from before a change must not show the lists from before it.
  const settle = (changed: number) => queryClient.cancelQueries({ queryKey: peopleKey(changed) });

  const add = useMutation({
    mutationFn: (body: AddPeople) => api.post("/api/settings/work-items/contacts/people", { body }),
    onMutate: (body) => settle(body.customer_id),
    onSuccess: (answer, body) => {
      takeAnswer(queryClient, answer.people);
      // Emptied, unless more was typed meanwhile.
      setDrafts((old) =>
        old[body.field].trim() === body.names[0] ? { ...old, [body.field]: "" } : old,
      );
    },
    onError: (error, body) => refused(error, body.customer_id),
  });
  const remove = useMutation({
    mutationFn: (query: { customer_id: number; field: PeopleField; name: string }) =>
      api.delete("/api/settings/work-items/contacts/people", { query }),
    onMutate: (query) => settle(query.customer_id),
    onSuccess: (answer, { name }) => {
      takeAnswer(queryClient, answer);
      notify(removedText(name), "success");
    },
    onError: (error, query) => refused(error, query.customer_id),
  });
  const saveDefault = useMutation({
    mutationFn: (body: SaveDefault) =>
      api.put("/api/settings/work-items/contacts/default-assignee", { body }),
    onMutate: (body) => settle(body.customer_id),
    onSuccess: (answer) => {
      takeAnswer(queryClient, answer);
      notify(defaultSavedText(answer.customer), "success");
    },
    onError: (error, body) => refused(error, body.customer_id),
  });
  const busy = add.isPending || remove.isPending || saveDefault.isPending;

  let lists;
  if (people.isPending) {
    lists = <Spinner size="small" label="Loading…" className={styles.spinner} />;
  } else if (!people.data) {
    lists =
      people.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(people.error)}</MessageBarBody>
        </MessageBar>
      );
  } else {
    const shown = people.data;
    const onAdd = (field: PeopleField) => {
      const name = drafts[field].trim();
      if (!name || listed(shown[field], name) || busy) return;
      add.mutate({ customer_id: shown.customer_id, field, names: [name] });
    };
    const onRemove = (field: PeopleField, name: string) => {
      if (busy) return;
      remove.mutate({ customer_id: shown.customer_id, field, name });
    };
    // The one being saved while it saves, else the stored one.
    const chosen = saveDefault.isPending
      ? (saveDefault.variables.name ?? "")
      : (shown.default_assignee ?? "");
    lists = (
      <>
        <PeopleList
          label={CONTACTS}
          help={CONTACTS_HELP}
          placeholder={CONTACTS_PLACEHOLDER}
          names={shown.contacts}
          draft={drafts.contacts}
          disabled={busy}
          onDraft={(text) => setDrafts((old) => ({ ...old, contacts: text }))}
          onAdd={() => onAdd("contacts")}
          onRemove={(name) => onRemove("contacts", name)}
        />
        <PeopleList
          label={ASSIGNEES}
          help={ASSIGNEES_HELP}
          placeholder={assigneesPlaceholder(shown.tracker)}
          names={shown.assignees}
          draft={drafts.assignees}
          disabled={busy}
          onDraft={(text) => setDrafts((old) => ({ ...old, assignees: text }))}
          onAdd={() => onAdd("assignees")}
          onRemove={(name) => onRemove("assignees", name)}
          onFetch={() => setFetching(true)}
        />
        <Field
          className={styles.picker}
          label={{ children: DEFAULT_ASSIGNEE, weight: "semibold" }}
          hint={{ children: DEFAULT_HELP, className: styles.help }}
        >
          <Select
            className={styles.control}
            value={chosen}
            disabled={busy}
            onChange={(_, data) =>
              saveDefault.mutate({ customer_id: shown.customer_id, name: data.value || null })
            }
          >
            <option value="">{NO_DEFAULT}</option>
            {shown.assignees.map((name, index) => (
              <option key={`${index}:${name}`} value={name}>
                {name}
              </option>
            ))}
          </Select>
        </Field>
        {fetching && (
          <FetchMembersDialog
            customer={shown}
            onImported={(answer) => {
              // A read on its way (a window's focus meanwhile) must not put back the lists from
              // before the import: cancelled first, as the card's own changes do.
              void settle(answer.customer_id);
              takeAnswer(queryClient, answer);
            }}
            onClose={() => setFetching(false)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <Field className={styles.picker} label={{ children: CUSTOMER, weight: "semibold" }}>
        <Select
          className={styles.control}
          value={String(customer.customer_id)}
          disabled={busy}
          onChange={(_, data) => setCustomerId(Number(data.value))}
        >
          {customers.map((one) => (
            <option key={one.customer_id} value={String(one.customer_id)}>
              {one.customer}
            </option>
          ))}
        </Select>
      </Field>
      {lists}
    </>
  );
}

interface PeopleListProps {
  label: string;
  help: string;
  placeholder: string;
  names: string[];
  /** The text typed in its input. */
  draft: string;
  disabled: boolean;
  onDraft: (text: string) => void;
  onAdd: () => void;
  onRemove: (name: string) => void;
  /** Fetch members beside Add (the Assignees only). */
  onFetch?: () => void;
}

/** One list: a group of chips, each with its ✕, then its input, Add (and Fetch members). */
function PeopleList({
  label,
  help,
  placeholder,
  names,
  draft,
  disabled,
  onDraft,
  onAdd,
  onRemove,
  onFetch,
}: PeopleListProps) {
  const styles = useStyles();
  const labelId = useId();
  const helpId = useId();
  const input = useRef<HTMLInputElement>(null);
  const name = draft.trim();
  const canAdd = name !== "" && !listed(names, name) && !disabled;
  const addClicked = () => {
    // The cursor back in the input for the next name: Add is disabled once it is empty.
    input.current?.focus();
    onAdd();
  };
  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={helpId} className={styles.list}>
      <div className={styles.listHead}>
        <span id={labelId} className={styles.listLabel}>
          {label}
        </span>
        <span id={helpId} className={styles.help}>
          {help}
        </span>
      </div>
      <div className={styles.chips}>
        {names.map((person, index) => (
          <span key={`${index}:${person}`} className={styles.chip}>
            <span className={styles.chipName} title={person}>
              {person}
            </span>
            <Button
              appearance="subtle"
              shape="circular"
              size="small"
              icon={<Icon name="close" size={14} strokeWidth={2} />}
              aria-label={`Remove ${person}`}
              disabled={disabled}
              onClick={() => onRemove(person)}
            />
          </span>
        ))}
        {names.length === 0 && <span className={styles.none}>{NONE_YET}</span>}
      </div>
      <div className={styles.addRow}>
        <Input
          ref={input}
          className={styles.addInput}
          aria-label={`Add to ${label}`}
          placeholder={placeholder}
          value={draft}
          maxLength={MAX_NAME}
          onChange={(_, data) => onDraft(data.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onAdd();
          }}
        />
        <Button icon={<Icon name="plus" size={16} />} disabled={!canAdd} onClick={addClicked}>
          {ADD}
        </Button>
        {onFetch && (
          <Button icon={<Icon name="cloud" size={16} />} disabled={disabled} onClick={onFetch}>
            {FETCH_MEMBERS}
          </Button>
        )}
      </div>
    </div>
  );
}
