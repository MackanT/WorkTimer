/**
 * The Bonus drawer (spec next-ui-build-3, ticket 09; decision 42; C11; the
 * mockup's), 440 px: the toolbar's "10 %" button beside the Bonus switch
 * opens it through FormHost.
 *
 * At the top the current bonus, large, "since <date>": the period that
 * covers today on the user's calendar (GET /api/bonus's `current`). "No bonus
 * yet" when there are no periods; "No bonus today" when there are, but none
 * covers today (the last one ended, or the first starts later): a change from
 * a later day shows in the history, not as the current one. A line on what
 * the bonus is, then its history under the heading HISTORY, styled as the
 * other drawers' section headings (ticket 16), newest first (From, To or
 * "Now", Bonus).
 *
 * "Change bonus" opens New bonus (%) and From (today in the user's zone, from
 * /api/me) with "Keep the bonus", which closes them again. Under them one
 * line says what saving does, from the server's preview of what is typed
 * (POST /api/bonus/preview, asked once the typing pauses, as the customer
 * form's rate is): "Saving re-prices 26 entries (5 Nov 2026 – 18 Dec 2026):
 * +3 050 SEK bonus." with the difference per currency (money is never
 * totalled across currencies), the server's refusal ("Pick a date after
 * 1 Oct 2026, when 10 % started.", "Your bonus is 10 % already."), or, when
 * nothing is re-priced, "Nothing tracked since then changes.": for a From
 * after today on the user's calendar the mockup's "Starts on 5 Jan 2027. Time
 * tracked before then keeps 10 %." in its place, with the bonus of the day
 * before From (decision 49's fidelity review). Save waits for the preview of
 * what is typed and is off while it is refused; a save that re-prices entries
 * asks first in the footer, with today's note about invoiced time. Saving
 * (POST /api/bonus, with a request id) closes New bonus and From, marks the
 * history NEW and CHANGED where the save changed it, says so in a
 * notification ("· N entries re-priced") and loads the cards and the
 * toolbar's button again; the drawer stays open.
 *
 * Each change after the first has ✕ while no change is being typed: it asks
 * in the footer and then removes the change at once (POST /api/bonus/remove,
 * with a request id), giving its days to the bonus before it, as the rate
 * history's ✕ does. A refusal or a failure shows above the history.
 *
 * Closing the drawer while a change is typed asks "Discard your changes?".
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { AMBER, slate } from "../theme";
import { todayIn } from "../time/clock";
import { isPickedDay, roundHalfEven } from "../time/format";
import { useRequestId } from "../timers/useTimers";
import { FormDrawer, type Confirmation } from "./FormDrawer";

type BonusPeriod = components["schemas"]["BonusPeriod"];
type BonusPlan = components["schemas"]["BonusPlan"];

export const TITLE = "Bonus";
export const SUB = "Your bonus on billed time";
export const INTRO =
  "Your share of what you bill. The Bonus switch shows it on the cards instead of hours.";
export const NO_BONUS_YET = "No bonus yet";
export const NO_BONUS_TODAY = "No bonus today";
export const HISTORY = "History";
export const CHANGE_BONUS = "Change bonus";
export const KEEP_BONUS = "Keep the bonus";
export const NOTHING_CHANGES = "Nothing tracked since then changes.";
export const BAD_PERCENT = "A bonus is a percent from 0 to 100, with at most 2 decimals.";
export const BAD_FROM = "Pick the day the bonus starts.";
export const PERCENT_PLACEHOLDER = "e.g. 12";
export const REMOVE_HINT = "Remove this change: the earlier bonus applies again";
/** Today's note about invoiced time (src/pages/add_data.py, _INVOICED_NOTE), as Change rate's. */
export const INVOICED_NOTE =
  "Reports and the Time Tracker show the new amounts, also for time already invoiced.";
export const REMOVE_NOTE = `The time tracked from then is re-priced at it. ${INVOICED_NOTE}`;

/** The query key of GET /api/bonus: this drawer's and the toolbar's button's (TimePage's). */
const BONUS_KEY = ["bonus"];
const PREVIEW_KEY = "bonus-preview";

/** How long the typing pauses before the preview is asked, in ms (the rate's). */
const PREVIEW_DELAY_MS = 300;

/** A history row's mark after a save: a period it added, or one whose days it changed. */
type Mark = "NEW" | "CHANGED";

/** A change being typed: closed, or New bonus and From as typed. */
interface Draft {
  open: boolean;
  percent: string;
  from: string;
}

const CLOSED: Draft = { open: false, percent: "", from: "" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-11-05" → "5 Nov 2026". */
function dayText(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return `${date} ${MONTHS[month - 1]} ${year}`;
}

/** A percent as the API gives it (2 decimals at most): "10", "12.5". */
function percentText(percent: number): string {
  return String(Math.round(percent * 100) / 100);
}

/** "1050" → "1 050": thousands apart by a narrow no-break space, as the rate's. */
function grouped(value: number): string {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

/** "1 entry", "26 entries". */
function entriesText(count: number): string {
  return `${count} ${count === 1 ? "entry" : "entries"}`;
}

/** "a", "a and b", "a, b and c". */
function listText(items: readonly string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The re-priced entries' days: "5 Nov 2026 – 18 Dec 2026", or one day. */
function spanText(plan: BonusPlan): string {
  const { first_day: first, last_day: last } = plan;
  if (!first || !last) return "";
  return first === last ? dayText(first) : `${dayText(first)} – ${dayText(last)}`;
}

/**
 * What the bonus changes by, per currency, in whole units with its sign:
 * "+3 050 SEK and +40 EUR".
 */
function amountsText(plan: BonusPlan): string {
  return listText(
    plan.amounts.map((amount) => {
      // In öre first: both sums are exact to 2 decimals, their difference then too.
      const cents = Math.round(amount.after * 100) - Math.round(amount.before * 100);
      const whole = roundHalfEven(Math.abs(cents) / 100);
      const sign = cents < 0 && whole > 0 ? "−" : "+";
      return `${sign}${grouped(whole)} ${amount.currency}`;
    }),
  );
}

/** "2027-01-05" → "2027-01-04". */
function dayBefore(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, date - 1)).toISOString().slice(0, 10);
}

/**
 * A change from a day after today: "Starts on 5 Jan 2027. Time tracked before
 * then keeps 10 %.", the bonus of the day before it (none without one).
 */
function startsText(plan: BonusPlan): string {
  const before = dayBefore(plan.valid_from);
  const covering = plan.before.find(
    (p) => p.valid_from <= before && (p.valid_to === null || before <= p.valid_to),
  );
  const kept = covering ? `keeps ${percentText(covering.percent)} %` : "has no bonus";
  return `Starts on ${dayText(plan.valid_from)}. Time tracked before then ${kept}.`;
}

/** The line under New bonus and From: what saving re-prices, or when a later change starts. */
function effectLine(plan: BonusPlan, today: string): string {
  if (!plan.entries) return today && plan.valid_from > today ? startsText(plan) : NOTHING_CHANGES;
  return `Saving re-prices ${entriesText(plan.entries)} (${spanText(plan)}): ${amountsText(plan)} bonus.`;
}

/** The notification's "· 26 entries re-priced"; nothing for none. */
function repricedText(count: number): string {
  return count ? ` · ${entriesText(count)} re-priced` : "";
}

/** New bonus: a percent from 0 to 100 with at most 2 decimals, nothing typed, or not one. */
function parsePercent(text: string): number | null | "bad" {
  const value = text.trim();
  if (value === "") return null;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(value)) return "bad";
  const percent = Number(value);
  return percent <= 100 ? percent : "bad";
}

/** The periods a save added (NEW) and those whose days it changed (CHANGED), by first day. */
function marksOf(plan: BonusPlan): Record<string, Mark> {
  const marks: Record<string, Mark> = {};
  for (const period of plan.after) {
    const was = plan.before.find((p) => p.valid_from === period.valid_from);
    if (!was) marks[period.valid_from] = "NEW";
    else if (was.valid_to !== period.valid_to || was.percent !== period.percent) {
      marks[period.valid_from] = "CHANGED";
    }
  }
  return marks;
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

const useStyles = makeStyles({
  now: {
    display: "flex",
    alignItems: "baseline",
    flexWrap: "wrap",
    gap: "4px 10px",
  },
  nowBonus: {
    fontSize: tokens.fontSizeHero700,
    lineHeight: tokens.lineHeightHero700,
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
  },
  since: {
    fontSize: tokens.fontSizeBase300,
    color: tokens.colorNeutralForeground3,
  },
  intro: {
    marginTop: "-8px",
    fontSize: tokens.fontSizeBase300,
    lineHeight: tokens.lineHeightBase300,
    color: slate[300],
  },
  history: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  // A section heading, as the other drawers' ("USED BY", "DISABLED CUSTOMERS").
  heading: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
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
  percent: {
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
  percentField: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
  },
  percentInput: { width: "88px" },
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

/** A question's rows, label and value, and its note under them. */
function Summary({ rows, note }: { rows: readonly [string, string][]; note: string }) {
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
      <div className={styles.note}>{note}</div>
    </>
  );
}

export interface BonusFormProps {
  onClose: () => void;
}

export function BonusForm({ onClose }: BonusFormProps) {
  const styles = useStyles();
  const formId = useId();
  const headingId = useId();
  const queryClient = useQueryClient();
  const saveRequest = useRequestId();
  const removeRequest = useRequestId();

  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const bonus = useQuery({
    queryKey: BONUS_KEY,
    queryFn: ({ signal }) => api.get("/api/bonus", { signal }),
  });
  const today = todayIn(me.data?.timezone);

  const [draft, setDraft] = useState<Draft>(CLOSED);
  // The history's marks after a save; none until one, and again once Change bonus opens.
  const [marks, setMarks] = useState<Record<string, Mark> | null>(null);
  // A question in the footer: Save's (it re-prices entries) or a ✕'s.
  const [question, setQuestion] = useState<Confirmation | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * Afterwards, also after a refusal: the bonus and the cards load again. The
   * previews are out of date too, but are asked again only when typed again:
   * asked now, the one of what was just saved would be refused ("Your bonus
   * is … already") before New bonus and From close.
   */
  const reload = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: BONUS_KEY }),
      queryClient.invalidateQueries({ queryKey: ["time"] }),
      queryClient.invalidateQueries({ queryKey: [PREVIEW_KEY], refetchType: "none" }),
    ]);
  const save = useMutation({
    mutationFn: (change: { percent: number; valid_from: string }) =>
      api.post("/api/bonus", { body: saveRequest.stamp("POST /api/bonus", change) }),
    onSettled: (_, failure) => {
      saveRequest.settle(failure);
      return reload();
    },
  });
  const remove = useMutation({
    mutationFn: (validFrom: string) =>
      api.post("/api/bonus/remove", {
        body: removeRequest.stamp("POST /api/bonus/remove", { valid_from: validFrom }),
      }),
    onSettled: (_, failure) => {
      removeRequest.settle(failure);
      return reload();
    },
  });
  const busy = save.isPending || remove.isPending;

  // The change typed, its preview once the typing pauses, and whether that
  // preview is of what is typed now.
  const percent = parsePercent(draft.percent);
  const fromOk = isPickedDay(draft.from);
  const asked = draft.open && typeof percent === "number" && fromOk;
  const askedKey = asked ? `${percent} ${draft.from}` : "";
  const settledKey = useSettled(askedKey, PREVIEW_DELAY_MS);
  const [settledPercent, settledFrom] = settledKey.split(" ");
  const preview = useQuery({
    queryKey: [PREVIEW_KEY, Number(settledPercent), settledFrom],
    queryFn: ({ signal }) =>
      api.post("/api/bonus/preview", {
        body: { percent: Number(settledPercent), valid_from: settledFrom },
        signal,
      }),
    enabled: settledKey !== "",
    // The line keeps the last answer while the next is asked.
    placeholderData: keepPreviousData,
  });
  const plan = asked ? preview.data : undefined;
  const planNow =
    plan && plan.percent === percent && plan.valid_from === draft.from ? plan : undefined;
  const planError =
    asked && preview.isError && !(preview.error instanceof SignedOutError)
      ? errorMessage(preview.error)
      : null;
  const canSave = draft.open && planNow !== undefined && !planError && !busy;
  const dirty = draft.open && (draft.percent !== "" || draft.from !== today);

  const failed = (failure: unknown) => {
    setQuestion(null);
    // A signed-out tab says so in its banner.
    setError(failure instanceof SignedOutError ? null : errorMessage(failure));
  };

  const store = (change: BonusPlan) => {
    setError(null);
    save.mutate(
      { percent: change.percent, valid_from: change.valid_from },
      {
        onSuccess: (done) => {
          notify(
            `Bonus ${percentText(done.percent)} % from ${dayText(done.valid_from)} saved` +
              repricedText(done.entries),
            "success",
          );
          setQuestion(null);
          setDraft(CLOSED);
          setMarks(marksOf(done));
        },
        onError: failed,
      },
    );
  };
  const submit = () => {
    if (!canSave || !planNow) return;
    if (!planNow.entries) {
      store(planNow);
      return;
    }
    // Re-pricing logged time asks first.
    const asking: Confirmation = {
      title: `Change your bonus to ${percentText(planNow.percent)} %?`,
      children: (
        <Summary
          rows={[
            ["New bonus", `${percentText(planNow.percent)} % from ${dayText(planNow.valid_from)}`],
            ["Re-priced", `${entriesText(planNow.entries)}, ${spanText(planNow)}`],
            ["Change", `${amountsText(planNow)} bonus`],
          ]}
          note={INVOICED_NOTE}
        />
      ),
      confirmLabel: CHANGE_BONUS,
      onCancel: () => setQuestion(null),
      onConfirm: () => {
        setQuestion({ ...asking, busy: true });
        store(planNow);
      },
    };
    setQuestion(asking);
  };

  /** ✕ on the change starting `period`, with the bonus before it: ask, then remove it. */
  const askRemove = (period: BonusPeriod, earlier: BonusPeriod) => {
    const day = dayText(period.valid_from);
    setError(null);
    const asking: Confirmation = {
      title: `Remove the bonus change on ${day}?`,
      children: (
        <Summary
          rows={[[`From ${day}`, `${percentText(earlier.percent)} %, the earlier bonus`]]}
          note={REMOVE_NOTE}
        />
      ),
      confirmLabel: "Remove",
      danger: true,
      onCancel: () => setQuestion(null),
      onConfirm: () => {
        setQuestion({ ...asking, busy: true });
        remove.mutate(period.valid_from, {
          onSuccess: (done) => {
            notify(`Bonus change on ${day} removed${repricedText(done.entries)}`, "success");
            setQuestion(null);
            setMarks(null);
          },
          onError: failed,
        });
      },
    };
    setQuestion(asking);
  };

  const openChange = () => {
    setError(null);
    setMarks(null);
    setDraft({ open: true, percent: "", from: today });
  };
  const keepBonus = () => setDraft(CLOSED);

  const loadFailure = [bonus, me].find(
    (query) => query.isError && !(query.error instanceof SignedOutError),
  );
  const data = bonus.data;
  const periods = data?.periods ?? [];
  const current = data?.current;
  const shown = draft.open ? plan : undefined;

  return (
    <FormDrawer
      title={TITLE}
      sub={SUB}
      dirty={dirty}
      busy={busy}
      onClose={onClose}
      confirmation={question}
      footer={
        draft.open ? (
          <>
            <Button disabled={busy} onClick={keepBonus}>
              Cancel
            </Button>
            <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
              Save
            </Button>
          </>
        ) : (
          <Button onClick={onClose}>Close</Button>
        )
      }
    >
      {bonus.isPending && <Spinner size="tiny" label="Loading…" />}
      {data && (
        <>
          <div className={styles.now}>
            <span className={styles.nowBonus}>
              {current
                ? `${percentText(current.percent)} %`
                : periods.length
                  ? NO_BONUS_TODAY
                  : NO_BONUS_YET}
            </span>{" "}
            {current && (
              <span className={styles.since}>{`since ${dayText(current.valid_from)}`}</span>
            )}
          </div>
          <div className={styles.intro}>{INTRO}</div>
          {error && (
            <MessageBar intent="error">
              <MessageBarBody>{error}</MessageBarBody>
            </MessageBar>
          )}
          {periods.length > 0 && (
            <div className={styles.history}>
              <span id={headingId} className={styles.heading}>
                {HISTORY}
              </span>
              <div className={styles.frame}>
                <table className={styles.table} aria-labelledby={headingId}>
                  <thead>
                    <tr>
                      <th scope="col" className={mergeClasses(styles.head, styles.first)}>
                        From
                      </th>
                      <th scope="col" className={styles.head}>
                        To
                      </th>
                      <th scope="col" className={mergeClasses(styles.head, styles.percent)}>
                        Bonus
                      </th>
                      <th scope="col" className={mergeClasses(styles.head, styles.last)} />
                    </tr>
                  </thead>
                  <tbody>
                    {periods.map((period, index) => {
                      const mark = marks?.[period.valid_from];
                      const cell = mergeClasses(styles.cell, mark && styles.marked);
                      // Newest first: the bonus before this one is the next row.
                      const earlier = periods[index + 1];
                      return (
                        <tr key={period.valid_from}>
                          <td className={mergeClasses(cell, styles.first)}>
                            <span className={styles.from}>
                              {dayText(period.valid_from)}
                              {mark && <span className={styles.badge}>{mark}</span>}
                            </span>
                          </td>
                          <td className={mergeClasses(cell, styles.to)}>
                            {period.valid_to ? dayText(period.valid_to) : "Now"}
                          </td>
                          <td className={mergeClasses(cell, styles.percent)}>
                            {`${percentText(period.percent)} %`}
                          </td>
                          <td className={mergeClasses(cell, styles.last)}>
                            {!draft.open && earlier && (
                              <Button
                                appearance="subtle"
                                size="small"
                                icon={<Icon name="close" size={16} />}
                                aria-label={`Remove the bonus change on ${dayText(period.valid_from)}`}
                                title={REMOVE_HINT}
                                disabled={busy || question !== null}
                                onClick={() => askRemove(period, earlier)}
                              />
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {!draft.open ? (
            <Button
              className={styles.change}
              disabled={busy || question !== null || !today}
              onClick={openChange}
            >
              {CHANGE_BONUS}
            </Button>
          ) : (
            <form
              id={formId}
              className={styles.box}
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              <div className={styles.fields}>
                <Field
                  label="New bonus"
                  validationState={percent === "bad" ? "error" : "none"}
                  validationMessage={percent === "bad" ? BAD_PERCENT : undefined}
                >
                  {(fieldProps) => (
                    <div className={styles.percentField}>
                      <Input
                        {...fieldProps}
                        className={styles.percentInput}
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        inputMode="decimal"
                        placeholder={PERCENT_PLACEHOLDER}
                        autoFocus
                        value={draft.percent}
                        disabled={busy}
                        onChange={(_, field) => setDraft({ ...draft, percent: field.value })}
                      />
                      <span className={styles.unit}>%</span>
                    </div>
                  )}
                </Field>
                <Field
                  label="From"
                  validationState={fromOk ? "none" : "error"}
                  validationMessage={fromOk ? undefined : BAD_FROM}
                >
                  <Input
                    className={styles.dateInput}
                    type="date"
                    value={draft.from}
                    disabled={busy}
                    onChange={(_, field) => setDraft({ ...draft, from: field.value })}
                  />
                </Field>
                <Button appearance="subtle" disabled={busy} onClick={keepBonus}>
                  {KEEP_BONUS}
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
                    className={mergeClasses(styles.line, shown.entries > 0 && styles.repricing)}
                  >
                    {effectLine(shown, today)}
                  </div>
                )
              )}
            </form>
          )}
        </>
      )}
      {loadFailure && (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(loadFailure.error)}</MessageBarBody>
        </MessageBar>
      )}
    </FormDrawer>
  );
}
