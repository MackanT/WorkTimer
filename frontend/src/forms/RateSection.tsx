/**
 * The customer form's hourly rate when updating (spec next-ui-build-2, ticket
 * 05; decision 31; the mockup's Drawer mode): the rate in force today, "1 050
 * SEK/h since 5 Nov 2026", over one "Rate history" table (From, To, Rate).
 *
 * "Change rate" opens New rate and From (the rate in force and today, the
 * user's) and "Keep the rate", which closes them again. Under them one line
 * says what saving re-prices, from the server's preview of the typed rate
 * (POST /api/customers/{id}/rate-preview, which the form asks as you type):
 * "Saving re-prices 26 entries (5 Nov 2026 – 18 Dec 2026): +3 050 SEK.",
 * "Saving re-prices no entries." or, for the rate already in force then,
 * "That is already the rate from then: nothing changes." While a change is
 * typed the table shows the history after saving, its new periods marked NEW
 * and those it changes CHANGED. The form saves the rate with the rest.
 *
 * Each change after the first has ✕ while no change is typed: it asks in the
 * drawer's footer what removing it does (the preview of the earlier period's
 * rate from its day) and then saves at once (POST
 * /api/customers/{id}/rates/remove, with a request id), as today's form does.
 *
 * Numbers as the mockup and today's app show them: rates in whole units with
 * their thousands apart ("1 050 SEK/h"), a difference with its sign ("+3 050
 * SEK", "−120 SEK"), days as "5 Nov 2026".
 */
import { Button, Field, Input, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { AMBER, slate } from "../theme";
import { roundHalfEven } from "../time/format";
import { useRequestId } from "../timers/useTimers";
import type { Confirmation } from "./FormDrawer";

type RatePeriod = components["schemas"]["RatePeriod"];
type RatePlan = components["schemas"]["RatePlan"];

export const HISTORY = "Rate history";
export const HISTORY_AFTER = "Rate history after saving";
export const CHANGE_RATE = "Change rate";
export const KEEP_RATE = "Keep the rate";
export const NO_CHANGE = "That is already the rate from then: nothing changes.";
export const NOTHING_REPRICED = "Saving re-prices no entries.";
export const REMOVE_HINT = "Remove this change: the earlier rate applies again";
export const WORKING_OUT = "Working out what it re-prices…";
/** Today's note about invoiced time (src/pages/add_data.py, _INVOICED_NOTE). */
export const INVOICED_NOTE =
  "Reports and the Time Tracker show the new amounts, also for time already invoiced.";

/** A rate change being typed: closed, or New rate and From as typed. */
export interface RateDraft {
  open: boolean;
  rate: string;
  from: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026". */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/**
 * "1050" → "1 050": thousands apart, as the mockup shows them, by a narrow
 * no-break space (as ticket 04's rate did), so a number never wraps.
 */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f");
}

/** "1 050 SEK/h". */
function rateText(wage: number, currency: string): string {
  return `${grouped(wage)} ${currency}/h`;
}

/** "1 entry", "26 entries". */
function entriesText(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

/** The re-priced entries' days: "5 Nov 2026 – 18 Dec 2026", or one day. */
function spanText(plan: RatePlan): string {
  const { first_day: first, last_day: last } = plan;
  if (!first || !last) return "";
  return first === last ? dayText(first) : `${dayText(first)} – ${dayText(last)}`;
}

/** What the costs change by, in whole units with its sign: "+3 050 SEK", "−120 SEK". */
function differenceText(plan: RatePlan): string {
  // In öre first: the two costs are exact to 2 decimals, their difference then too.
  const cents = Math.round(plan.cost_after * 100) - Math.round(plan.cost_before * 100);
  const whole = roundHalfEven(Math.abs(cents) / 100);
  const sign = cents < 0 && whole > 0 ? "−" : "+";
  return `${sign}${grouped(whole)} ${plan.currency}`;
}

function samePeriods(a: readonly RatePeriod[], b: readonly RatePeriod[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (p, i) => p.valid_from === b[i].valid_from && p.valid_to === b[i].valid_to && p.wage === b[i].wage,
    )
  );
}

/** The plan changes the rate periods: saving it changes something. */
function changes(plan: RatePlan): boolean {
  return !samePeriods(plan.before, plan.after);
}

/** The line under New rate and From: what saving re-prices. */
function effectLine(plan: RatePlan): string {
  if (!changes(plan)) return NO_CHANGE;
  if (!plan.entries) return NOTHING_REPRICED;
  return `Saving re-prices ${entriesText(plan.entries)} (${spanText(plan)}): ${differenceText(plan)}.`;
}

const useStyles = makeStyles({
  now: {
    display: "flex",
    alignItems: "baseline",
    flexWrap: "wrap",
    gap: "4px 8px",
  },
  nowRate: {
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
  },
  since: {
    fontSize: tokens.fontSizeBase300,
    color: tokens.colorNeutralForeground3,
  },
  caption: {
    marginBottom: "-4px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  captionAfter: { color: tokens.colorBrandForeground1 },
  frame: {
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: "6px",
    overflow: "hidden",
  },
  table: {
    width: "100%",
    borderCollapse: "collapse",
    fontVariantNumeric: "tabular-nums",
  },
  head: {
    padding: "6px 8px",
    backgroundColor: slate[900],
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground3,
    textAlign: "left",
  },
  cell: {
    height: "36px",
    padding: "2px 8px",
    borderTop: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    verticalAlign: "middle",
  },
  first: { paddingLeft: "12px" },
  last: { width: "30px", paddingLeft: 0, paddingRight: "4px" },
  // A NEW or CHANGED row: the accent, see-through.
  marked: {
    backgroundColor: `color-mix(in srgb, ${tokens.colorBrandBackground} 10%, transparent)`,
  },
  from: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "6px",
  },
  badge: {
    padding: "0 6px",
    borderRadius: "8px",
    backgroundColor: tokens.colorBrandBackground,
    color: slate[900],
    fontSize: "11px",
    lineHeight: "16px",
    fontWeight: tokens.fontWeightBold,
  },
  to: { color: slate[300] },
  rate: {
    textAlign: "right",
    whiteSpace: "nowrap",
    fontWeight: tokens.fontWeightSemibold,
  },
  change: { alignSelf: "flex-start" },
  box: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    padding: "12px",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: "6px",
    backgroundColor: slate[900],
  },
  fields: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "flex-end",
    gap: "10px 12px",
  },
  rateField: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  rateInput: { width: "104px" },
  dateInput: { width: "156px" },
  unit: { color: tokens.colorNeutralForeground2 },
  line: {
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    color: slate[300],
  },
  // What a save re-prices: a status colour, amber whatever the accent (D6).
  repricing: { color: AMBER },
  failed: { color: tokens.colorPaletteRedForeground1 },
  rows: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr)",
    gap: "2px 16px",
    margin: 0,
  },
  rowLabel: { color: tokens.colorNeutralForeground3 },
  rowValue: { margin: 0, fontVariantNumeric: "tabular-nums" },
  // The note about invoiced time: a status colour, amber whatever the accent (D6).
  note: {
    marginTop: "10px",
    color: AMBER,
  },
});

/** A confirmation's rows, label and value, and its note under them. */
function Summary({ rows, note }: { rows: readonly [string, string][]; note?: string }) {
  const styles = useStyles();
  return (
    <>
      <dl className={styles.rows}>
        {rows.map(([label, value]) => (
          <div key={label} style={{ display: "contents" }}>
            <dt className={styles.rowLabel}>{label}</dt>
            <dd className={styles.rowValue}>{value}</dd>
          </div>
        ))}
      </dl>
      {note && <div className={styles.note}>{note}</div>}
    </>
  );
}

/** What saving a rate change does, for the question Save asks when it re-prices entries. */
export function RateChangeSummary({ plan }: { plan: RatePlan }) {
  return (
    <Summary
      rows={[
        ["New rate", `${rateText(plan.wage, plan.currency)} from ${dayText(plan.valid_from)}`],
        ["Re-priced", `${entriesText(plan.entries)}, ${spanText(plan)}`],
        ["Change", differenceText(plan)],
      ]}
      note={INVOICED_NOTE}
    />
  );
}

/** What removing the change on `from` does: the earlier rate from then. */
function RemovalSummary({ plan }: { plan: RatePlan }) {
  const rows: [string, string][] = [
    [`From ${dayText(plan.valid_from)}`, `${rateText(plan.wage, plan.currency)}, the earlier rate`],
    ["Re-priced", plan.entries ? `${entriesText(plan.entries)}, ${spanText(plan)}` : "nothing"],
  ];
  if (plan.entries) rows.push(["Change", differenceText(plan)]);
  return <Summary rows={rows} note={plan.entries ? INVOICED_NOTE : undefined} />;
}

export interface RateSectionProps {
  customerId: number;
  currency: string;
  /** The customer's rate periods, oldest first. */
  periods: readonly RatePeriod[];
  /** The period in force today (else the last); none without periods. */
  current?: RatePeriod;
  draft: RateDraft;
  /** "Change rate" opened (prefilled by the form), "Keep the rate", typing, a removal done. */
  onOpen: () => void;
  onDraft: (draft: RateDraft) => void;
  /** The preview of the typed rate, its latest answer: shown until the next one comes. */
  plan?: RatePlan;
  /** Why the preview failed. */
  planError?: string | null;
  /** Why New rate is not one; none while it is. */
  rateError?: string;
  /** Why From is not a day; none while it is. */
  fromError?: string;
  disabled: boolean;
  /** Puts a question in the drawer's footer; null takes it away. */
  onAsk: (question: Confirmation | null) => void;
  /** Says in the form what went wrong; null clears it. */
  onError: (message: string | null) => void;
}

export function RateSection({
  customerId,
  currency,
  periods,
  current,
  draft,
  onOpen,
  onDraft,
  plan,
  planError,
  rateError,
  fromError,
  disabled,
  onAsk,
  onError,
}: RateSectionProps) {
  const styles = useStyles();
  const captionId = useId();
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  const remove = useMutation({
    mutationFn: (validFrom: string) =>
      api.post("/api/customers/{customer_id}/rates/remove", {
        path: { customer_id: customerId },
        body: requestId.stamp(`POST /api/customers/${customerId}/rates/remove`, {
          valid_from: validFrom,
        }),
      }),
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all(
        [["customer", customerId], ["time"], ["rate-preview"]].map((queryKey) =>
          queryClient.invalidateQueries({ queryKey }),
        ),
      );
    },
  });

  const shown = draft.open ? plan : undefined;
  const pending = shown !== undefined && changes(shown);
  const rows = pending ? shown.after : periods;

  const failed = (failure: unknown) => {
    onAsk(null);
    // A signed-out tab says so in its banner.
    onError(failure instanceof SignedOutError ? null : errorMessage(failure));
  };

  /** ✕ on the period at `index`: ask what removing it does, then remove it. */
  const askRemove = async (index: number) => {
    const period = periods[index];
    const earlier = periods[index - 1];
    const title = `Remove the rate change on ${dayText(period.valid_from)}?`;
    const cancel = () => onAsk(null);
    onError(null);
    onAsk({
      title,
      children: WORKING_OUT,
      confirmLabel: "Remove",
      danger: true,
      busy: true,
      onConfirm: () => {},
      onCancel: cancel,
    });
    let effect: RatePlan;
    try {
      effect = await api.post("/api/customers/{customer_id}/rate-preview", {
        path: { customer_id: customerId },
        body: { wage: earlier.wage, valid_from: period.valid_from },
      });
    } catch (failure) {
      failed(failure);
      return;
    }
    const question: Confirmation = {
      title,
      children: <RemovalSummary plan={effect} />,
      confirmLabel: "Remove",
      danger: true,
      onCancel: cancel,
      onConfirm: () => {
        onAsk({ ...question, busy: true });
        remove.mutate(period.valid_from, {
          onSuccess: (done) => {
            notify(
              `Rate change on ${dayText(period.valid_from)} removed` +
                (done.entries ? ` · ${entriesText(done.entries)} re-priced` : ""),
              "success",
            );
            onAsk(null);
            onDraft({ open: false, rate: "", from: "" });
          },
          onError: failed,
        });
      },
    };
    onAsk(question);
  };

  return (
    <>
      {current && (
        <div className={styles.now}>
          <span className={styles.nowRate}>{rateText(current.wage, currency)}</span>{" "}
          <span className={styles.since}>{`since ${dayText(current.valid_from)}`}</span>
        </div>
      )}
      <div id={captionId} className={mergeClasses(styles.caption, pending && styles.captionAfter)}>
        {pending ? HISTORY_AFTER : HISTORY}
      </div>
      <div className={styles.frame}>
        <table className={styles.table} aria-labelledby={captionId}>
          <thead>
            <tr>
              <th scope="col" className={mergeClasses(styles.head, styles.first)}>
                From
              </th>
              <th scope="col" className={styles.head}>
                To
              </th>
              <th scope="col" className={mergeClasses(styles.head, styles.rate)}>
                Rate
              </th>
              <th scope="col" className={mergeClasses(styles.head, styles.last)} />
            </tr>
          </thead>
          <tbody>
            {rows.map((period, index) => {
              const before = shown?.before ?? periods;
              const kept = before.some(
                (p) =>
                  p.valid_from === period.valid_from &&
                  p.valid_to === period.valid_to &&
                  p.wage === period.wage,
              );
              const badge =
                pending && !kept
                  ? before.some((p) => p.valid_from === period.valid_from)
                    ? "CHANGED"
                    : "NEW"
                  : null;
              const cell = mergeClasses(styles.cell, badge !== null && styles.marked);
              return (
                <tr key={period.valid_from}>
                  <td className={mergeClasses(cell, styles.first)}>
                    <span className={styles.from}>
                      {dayText(period.valid_from)}
                      {badge && <span className={styles.badge}>{badge}</span>}
                    </span>
                  </td>
                  <td className={mergeClasses(cell, styles.to)}>
                    {period.valid_to ? dayText(period.valid_to) : "ongoing"}
                  </td>
                  <td className={mergeClasses(cell, styles.rate)}>
                    {rateText(period.wage, currency)}
                  </td>
                  <td className={mergeClasses(cell, styles.last)}>
                    {!pending && index > 0 && (
                      <Button
                        appearance="subtle"
                        size="small"
                        icon={<Icon name="close" size={16} />}
                        aria-label={`Remove the rate change on ${dayText(period.valid_from)}`}
                        title={REMOVE_HINT}
                        disabled={disabled}
                        onClick={() => void askRemove(index)}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {!draft.open ? (
        <Button className={styles.change} disabled={disabled} onClick={onOpen}>
          {CHANGE_RATE}
        </Button>
      ) : (
        <div className={styles.box}>
          <div className={styles.fields}>
            <Field
              label="New rate"
              validationState={rateError ? "error" : "none"}
              validationMessage={rateError}
            >
              {(fieldProps) => (
                <div className={styles.rateField}>
                  <Input
                    {...fieldProps}
                    className={styles.rateInput}
                    type="number"
                    min={0}
                    inputMode="numeric"
                    value={draft.rate}
                    disabled={disabled}
                    onChange={(_, data) => onDraft({ ...draft, rate: data.value })}
                  />
                  <span className={styles.unit}>{`${currency}/h`}</span>
                </div>
              )}
            </Field>
            <Field
              label="From"
              validationState={fromError ? "error" : "none"}
              validationMessage={fromError}
            >
              <Input
                className={styles.dateInput}
                type="date"
                value={draft.from}
                disabled={disabled}
                onChange={(_, data) => onDraft({ ...draft, from: data.value })}
              />
            </Field>
            <Button
              appearance="subtle"
              disabled={disabled}
              onClick={() => onDraft({ open: false, rate: "", from: "" })}
            >
              {KEEP_RATE}
            </Button>
          </div>
          {planError ? (
            <div role="status" className={mergeClasses(styles.line, styles.failed)}>
              {planError}
            </div>
          ) : (
            shown && (
              <div
                role="status"
                className={mergeClasses(styles.line, pending && shown.entries > 0 && styles.repricing)}
              >
                {effectLine(shown)}
              </div>
            )
          )}
        </div>
      )}
    </>
  );
}
