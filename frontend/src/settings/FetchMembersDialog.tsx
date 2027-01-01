/**
 * Fetch members (spec next-ui-build-8 D15, D10, D4; decision 57's Q12;
 * ticket 18; the mockup's "Build 8" dialog, with the spec's words): a small
 * centred dialog over Settings › Work items, opened by the Contacts and
 * assignees card's Fetch members (ContactsCard.tsx), that adds the people a
 * customer's own tracker knows to its Assignees, as NiceGUI's "Tracker
 * members" dialog does.
 *
 * - **"Members of <tracker>"**, "Tick the ones to add as assignees for
 *   <customer>.", 440 px wide (the screen's less 24 px on a phone). It asks
 *   GET /api/settings/work-items/contacts/members?customer_id= on every
 *   opening (nothing kept from the last), "Loading the members…" meanwhile.
 *   On Azure DevOps the API lists every project of the customer's (D4).
 * - **The members**, by name, each with a tick. The customer's assignees
 *   already are ticked and locked, "Added already" beside them; the list
 *   scrolls inside the dialog when it is long.
 * - **Import selected** (disabled until one is ticked) posts the ticked
 *   names to POST …/contacts/people as Assignees, a spinner in the button
 *   meanwhile; once done the dialog closes, "Imported N member(s)" is
 *   notified (N as the API counted: one added meanwhile elsewhere is not
 *   counted twice), and the card takes the lists it answered, cancelling a
 *   read of them on its way first, so that read can't put back the lists
 *   from before the import (ContactsCard.tsx). A refusal stays in the
 *   dialog with its message.
 * - **Nothing to tick:** "No members found" for a tracker that lists none.
 *   A refusal of the list (409: "Not connected to <tracker>", "<customer>
 *   has no tracker", or the tracker's own message) says "Could not fetch the
 *   members" and the message. Both have only Close. While the trackers
 *   connect (409 "Connecting to <tracker>…") the dialog says so and asks
 *   again every 2 s, showing the members once they are there.
 * - **Closing:** Cancel, Close and Esc close it; a click beside it does too
 *   while nothing is ticked. While Import selected runs, nothing closes it.
 */
import {
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  makeStyles,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, ApiError, errorMessage } from "../api/client";
import { CONNECTING_POLL_MS } from "../api/polling";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";
import { slate } from "../theme";

type Customer = components["schemas"]["ContactsCustomer"];
type People = components["schemas"]["CustomerPeople"];
type Member = components["schemas"]["TrackerMember"];

export const LOADING_MEMBERS = "Loading the members…";
export const NO_MEMBERS = "No members found";
export const LOAD_MEMBERS_ERROR = "Could not fetch the members";
export const ADDED_ALREADY = "Added already";
export const IMPORT = "Import selected";
export const CANCEL = "Cancel";
export const CLOSE = "Close";

/** The start of the 409 the API answers while the trackers connect ("Connecting to <tracker>…"). */
const CONNECTING = "Connecting to ";

/** The dialog's title: "Members of Demo tracker". */
function membersTitle(tracker: string): string {
  return `Members of ${tracker}`;
}

/** Under the title: "Tick the ones to add as assignees for Demo Webshop.". */
function membersText(customer: string): string {
  return `Tick the ones to add as assignees for ${customer}.`;
}

/** The toast once imported: "Imported 2 member(s)", as NiceGUI's. */
function importedText(added: number): string {
  return `Imported ${added} member(s)`;
}

/** Whether the list was refused because the trackers are still connecting. */
function connecting(error: unknown): boolean {
  return error instanceof ApiError && error.status === 409 && error.message.startsWith(CONNECTING);
}

const useStyles = makeStyles({
  surface: {
    width: "440px",
    maxWidth: "calc(100vw - 24px)",
    boxSizing: "border-box",
    // Over Fluent's own phone rule (the whole screen's width): 12 px either side, the mockup's.
    "@media screen and (max-width: 480px)": { maxWidth: "calc(100vw - 24px)" },
  },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  text: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  // The members scroll inside the dialog when there are many.
  rows: {
    display: "flex",
    flexDirection: "column",
    maxHeight: "50vh",
    overflowY: "auto",
    minWidth: 0,
  },
  row: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minHeight: "40px",
    minWidth: 0,
  },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
    whiteSpace: "nowrap",
  },
});

export interface FetchMembersDialogProps {
  /** The customer whose tracker to ask, and whose Assignees to add to. */
  customer: Customer;
  /** The import is done: the customer's lists after it. */
  onImported: (people: People) => void;
  /** Closes it: Cancel, Close, Esc, or the import done. */
  onClose: () => void;
}

export function FetchMembersDialog({ customer, onImported, onClose }: FetchMembersDialogProps) {
  const styles = useStyles();
  const textId = useId();
  const members = useQuery({
    queryKey: ["settings", "work-items", "contacts", "members", customer.customer_id],
    queryFn: ({ signal }) =>
      api.get("/api/settings/work-items/contacts/members", {
        query: { customer_id: customer.customer_id },
        signal,
      }),
    // Asked anew on every opening, and only then: the ticks stay while they are made.
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    // The members follow once the trackers are connected.
    refetchInterval: (query) => (connecting(query.state.error) ? CONNECTING_POLL_MS : false),
  });
  const importing = useMutation({
    mutationFn: (names: string[]) =>
      api.post("/api/settings/work-items/contacts/people", {
        body: { customer_id: customer.customer_id, field: "assignees", names },
      }),
  });
  const busy = importing.isPending;
  // A Set of names: a member is any name ("constructor" included), never an object's key.
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [error, setError] = useState<string | null>(null);

  // This opening's answer: one cached from an earlier opening may be out of date.
  const loaded = members.isFetchedAfterMount && members.isSuccess ? members.data : undefined;
  const refused = members.isFetchedAfterMount && members.isError ? members.error : undefined;
  const listed = loaded?.members ?? [];
  const chosen = listed.filter((member) => !member.added && picked.has(member.name));
  const canImport = chosen.length > 0 && !busy;

  const tick = (name: string, on: boolean) =>
    setPicked((old) => {
      const next = new Set(old);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });

  const submit = () => {
    if (!canImport) return;
    setError(null);
    importing.mutate(
      chosen.map((member) => member.name),
      {
        onSuccess: (answer) => {
          notify(importedText(answer.added), "success");
          onImported(answer.people);
          onClose();
        },
        onError: (failure) => {
          // A signed-out tab says so in its banner.
          setError(failure instanceof SignedOutError ? null : errorMessage(failure));
        },
      },
    );
  };

  let body;
  if (refused !== undefined && connecting(refused)) {
    body = <Spinner size="tiny" labelPosition="after" label={errorMessage(refused)} />;
  } else if (refused !== undefined) {
    body = !(refused instanceof SignedOutError) && (
      <MessageBar intent="error">
        <MessageBarBody>
          <MessageBarTitle>{LOAD_MEMBERS_ERROR}</MessageBarTitle>
          {errorMessage(refused)}
        </MessageBarBody>
      </MessageBar>
    );
  } else if (!loaded) {
    body = <Spinner size="tiny" labelPosition="after" label={LOADING_MEMBERS} />;
  } else if (listed.length === 0) {
    body = (
      <MessageBar intent="info">
        <MessageBarBody>{NO_MEMBERS}</MessageBarBody>
      </MessageBar>
    );
  } else {
    body = (
      <>
        <div className={styles.rows}>
          {listed.map((member) => (
            <MemberRow
              key={member.name}
              member={member}
              ticked={member.added || picked.has(member.name)}
              disabled={busy}
              onTick={(on) => tick(member.name, on)}
            />
          ))}
        </div>
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </>
    );
  }
  const ready = listed.length > 0;
  // Still to come (loading, or the trackers connecting): Cancel; else nothing more comes: Close.
  const waiting = !loaded && (refused === undefined || connecting(refused));

  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        if (data.open || busy) return;
        if (data.type === "backdropClick" && picked.size > 0) return;
        onClose();
      }}
    >
      <DialogSurface className={styles.surface} aria-describedby={textId}>
        <DialogBody>
          <DialogTitle>{membersTitle(customer.tracker)}</DialogTitle>
          <DialogContent className={styles.content}>
            <p id={textId} className={styles.text}>
              {membersText(customer.customer)}
            </p>
            {body}
          </DialogContent>
          <DialogActions>
            {ready ? (
              <>
                <Button disabled={busy} onClick={onClose}>
                  {CANCEL}
                </Button>
                <Button
                  appearance="primary"
                  icon={busy ? <Spinner size="extra-tiny" /> : undefined}
                  disabled={!canImport}
                  onClick={submit}
                >
                  {IMPORT}
                </Button>
              </>
            ) : (
              <Button onClick={onClose}>{waiting ? CANCEL : CLOSE}</Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}

interface MemberRowProps {
  member: Member;
  ticked: boolean;
  disabled: boolean;
  onTick: (on: boolean) => void;
}

/** One member: its tick and name; an assignee already is ticked, locked and says so. */
function MemberRow({ member, ticked, disabled, onTick }: MemberRowProps) {
  const styles = useStyles();
  const noteId = useId();
  return (
    <div className={styles.row}>
      <Checkbox
        checked={ticked}
        disabled={member.added || disabled}
        label={member.name}
        aria-describedby={member.added ? noteId : undefined}
        onChange={(_, data) => onTick(data.checked === true)}
      />
      {member.added && (
        <span id={noteId} className={styles.note}>
          {ADDED_ALREADY}
        </span>
      )}
    </div>
  );
}
