/**
 * The customer form (spec next-ui-build-2, ticket 04; decisions 31 and 32;
 * the mockup's Drawer mode, 480 px), Add customer and Update customer in
 * one: the name, the colour (eight swatches, None, or a custom colour), the
 * expected work %, the hourly rate and the TRACKER section (TrackerFields).
 *
 * Adding takes a rate and its first day, "From", today in the user's zone
 * (/api/me: Save waits for it, C4); a new customer is in SEK, as today.
 * Updating shows the customer's currency beside its rate, never editable;
 * changing the rate is ticket 05's.
 *
 * Every customer, enabled or not (GET /api/customers), says as you type
 * whether the name is taken: adding an enabled customer's name is refused
 * ("X already exists. To change its rate, use Update customer in its menu."),
 * a disabled one's offers "Enable X" in Save's place, which brings it back
 * with its settings and rates and no rate change; updating refuses any other
 * customer's name. Names count as the server counts them: spaces around them
 * dropped, letter case as typed. Save waits for that list (and an update for
 * its customer, GET /api/customers/{id}), and stays disabled while the name is
 * empty or taken, a value is not one, or, when updating, nothing changed.
 *
 * Saving adds (POST /api/customers), updates (PUT /api/customers/{id}) or
 * enables (POST /api/customers/{id}/enable), each with a request id (C2). It
 * notifies "<name> added", "<name> updated" or "<name> enabled again", with
 * "· your tracker connection restarts" when the server says it does, and the
 * cards load again; a refusal keeps the form open with its message.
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
import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { useRequestId } from "../timers/useTimers";
import { FormDrawer } from "./FormDrawer";
import { TrackerFields, type TrackerValue } from "./TrackerFields";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type CustomerSummary = components["schemas"]["CustomerSummary"];
type CustomerDetails = components["schemas"]["CustomerDetails"];
type SavedCustomer = components["schemas"]["SavedCustomer"];

export const ADD_TITLE = "Add customer";
export const UPDATE_TITLE = "Update customer";
export const ADD_SUB = "A new customer";
export const NAME_PLACEHOLDER = "e.g. Brightwater Logistics";
export const RATE_LABEL = "Rate (SEK/h)";
export const NEW_CURRENCY_NOTE = "A new customer is in SEK, as today.";
export const ENABLE_NOTE =
  "It comes back with its projects, settings and hourly rates as they were. No rate changes.";
export const RESTARTS = " · your tracker connection restarts";
export const BAD_EXPECTED = "Expected work is a percentage from 0 to 100.";
export const BAD_RATE = "A rate is a whole number, 0 or more.";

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
interface Values {
  name: string;
  color: string | null;
  expected: string;
  rate: string;
  from: string;
  tracker: TrackerValue;
}

/** The query keys this form reads. */
const CUSTOMERS_KEY = ["customers"] as const;
function customerKey(id: number) {
  return ["customer", id] as const;
}

/** Today in `zone` (an IANA name), YYYY-MM-DD; "" while it is not known. */
function todayIn(zone: string | undefined): string {
  if (!zone) return "";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    return `${part("year")}-${part("month")}-${part("day")}`;
  } catch {
    return ""; // a zone this browser does not know: the date is picked by hand
  }
}

/** Expected work: none (empty), a percentage from 0 to 100, or not one. */
function parseExpected(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d+(\.\d{1,2})?$/.test(value)) return "bad";
  const pct = Number(value);
  return pct <= 100 ? pct : "bad";
}

/** A rate: a whole number, 0 or more, or not one. */
function parseRate(text: string): number | "bad" {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return "bad";
  const rate = Number(value);
  return Number.isSafeInteger(rate) && rate <= 2 ** 31 - 1 ? rate : "bad";
}

/** "1050" → "1 050": thousands apart by a thin space, as the mockup shows rates. */
function groupThousands(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** The rate in force on `today`, from the periods (oldest first); the last without a day. */
function rateOn(details: CustomerDetails, today: string): number | null {
  const periods = details.rates;
  if (!periods.length) return null;
  const current = today
    ? periods.find((p) => p.valid_from <= today && (p.valid_to === null || today <= p.valid_to))
    : undefined;
  return (current ?? periods[periods.length - 1]).wage;
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, i) => item === b[i]);
}

/** The values a customer starts from: an update's, or empty with today's date. */
function startingValues(details: CustomerDetails | undefined, today: string): Values {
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
    tracker: {
      tracker: details.tracker,
      project: details.tracker_project ?? "",
      extras: details.extra_tracker_projects,
    },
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
  rateNow: {
    display: "flex",
    alignItems: "baseline",
    flexWrap: "wrap",
    gap: "4px 8px",
  },
  rateValue: {
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
  },
});

/** Save: an add, an update or an enable, with the form's request id. */
function useSaveCustomer(customerId: number | undefined) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: async (
      save:
        | { kind: "add"; values: Values }
        | { kind: "update"; values: Values }
        | { kind: "enable"; id: number },
    ): Promise<SavedCustomer> => {
      if (save.kind === "enable") {
        return api.post("/api/customers/{customer_id}/enable", {
          path: { customer_id: save.id },
          body: { request_id: requestId.take() },
        });
      }
      const { values } = save;
      const expected = parseExpected(values.expected);
      const { tracker, project, extras } = values.tracker;
      const main = project.trim();
      const common = {
        name: values.name.trim(),
        color: values.color,
        expected_work_pct: expected === "bad" ? null : expected,
        tracker,
        tracker_project: main || null,
        // The main project is never one of the more.
        extra_tracker_projects: extras.filter((extra) => extra !== main),
      };
      if (save.kind === "add") {
        return api.post("/api/customers", {
          body: {
            ...common,
            // A new customer without a tracker has no tracker projects.
            ...(tracker === null && { tracker_project: null, extra_tracker_projects: [] }),
            wage: Number(values.rate.trim()),
            valid_from: values.from,
            request_id: requestId.take(),
          },
        });
      }
      return api.put("/api/customers/{customer_id}", {
        path: { customer_id: customerId ?? 0 },
        body: { ...common, request_id: requestId.take() },
      });
    },
    onSettled: (saved, error) => {
      requestId.settle(error);
      const keys: QueryKey[] = [["time"], CUSTOMERS_KEY, ["tracker-projects"]];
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
}

export function CustomerForm({ customer, onClose, onBack }: CustomerFormProps) {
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
  // What was changed; the rest is the customer's own (an update's, once loaded).
  const [edits, setEdits] = useState<Partial<Values>>({});
  const values: Values = { ...initial, ...edits };
  const edit = (changes: Partial<Values>) => setEdits((current) => ({ ...current, ...changes }));
  const [error, setError] = useState<string | null>(null);
  const save = useSaveCustomer(customer?.id);
  const busy = save.isPending;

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

  const project = values.tracker.project.trim();
  const changed =
    adding ||
    (own !== undefined &&
      (trimmed !== own.name ||
        values.color !== own.color ||
        expected !== own.expected_work_pct ||
        values.tracker.tracker !== own.tracker ||
        project !== (own.tracker_project ?? "") ||
        !sameList(
          values.tracker.extras.filter((extra) => extra !== project),
          own.extra_tracker_projects,
        )));
  const valid =
    trimmed !== "" && !taken && expected !== "bad" && (!adding || (rate !== "bad" && fromOk));
  const canSave = loaded && valid && changed && !offer && !busy;
  const dirty = Object.entries(edits).some(([key, value]) => {
    const start = initial[key as keyof Values];
    return JSON.stringify(value) !== JSON.stringify(start);
  });

  const done = (saved: SavedCustomer, text: string) => {
    notify(text + (saved.tracker_restarts ? RESTARTS : ""), "success");
    onClose();
  };
  const failed = (failure: unknown) =>
    // A signed-out tab says so in its banner.
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));

  const submit = () => {
    if (!canSave) return;
    setError(null);
    save.mutate(adding ? { kind: "add", values } : { kind: "update", values }, {
      onSuccess: (saved) => done(saved, `${saved.name} ${adding ? "added" : "updated"}`),
      onError: failed,
    });
  };
  const enable = () => {
    if (!offer || busy) return;
    setError(null);
    save.mutate(
      { kind: "enable", id: offer.id },
      { onSuccess: (saved) => done(saved, `${saved.name} enabled again`), onError: failed },
    );
  };

  const loadFailure = [me, customers, details, trackers].find(
    (query) => query.isError && !(query.error instanceof SignedOutError),
  );
  const loading = customers.isPending || (!adding && details.isPending);
  const known = SWATCHES.find((swatch) => swatch.color === values.color);
  const custom = values.color !== null && !known;
  const colourName = values.color === null ? "none" : (known?.name ?? values.color);
  const currency = own?.currency ?? customer?.currency ?? "SEK";
  const rateNow = own ? rateOn(own, today) : null;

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
            autoFocus
            disabled={busy || (!adding && own === undefined)}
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
                    disabled={busy}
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
                  disabled={busy}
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
                    disabled={busy}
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
                    max={100}
                    inputMode="decimal"
                    placeholder="0"
                    value={values.expected}
                    disabled={busy || (!adding && own === undefined)}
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
                        disabled={busy}
                        onChange={(_, data) => edit({ rate: data.value })}
                      />
                    </Field>
                    <Field label="From">
                      <Input
                        className={styles.dateInput}
                        type="date"
                        value={values.from}
                        disabled={busy}
                        onChange={(_, data) => edit({ from: data.value })}
                      />
                    </Field>
                  </div>
                  <div className={styles.note}>{NEW_CURRENCY_NOTE}</div>
                </>
              ) : (
                <div className={styles.rateNow}>
                  {rateNow !== null && (
                    <span className={styles.rateValue}>{groupThousands(rateNow)}</span>
                  )}
                  <span>{`${currency}/h`}</span>
                </div>
              )}
            </div>

            <TrackerFields
              key={own ? "loaded" : "loading"}
              value={values.tracker}
              onChange={(tracker) => edit({ tracker })}
              trackers={trackers.data?.trackers}
              disabled={busy || (!adding && own === undefined)}
            />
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
