/**
 * The customer form (spec next-ui-build-2, ticket 04; decisions 31 and 32;
 * the mockup's Drawer mode, 480 px), Add customer and Update customer in
 * one: the name, the colour (eight swatches, None, or a custom colour), the
 * expected work %, the hourly rate and the TRACKER section (TrackerFields).
 *
 * Adding takes a rate and its first day, "From", today in the user's zone
 * (/api/me: Save waits for it, C4); a new customer is in SEK, as today.
 * Updating shows the rate in force and its history (RateSection, ticket 05),
 * in the customer's currency, never editable. "Change rate" takes a new rate
 * and its first day; the server's preview of it (POST
 * /api/customers/{id}/rate-preview) is asked as you type, once the typing
 * pauses, and Save waits for the preview of what is typed. A change saves
 * with the rest (PUT's `rate`); one that re-prices entries asks first in the
 * footer, with today's note about invoiced time, and the notification adds
 * "· N entries re-priced". While a question shows, the form waits for its
 * answer.
 *
 * Every customer, enabled or not (GET /api/customers), says as you type
 * whether the name is taken: adding an enabled customer's name is refused
 * ("X already exists. To change its rate, use Update customer in its menu."),
 * a disabled one's offers "Enable X" in Save's place, which brings it back
 * with its settings and rates and no rate change; updating refuses any other
 * customer's name. Names count as the server counts them: spaces around them
 * dropped, letter case as typed. Save waits for that list (and an update for
 * its customer, GET /api/customers/{id}), and stays disabled while the name is
 * empty or taken, a value is not one, or, when updating, nothing changed. The
 * tracker part counts as the server stores it (savedTracker): no tracker
 * projects without a tracker, each trimmed, the more ones once and without the
 * main one, so a stored project with spaces around it or a more one twice is
 * no change. Expected work is 0 to 999.99 %, as the column holds and NiceGUI
 * takes (parity, decision 28).
 *
 * An update sends the colour only once one is picked (a swatch, None or a
 * custom one): left out, the server keeps the stored colour, also one that is
 * not #rrggbb, which the form shows as none (C14).
 *
 * Saving adds (POST /api/customers), updates (PUT /api/customers/{id}) or
 * enables (POST /api/customers/{id}/enable), each with a request id (C2):
 * the lost request's again only for a retry of that same request, so an Add
 * whose answer was lost and then Enable of another name are two requests. It
 * notifies "<name> added", "<name> updated" or "<name> enabled again", with
 * "· your tracker connection restarts" when the server says it does, and the
 * cards load again; a refusal keeps the form open with its message.
 *
 * Adding lists the disabled customers under the form, "Disabled customers"
 * (spec next-ui-build-3, ticket 04; decision 43; from GET /api/customers),
 * each with its colour dot (decision 49, Q22; none without a colour) and
 * Enable, which enables it as "Enable X" does: the drawer closes,
 * the card is back, and a notification says "<name> enabled again". The list
 * is left out when there are none, when updating, and while the name typed is
 * a disabled customer's (the form offers "Enable X" then).
 *
 * The TRACKER section opens the Trackers drawer (spec next-ui-build-3,
 * ticket 06; decision 39; C11): "Manage trackers" its list, "Add a tracker"
 * (with no trackers yet) Add tracker. The form hands over what was typed
 * into it (`onOpenTrackers`), with the tracker picked in it then, and starts
 * from it again when the drawer's back arrow returns (`kept`), with the
 * section open. A tracker added there comes back picked, not yet saved, only
 * when the form had no tracker picked (decision 49, Q20): otherwise the picked
 * one stays, with its projects (FormHost).
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { todayIn } from "../time/clock";
import { isPickedDay } from "../time/format";
import { useRequestId } from "../timers/useTimers";
import { FormDrawer, type Confirmation } from "./FormDrawer";
import { EnableList } from "./ProjectForm";
import { RateChangeSummary, RateSection, type RateDraft } from "./RateSection";
import { TrackerFields, type TrackerValue } from "./TrackerFields";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type CustomerSummary = components["schemas"]["CustomerSummary"];
type CustomerDetails = components["schemas"]["CustomerDetails"];
type SavedCustomer = components["schemas"]["SavedCustomer"];
type UpdatedCustomer = components["schemas"]["UpdatedCustomer"];
type RatePeriod = components["schemas"]["RatePeriod"];
type RatePlan = components["schemas"]["RatePlan"];
type RateChange = components["schemas"]["RateChange"];

export const ADD_TITLE = "Add customer";
export const UPDATE_TITLE = "Update customer";
export const ADD_SUB = "A new customer";
export const NAME_PLACEHOLDER = "e.g. Brightwater Logistics";
export const RATE_LABEL = "Rate (SEK/h)";
export const NEW_CURRENCY_NOTE = "A new customer is in SEK, as today.";
export const ENABLE_NOTE =
  "It comes back with its projects, settings and hourly rates as they were. No rate changes.";
export const DISABLED_CUSTOMERS = "Disabled customers";
export const DISABLED_CUSTOMERS_NOTE =
  "Enable one to bring it back with its projects, settings and rates.";
export const RESTARTS = " · your tracker connection restarts";
export const BAD_EXPECTED = "Expected work is a percentage from 0 to 999.99.";
export const BAD_RATE = "A rate is a whole number, 0 or more.";
export const BAD_FROM = "Pick the day the rate starts.";

/** The largest expected work %: the column's (numeric(5,2)), as NiceGUI takes. */
const MAX_EXPECTED = 999.99;

/** How long the typing pauses before the rate's preview is asked, in ms. */
const PREVIEW_DELAY_MS = 300;

/** No rate change typed. */
const CLOSED: RateDraft = { open: false, rate: "", from: "" };

/** The eight colours to pick from (the mockup's). */
const SWATCHES: readonly { color: string; name: string }[] = [
  { color: "#38bdf8", name: "Sky" },
  { color: "#a78bfa", name: "Violet" },
  { color: "#2dd4bf", name: "Teal" },
  { color: "#fb7185", name: "Rose" },
  { color: "#a3e635", name: "Lime" },
  { color: "#fbbf24", name: "Amber" },
  { color: "#fb923c", name: "Orange" },
  { color: "#e879f9", name: "Orchid" },
];

/** The custom colour picker starts here while no colour is chosen. */
const CUSTOM_START = "#fbbf24";

/** Adding: an enabled customer has the name. */
function existsText(name: string): string {
  return `${name} already exists. To change its rate, use Update customer in its menu.`;
}

/** Adding: a disabled customer has the name, which Enable brings back. */
function offerTitle(name: string): string {
  return `${name} is disabled. Enable it again?`;
}

/** Updating: another customer has the name. */
function takenText(other: CustomerSummary): string {
  return other.enabled
    ? `Another customer is named ${other.name}.`
    : `A disabled customer is named ${other.name}.`;
}

/** What the form holds. */
export interface CustomerValues {
  name: string;
  color: string | null;
  expected: string;
  rate: string;
  from: string;
  tracker: TrackerValue;
}

/**
 * What was typed into the form, kept while a form opened from it (the
 * Trackers drawer) is open, so that its back arrow shows it again.
 */
export interface CustomerDraft {
  /** The values changed; the rest are the customer's own. */
  edits: Partial<CustomerValues>;
  /** Change rate as typed (Update customer); closed when left out. */
  rate?: RateDraft;
  /** Something is changed: closing the form opened from it asks first. */
  dirty: boolean;
  /**
   * The tracker picked in the form when it opened another, its own or one
   * chosen; null for none. A tracker added there is picked only for none
   * (decision 49, Q20).
   */
  tracker: string | null;
}

/** Which Trackers form the TRACKER section opens: the list, or Add tracker. */
export type TrackersOpening = "list" | "add";

/** The query keys this form reads. */
const CUSTOMERS_KEY = ["customers"] as const;
function customerKey(id: number) {
  return ["customer", id] as const;
}

/** Expected work: none (empty), a percentage from 0 to 999.99, or not one. */
function parseExpected(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return "bad";
  const pct = Number(value);
  return pct <= MAX_EXPECTED ? pct : "bad";
}

/** A rate: a whole number, 0 or more, or not one. */
function parseRate(text: string): number | "bad" {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return "bad";
  const rate = Number(value);
  return Number.isSafeInteger(rate) && rate <= 2 ** 31 - 1 ? rate : "bad";
}

/** The period in force on `today`, from the periods (oldest first); the last without a day. */
function periodOn(details: CustomerDetails, today: string): RatePeriod | undefined {
  const periods = details.rates;
  const current = today
    ? periods.find((p) => p.valid_from <= today && (p.valid_to === null || today <= p.valid_to))
    : undefined;
  return current ?? periods[periods.length - 1];
}

/** The plan changes the rate periods: saving it changes a rate. */
function changesRates(plan: RatePlan): boolean {
  return (
    plan.before.length !== plan.after.length ||
    plan.before.some(
      (p, i) =>
        p.valid_from !== plan.after[i].valid_from ||
        p.valid_to !== plan.after[i].valid_to ||
        p.wage !== plan.after[i].wage,
    )
  );
}

/** The notification's "· 26 entries re-priced"; nothing for none. */
function repricedText(count: number): string {
  if (!count) return "";
  return ` · ${count} ${count === 1 ? "entry" : "entries"} re-priced`;
}

/** `value` once it has stayed the same for `ms`: the typing paused. */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** The tracker part as the server stores it. */
interface SavedTracker {
  tracker: string | null;
  project: string | null;
  extras: string[];
}

/**
 * The tracker part as add_customer and change_customer store it
 * (_tracker_settings): no tracker projects without a tracker, the main one
 * trimmed (null for none), the more ones each trimmed, once, in order, without
 * blanks and without the main one.
 */
function savedTracker({ tracker, project, extras }: TrackerValue): SavedTracker {
  if (tracker === null) return { tracker, project: null, extras: [] };
  const main = project.trim() || null;
  const more = extras.map((extra) => extra.trim()).filter((extra) => extra && extra !== main);
  return { tracker, project: main, extras: [...new Set(more)] };
}

function sameTracker(a: SavedTracker, b: SavedTracker): boolean {
  return a.tracker === b.tracker && a.project === b.project && sameList(a.extras, b.extras);
}

/** The tracker part of a customer as loaded. */
function trackerOf(details: CustomerDetails): TrackerValue {
  return {
    tracker: details.tracker,
    project: details.tracker_project ?? "",
    extras: details.extra_tracker_projects,
  };
}

/** The values a customer starts from: an update's, or empty with today's date. */
function startingValues(details: CustomerDetails | undefined, today: string): CustomerValues {
  if (!details) {
    return {
      name: "",
      color: null,
      expected: "",
      rate: "",
      from: today,
      tracker: { tracker: null, project: "", extras: [] },
    };
  }
  return {
    name: details.name,
    color: details.color,
    expected: details.expected_work_pct === null ? "" : String(details.expected_work_pct),
    rate: "",
    from: "",
    tracker: trackerOf(details),
  };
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
  colourName: {
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground3,
  },
  swatches: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
  },
  swatch: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "30px",
    height: "30px",
    padding: 0,
    borderRadius: "50%",
    border: "2px solid transparent",
    boxShadow: `inset 0 0 0 2px ${tokens.colorNeutralBackground1}`,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground3,
    cursor: "pointer",
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
    },
  },
  picked: {
    borderTopColor: tokens.colorNeutralForeground1,
    borderRightColor: tokens.colorNeutralForeground1,
    borderBottomColor: tokens.colorNeutralForeground1,
    borderLeftColor: tokens.colorNeutralForeground1,
  },
  plain: { boxShadow: `inset 0 0 0 1px ${tokens.colorNeutralStroke1}` },
  customInput: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    margin: 0,
    padding: 0,
    border: "none",
    opacity: 0,
    cursor: "pointer",
  },
  expected: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  expectedInput: { width: "96px" },
  after: { color: tokens.colorNeutralForeground2 },
  section: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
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
  rateRow: {
    display: "flex",
    flexWrap: "wrap",
    gap: "10px 12px",
  },
  rateInput: { width: "110px" },
  dateInput: { width: "156px" },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
});

/** Save: an add, an update or an enable, with the form's request id. */
function useSaveCustomer(customerId: number | undefined) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: async (
      save:
        | { kind: "add"; values: CustomerValues }
        | { kind: "update"; values: CustomerValues; colorPicked: boolean; rate?: RateChange }
        | { kind: "enable"; id: number },
    ): Promise<SavedCustomer | UpdatedCustomer> => {
      if (save.kind === "enable") {
        return api.post("/api/customers/{customer_id}/enable", {
          path: { customer_id: save.id },
          body: requestId.stamp(`POST /api/customers/${save.id}/enable`, {}),
        });
      }
      const { values } = save;
      const expected = parseExpected(values.expected);
      // As the server stores it: without a tracker, no tracker projects.
      const tracker = savedTracker(values.tracker);
      const common = {
        name: values.name.trim(),
        expected_work_pct: expected === "bad" ? null : expected,
        tracker: tracker.tracker,
        tracker_project: tracker.project,
        extra_tracker_projects: tracker.extras,
      };
      if (save.kind === "add") {
        return api.post("/api/customers", {
          body: requestId.stamp("POST /api/customers", {
            ...common,
            color: values.color,
            wage: Number(values.rate.trim()),
            valid_from: values.from,
          }),
        });
      }
      const id = customerId ?? 0;
      return api.put("/api/customers/{customer_id}", {
        path: { customer_id: id },
        body: requestId.stamp(`PUT /api/customers/${id}`, {
          ...common,
          // The colour only once one is picked: left out, the stored one stays (C14's none too).
          ...(save.colorPicked && { color: values.color }),
          rate: save.rate,
        }),
      });
    },
    onSettled: (saved, error) => {
      requestId.settle(error);
      const keys: QueryKey[] = [["time"], CUSTOMERS_KEY, ["tracker-projects"], ["rate-preview"]];
      const id = saved?.id ?? customerId;
      if (id !== undefined) keys.push(customerKey(id));
      return Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
    },
  });
}

export interface CustomerFormProps {
  /** The customer to update; none to add one. */
  customer?: TimeCustomer;
  onClose: () => void;
  /** Opened from another form: its back arrow returns there. */
  onBack?: () => void;
  /** What was typed into it before it opened another form: it starts from that. */
  kept?: CustomerDraft;
  /**
   * Opens the Trackers list or Add tracker in its place, handing over what
   * was typed into it ("Manage trackers", "Add a tracker"); without it the
   * section offers neither.
   */
  onOpenTrackers?: (kept: CustomerDraft, opening: TrackersOpening) => void;
}

export function CustomerForm({
  customer,
  onClose,
  onBack,
  kept,
  onOpenTrackers,
}: CustomerFormProps) {
  const styles = useStyles();
  const formId = useId();
  const adding = customer === undefined;

  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const customers = useQuery({
    queryKey: CUSTOMERS_KEY,
    queryFn: ({ signal }) => api.get("/api/customers", { signal }),
  });
  const details = useQuery({
    queryKey: customerKey(customer?.id ?? 0),
    queryFn: ({ signal }) =>
      api.get("/api/customers/{customer_id}", {
        path: { customer_id: customer?.id ?? 0 },
        signal,
      }),
    enabled: !adding,
  });
  const trackers = useQuery({
    queryKey: ["trackers"],
    queryFn: ({ signal }) => api.get("/api/trackers", { signal }),
  });

  const today = todayIn(me.data?.timezone);
  const own = adding ? undefined : details.data;
  const initial = startingValues(own, today);
  // What was changed, kept across the Trackers drawer; the rest is the customer's own
  // (an update's, once loaded).
  const [edits, setEdits] = useState<Partial<CustomerValues>>(kept?.edits ?? {});
  const values: CustomerValues = { ...initial, ...edits };
  const edit = (changes: Partial<CustomerValues>) =>
    setEdits((current) => ({ ...current, ...changes }));
  const [error, setError] = useState<string | null>(null);
  const save = useSaveCustomer(customer?.id);
  // The rate change being typed, and the questions in the footer: Save's
  // (it re-prices entries) and the rate history's (removing a change).
  const [draft, setDraft] = useState<RateDraft>(kept?.rate ?? CLOSED);
  const [askingSave, setAskingSave] = useState(false);
  const [rateQuestion, setRateQuestion] = useState<Confirmation | null>(null);
  const busy = save.isPending || (rateQuestion?.busy ?? false);
  // While a question shows, the form waits for its answer.
  const frozen = busy || askingSave || rateQuestion !== null;

  const trimmed = values.name.trim();
  const clash = trimmed
    ? customers.data?.customers.find((c) => c.name === trimmed && c.id !== customer?.id)
    : undefined;
  let taken: string | undefined;
  if (clash && adding) taken = clash.enabled ? existsText(clash.name) : undefined;
  else if (clash) taken = takenText(clash);
  // Adding a disabled customer's name offers to enable it again instead.
  const offer = adding && clash !== undefined && !clash.enabled ? clash : undefined;

  const expected = parseExpected(values.expected);
  const rate = parseRate(values.rate);
  const fromOk = /^\d{4}-\d{2}-\d{2}$/.test(values.from);
  // Adding waits for the user's zone (today's date comes from it, C4), updating for the customer.
  const loaded = customers.data !== undefined && (adding ? me.data !== undefined : own !== undefined);

  const changed =
    adding ||
    (own !== undefined &&
      (trimmed !== own.name ||
        values.color !== own.color ||
        expected !== own.expected_work_pct ||
        !sameTracker(savedTracker(values.tracker), savedTracker(trackerOf(own)))));
  // Updating: the rate typed, its preview once the typing pauses, and
  // whether that preview is of what is typed now.
  const current = own ? periodOn(own, today) : undefined;
  const newRate = parseRate(draft.rate);
  const draftFromOk = isPickedDay(draft.from);
  const asked = !adding && draft.open && newRate !== "bad" && draftFromOk;
  const askedKey = asked ? `${newRate} ${draft.from}` : "";
  const settledKey = useSettled(askedKey, PREVIEW_DELAY_MS);
  const [settledWage, settledFrom] = settledKey.split(" ");
  const preview = useQuery({
    queryKey: ["rate-preview", customer?.id ?? 0, Number(settledWage), settledFrom],
    queryFn: ({ signal }) =>
      api.post("/api/customers/{customer_id}/rate-preview", {
        path: { customer_id: customer?.id ?? 0 },
        body: { wage: Number(settledWage), valid_from: settledFrom },
        signal,
      }),
    enabled: !adding && settledKey !== "",
    // The line keeps the last answer while the next is asked.
    placeholderData: keepPreviousData,
  });
  const plan = asked ? preview.data : undefined;
  const planNow =
    plan && plan.wage === newRate && plan.valid_from === draft.from ? plan : undefined;
  const rateChange = planNow && changesRates(planNow) ? planNow : undefined;
  const planError =
    asked && preview.isError && !(preview.error instanceof SignedOutError)
      ? errorMessage(preview.error)
      : null;
  // An open Change rate saves only a rate that is one, once its preview is known.
  const rateReady = !draft.open || planNow !== undefined;

  const valid =
    trimmed !== "" && !taken && expected !== "bad" && (!adding || (rate !== "bad" && fromOk));
  const canSave =
    loaded && valid && (changed || rateChange !== undefined) && rateReady && !offer && !frozen;
  const startRate = current ? String(current.wage) : "";
  const dirty =
    Object.entries(edits).some(([key, value]) => {
      const start = initial[key as keyof CustomerValues];
      return JSON.stringify(value) !== JSON.stringify(start);
    }) ||
    (draft.open && (draft.rate !== startRate || draft.from !== today));
  // The TRACKER section's way to the Trackers drawer: what is typed goes with it.
  const openTrackers =
    onOpenTrackers &&
    ((opening: TrackersOpening) =>
      onOpenTrackers({ edits, rate: draft, dirty, tracker: values.tracker.tracker }, opening));

  const done = (saved: SavedCustomer, text: string) => {
    notify(text + (saved.tracker_restarts ? RESTARTS : ""), "success");
    onClose();
  };
  const failed = (failure: unknown) =>
    // A signed-out tab says so in its banner.
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));

  const store = () => {
    setError(null);
    if (adding) {
      save.mutate(
        { kind: "add", values },
        { onSuccess: (saved) => done(saved, `${saved.name} added`), onError: failed },
      );
      return;
    }
    const rateSaved = rateChange && { wage: rateChange.wage, valid_from: rateChange.valid_from };
    save.mutate(
      { kind: "update", values, colorPicked: "color" in edits, rate: rateSaved },
      {
        onSuccess: (saved) => {
          const repriced = "entries_repriced" in saved ? saved.entries_repriced : 0;
          done(saved, `${saved.name} updated${repricedText(repriced)}`);
        },
        onError: (failure) => {
          setAskingSave(false);
          failed(failure);
        },
      },
    );
  };
  const submit = () => {
    if (!canSave) return;
    // Re-pricing logged time asks first.
    if (rateChange && rateChange.entries > 0) setAskingSave(true);
    else store();
  };
  const saveQuestion: Confirmation | null =
    askingSave && rateChange
      ? {
          title: `Change the hourly rate of ${own?.name ?? customer?.name}?`,
          children: <RateChangeSummary plan={rateChange} />,
          confirmLabel: "Change rate",
          busy: save.isPending,
          onCancel: () => setAskingSave(false),
          onConfirm: store,
        }
      : null;
  const enableAgain = (id: number) => {
    if (busy) return;
    setError(null);
    save.mutate(
      { kind: "enable", id },
      { onSuccess: (saved) => done(saved, `${saved.name} enabled again`), onError: failed },
    );
  };
  const enable = () => {
    if (offer) enableAgain(offer.id);
  };
  // Adding: the disabled customers, each with its colour, to enable one again.
  const disabled = adding ? (customers.data?.customers ?? []).filter((c) => !c.enabled) : [];

  const loadFailure = [me, customers, details, trackers].find(
    (query) => query.isError && !(query.error instanceof SignedOutError),
  );
  const loading = customers.isPending || (!adding && details.isPending);
  const known = SWATCHES.find((swatch) => swatch.color === values.color);
  const custom = values.color !== null && !known;
  const colourName = values.color === null ? "none" : (known?.name ?? values.color);
  const currency = own?.currency ?? customer?.currency ?? "SEK";

  return (
    <FormDrawer
      title={adding ? ADD_TITLE : UPDATE_TITLE}
      sub={adding ? ADD_SUB : customer.name}
      dot={values.color}
      width={480}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      onBack={onBack}
      confirmation={saveQuestion ?? rateQuestion}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          {offer ? (
            <Button appearance="primary" disabled={busy} onClick={enable}>
              {`Enable ${offer.name}`}
            </Button>
          ) : (
            <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
              {adding ? "Add" : "Save"}
            </Button>
          )}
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
        <Field
          label="Name"
          validationState={taken ? "error" : "none"}
          validationMessage={taken}
        >
          <Input
            value={values.name}
            placeholder={NAME_PLACEHOLDER}
            disabled={frozen || (!adding && own === undefined)}
            onChange={(_, data) => edit({ name: data.value })}
          />
        </Field>

        {offer && (
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>
              <MessageBarTitle>{offerTitle(offer.name)}</MessageBarTitle>
              {ENABLE_NOTE}
            </MessageBarBody>
          </MessageBar>
        )}

        {!offer && (
          <>
            <div role="group" aria-label="Colour" className={styles.group}>
              <span className={styles.label}>
                Colour <span className={styles.colourName}>· {colourName}</span>
              </span>
              <div className={styles.swatches}>
                {SWATCHES.map((swatch) => (
                  <button
                    key={swatch.color}
                    type="button"
                    className={mergeClasses(
                      styles.swatch,
                      values.color === swatch.color && styles.picked,
                    )}
                    style={{ backgroundColor: swatch.color }}
                    aria-label={swatch.name}
                    aria-pressed={values.color === swatch.color}
                    title={swatch.name}
                    disabled={frozen}
                    onClick={() => edit({ color: swatch.color })}
                  />
                ))}
                <button
                  type="button"
                  className={mergeClasses(
                    styles.swatch,
                    values.color === null && styles.picked,
                  )}
                  aria-label="No colour"
                  aria-pressed={values.color === null}
                  title="No colour"
                  disabled={frozen}
                  onClick={() => edit({ color: null })}
                >
                  <Icon name="block" size={22} strokeWidth={1.5} />
                </button>
                <label
                  className={mergeClasses(styles.swatch, styles.plain, custom && styles.picked)}
                  style={custom ? { backgroundColor: values.color ?? undefined } : undefined}
                  title="Custom colour"
                >
                  {!custom && <Icon name="plus" size={16} strokeWidth={2} />}
                  <input
                    type="color"
                    className={styles.customInput}
                    aria-label="Custom colour"
                    value={values.color ?? CUSTOM_START}
                    disabled={frozen}
                    onChange={(event) => edit({ color: event.target.value.toLowerCase() })}
                  />
                </label>
              </div>
            </div>

            <Field
              label="Expected work"
              validationState={expected === "bad" ? "error" : "none"}
              validationMessage={expected === "bad" ? BAD_EXPECTED : undefined}
            >
              {(fieldProps) => (
                <div className={styles.expected}>
                  <Input
                    {...fieldProps}
                    className={styles.expectedInput}
                    type="number"
                    min={0}
                    max={MAX_EXPECTED}
                    inputMode="decimal"
                    placeholder="0"
                    value={values.expected}
                    disabled={frozen || (!adding && own === undefined)}
                    onChange={(_, data) => edit({ expected: data.value })}
                  />
                  <span className={styles.after}>% of your time</span>
                </div>
              )}
            </Field>

            <div className={styles.section}>
              <div className={styles.heading}>Hourly rate</div>
              {adding ? (
                <>
                  <div className={styles.rateRow}>
                    <Field
                      label={RATE_LABEL}
                      validationState={values.rate !== "" && rate === "bad" ? "error" : "none"}
                      validationMessage={values.rate !== "" && rate === "bad" ? BAD_RATE : undefined}
                    >
                      <Input
                        className={styles.rateInput}
                        type="number"
                        min={0}
                        inputMode="numeric"
                        placeholder="e.g. 1000"
                        value={values.rate}
                        disabled={frozen}
                        onChange={(_, data) => edit({ rate: data.value })}
                      />
                    </Field>
                    <Field label="From">
                      <Input
                        className={styles.dateInput}
                        type="date"
                        value={values.from}
                        disabled={frozen}
                        onChange={(_, data) => edit({ from: data.value })}
                      />
                    </Field>
                  </div>
                  <div className={styles.note}>{NEW_CURRENCY_NOTE}</div>
                </>
              ) : (
                own && (
                  <RateSection
                    customerId={own.id}
                    currency={currency}
                    periods={own.rates}
                    current={current}
                    draft={draft}
                    onOpen={() => setDraft({ open: true, rate: startRate, from: today })}
                    onDraft={setDraft}
                    plan={plan}
                    planError={planError}
                    rateError={draft.rate !== "" && newRate === "bad" ? BAD_RATE : undefined}
                    fromError={draft.open && !draftFromOk ? BAD_FROM : undefined}
                    disabled={frozen}
                    onAsk={setRateQuestion}
                    onError={setError}
                  />
                )
              )}
            </div>

            <TrackerFields
              key={own ? "loaded" : "loading"}
              value={values.tracker}
              onChange={(tracker) => edit({ tracker })}
              trackers={trackers.data?.trackers}
              disabled={frozen || (!adding && own === undefined)}
              defaultOpen={kept ? true : undefined}
              onManage={openTrackers && (() => openTrackers("list"))}
              onAddTracker={openTrackers && (() => openTrackers("add"))}
            />

            {disabled.length > 0 && (
              <EnableList
                title={DISABLED_CUSTOMERS}
                note={DISABLED_CUSTOMERS_NOTE}
                items={disabled}
                disabled={frozen}
                onEnable={enableAgain}
              />
            )}
          </>
        )}

        {loading && <Spinner size="tiny" label="Loading…" />}
        {loadFailure && (
          <MessageBar intent="error">
            <MessageBarBody>{errorMessage(loadFailure.error)}</MessageBarBody>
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
