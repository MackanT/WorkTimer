/**
 * The Time Tracker at /next/time (spec next-ui-build-1, ticket 05): the
 * toolbar (time span, date range, Bonus) and a card per customer with its
 * projects' hours or bonus, the numbers NiceGUI's /time shows for the same
 * span (GET /api/time works the dates out in the user's zone).
 *
 * It opens on Day with Bonus off, as /time does, and loads again: every 60 s
 * while a timer runs on any project; at the user's midnight (the next local
 * midnight in the zone /api/me gives), so Day moves to the new day; and when
 * the window gets focus (TanStack Query's default, decision 22).
 *
 * The cards' ⋮ menus and "Add project" open forms in a drawer through the
 * page's FormHost (spec next-ui-build-2 C9), one at a time; a form that saves
 * loads the cards again. A dashed "Add customer" card after the last card
 * opens the customer form (decision 29), also when there is no customer yet.
 * Manage entries lists a project's entries in the span and the days the cards
 * show (ticket 08), which the page hands FormHost.
 *
 * The toolbar sits inside the FormHost too (spec next-ui-build-3, ticket 09;
 * decision 42; C11): the "10 %" button beside the Bonus switch, the bonus
 * that covers today (GET /api/bonus, loaded again with the cards at the
 * user's midnight), opens the Bonus drawer there, also before the cards have
 * loaded. A signed-out tab closes the open form, as it hides the cards.
 *
 * The token warning (spec next-ui-build-3, ticket 07; C8) sits inside the
 * FormHost too, so its Update tracker opens the tracker's form there: once a
 * day, the tracker whose token expires soonest within 30 days, or has
 * expired, as a card at the bottom right.
 *
 * A refresh that fails once the cards have loaded shows its error above them,
 * and the cards and FormHost stay, so an open form keeps what was typed; a
 * signed-out tab shows no cards (its banner says why).
 *
 * Edit order (ticket 09, decision 35, C11): the toolbar's "Edit order" keeps
 * the order being edited in this page's state, the keys of the cards and of
 * each card's projects, and shows the cards in it: a card or project that
 * arrives meanwhile (added, enabled, a refresh) comes last, one that is gone
 * is left out. The cards' arrows, their "Sort by use (60 days)" and, on
 * desktop, dragging a row change it; no box starts a timer meanwhile, and
 * the ⋮ menus, "Add project" and the dashed "Add customer" card are disabled,
 * so only the order changes (C18). "Save order" saves every position at once
 * (PUT /api/order, with a request id; a retry of the same order after a lost
 * answer sends the lost request's): "Order saved", and the cards keep the
 * order; a failure shows its error and stays in edit mode. "Cancel", or
 * leaving the page, throws the changes away: the cards show the order they
 * had.
 */
import {
  makeStyles,
  MessageBar,
  MessageBarBody,
  mergeClasses,
  Spinner,
  Text,
  tokens,
} from "@fluentui/react-components";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, pollWhileSignedIn, SignedOutError } from "../api/session";
import { FormHost, type OpenForm } from "../forms/FormHost";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { notify } from "../shell/notify";
import { AMBER } from "../theme";
import { useRequestId } from "../timers/useTimers";
import { CustomerCard } from "../time/CustomerCard";
import {
  NOT_WHILE_EDITING,
  ORDER_SAVED,
  type CardEdit,
  type ProjectUsage,
  type Step,
} from "../time/EditOrder";
import { msUntilNextMidnight, type DayRange } from "../time/format";
import { TokenWarning } from "../time/TokenWarning";
import { Toolbar, type Span } from "../time/Toolbar";

type TimeView = components["schemas"]["TimeView"];
type TimeCustomer = components["schemas"]["TimeCustomer"];

/** The order Edit order edits: the cards' customer keys, and each card's project keys. */
interface Order {
  customers: number[];
  projects: Record<string, number[]>;
}

/** What the page shows: a span the server works out, or dates of its own. */
type Selection = { span: Span } | ({ span: "Custom" } & DayRange);

/** Values refresh this often while a timer runs (NiceGUI's minute). */
export const RUNNING_REFRESH_MS = 60_000;

/** The midnight refresh waits this long past midnight, for a server clock a little behind. */
export const MIDNIGHT_MARGIN_MS = 5_000;

export const NEW_DAY_TEXT = "Date changed to new day";
export const ADD_CUSTOMER = "Add customer";
export const NO_CUSTOMERS_TEXT = "No customers yet: add your first one.";

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    maxWidth: "1400px",
  },
  title: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
  },
  icon: { color: AMBER },
  cards: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 100%), 1fr))",
    gap: "16px",
    alignItems: "start",
  },
  oneColumn: { gridTemplateColumns: "minmax(0, 1fr)" },
  empty: { color: tokens.colorNeutralForeground3 },
  addCustomer: {
    minHeight: "132px",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
    padding: "16px",
    border: `${tokens.strokeWidthThin} dashed ${tokens.colorNeutralStroke1}`,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground2,
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
    },
  },
  // Edit order: there, but it opens nothing (C18).
  addCustomerDisabled: {
    color: tokens.colorNeutralForegroundDisabled,
    borderTopColor: tokens.colorNeutralStrokeDisabled,
    borderRightColor: tokens.colorNeutralStrokeDisabled,
    borderBottomColor: tokens.colorNeutralStrokeDisabled,
    borderLeftColor: tokens.colorNeutralStrokeDisabled,
    cursor: "not-allowed",
    ":hover": {
      backgroundColor: "transparent",
      color: tokens.colorNeutralForegroundDisabled,
    },
  },
});

export function TimePage() {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const [selection, setSelection] = useState<Selection>({ span: "Day" });
  const [showBonus, setShowBonus] = useState(false);
  // Edit order's order while it is on (C11), else null.
  const [order, setOrder] = useState<Order | null>(null);
  const queryClient = useQueryClient();
  const saveRequest = useRequestId();

  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const time = useQuery({
    queryKey: ["time", selection],
    queryFn: ({ signal }) =>
      api.get("/api/time", {
        query:
          selection.span === "Custom"
            ? { start: selection.start, end: selection.end }
            : { span: selection.span },
        signal,
      }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) =>
      anyRunning(query.state.data) ? pollWhileSignedIn(RUNNING_REFRESH_MS)() : false,
  });

  // The bonus button's: the Bonus drawer reads and reloads the same query.
  const bonus = useQuery({
    queryKey: ["bonus"],
    queryFn: ({ signal }) => api.get("/api/bonus", { signal }),
  });

  useMidnight(me.data?.timezone, () => {
    void queryClient.invalidateQueries({ queryKey: ["time"] });
    // The bonus that covers the new day.
    void queryClient.invalidateQueries({ queryKey: ["bonus"] });
    if (selection.span === "Day") notify(NEW_DAY_TEXT, "info");
  });

  const saveOrder = useMutation({
    mutationFn: (saving: Order) =>
      api.put("/api/order", { body: saveRequest.stamp("PUT /api/order", saving) }),
    onSuccess: (_, saved) => {
      // The cards keep the order at once, before they load again.
      queryClient.setQueriesData<TimeView>(
        { queryKey: ["time"] },
        (view) => view && { ...view, customers: arrange(view.customers, saved) },
      );
      setOrder(null);
      notify(ORDER_SAVED, "success");
    },
    onError: (error) => {
      // Stays in edit mode; a signed-out tab says so in its banner.
      if (!(error instanceof SignedOutError)) notify(errorMessage(error), "error");
    },
    onSettled: (_, error) => {
      saveRequest.settle(error);
      return queryClient.invalidateQueries({ queryKey: ["time"] });
    },
  });

  const range: DayRange | undefined =
    selection.span === "Custom"
      ? { start: selection.start, end: selection.end }
      : time.data && { start: time.data.start, end: time.data.end };

  const editing = order !== null;
  const signedOut = time.error instanceof SignedOutError;
  // A failed load's error; a signed-out tab's banner says it instead.
  const failed = time.isError && !signedOut;
  const error = failed && (
    <MessageBar intent="error">
      <MessageBarBody>{errorMessage(time.error)}</MessageBarBody>
    </MessageBar>
  );

  /** The cards, given the function that opens a form; the spinner or the error until they load. */
  const body = (openForm: OpenForm) => {
    if (time.isPending) return <Spinner label="Loading…" />;
    // Nothing loaded yet, or signed out: the error alone (build 1's page).
    if (time.data === undefined || signedOut) return error || null;
    const customers = order ? arrange(time.data.customers, order) : time.data.customers;
    /** Edit order's parts for the card at `index`. */
    const edit = (customer: TimeCustomer, index: number): CardEdit => {
      const withProjects = (projects: TimeCustomer["projects"]) =>
        setOrder(orderOf(customers.map((c, i) => (i === index ? { ...c, projects } : c))));
      return {
        first: index === 0,
        last: index === customers.length - 1,
        onMove: (step) => setOrder(orderOf(moved(customers, index, step))),
        onMoveProject: (row, step) => withProjects(moved(customer.projects, row, step)),
        onDropProject: (from, to) => withProjects(movedTo(customer.projects, from, to)),
        onSort: (usage) => withProjects(byUse(customer.projects, usage)),
        drag: !phone,
        busy: saveOrder.isPending,
      };
    };
    // A failed refresh's error above the cards, which stay with FormHost and its open form.
    return (
      <>
        {error}
        {customers.length === 0 && <Text className={styles.empty}>{NO_CUSTOMERS_TEXT}</Text>}
        <div className={mergeClasses(styles.cards, phone && styles.oneColumn)}>
          {customers.map((customer, index) => (
            <CustomerCard
              key={customer.id}
              customer={customer}
              showBonus={showBonus}
              onOpenForm={openForm}
              edit={order ? edit(customer, index) : undefined}
            />
          ))}
          <button
            type="button"
            className={mergeClasses(styles.addCustomer, editing && styles.addCustomerDisabled)}
            aria-disabled={editing || undefined}
            title={editing ? NOT_WHILE_EDITING : undefined}
            onClick={() => {
              if (!editing) openForm({ kind: "customer" });
            }}
          >
            <Icon name="plus" size={24} />
            {ADD_CUSTOMER}
          </button>
        </div>
        <TokenWarning onUpdate={(tracker) => openForm({ kind: "tracker", tracker })} />
      </>
    );
  };

  return (
    <div className={styles.page}>
      <div className={styles.title}>
        <Icon name="clock" size={24} className={styles.icon} />
        <h1 className={styles.heading}>Time Tracker</h1>
      </div>
      {/* Signed out: a new FormHost, so the open form goes, as the cards do (the banner says why). */}
      <FormHost
        key={signedOut ? "signed-out" : "signed-in"}
        span={time.data?.span}
        range={time.data && { start: time.data.start, end: time.data.end }}
      >
        {(openForm) => (
          <>
            <Toolbar
              span={selection.span}
              range={range}
              showBonus={showBonus}
              onSpan={(span) => setSelection({ span })}
              onCustom={(custom) => setSelection({ span: "Custom", ...custom })}
              onBonus={setShowBonus}
              bonus={bonus.data ? (bonus.data.current?.percent ?? null) : undefined}
              onOpenBonus={() => {
                if (!editing) openForm({ kind: "bonus" });
              }}
              editing={editing}
              saving={saveOrder.isPending}
              orderDisabled={!time.data}
              onEditOrder={() => time.data && setOrder(orderOf(time.data.customers))}
              onSaveOrder={() => {
                if (order && time.data) {
                  saveOrder.mutate(orderOf(arrange(time.data.customers, order)));
                }
              }}
              onCancelOrder={() => setOrder(null)}
              phone={phone}
            />
            {body(openForm)}
          </>
        )}
      </FormHost>
    </div>
  );
}

// ── Edit order ──────────────────────────────────────────────────────────────

/** The order the cards show: their keys, and each card's projects' keys. */
function orderOf(customers: TimeCustomer[]): Order {
  return {
    customers: customers.map((customer) => customer.id),
    projects: Object.fromEntries(
      customers.map((customer) => [customer.id, customer.projects.map((project) => project.id)]),
    ),
  };
}

/**
 * The cards in `order`, each card's projects in its order: a customer or
 * project the order does not have comes last, in the view's order; one the
 * view does not have is left out.
 */
function arrange(customers: TimeCustomer[], order: Order): TimeCustomer[] {
  return inOrder(customers, order.customers).map((customer) => ({
    ...customer,
    projects: inOrder(customer.projects, order.projects[customer.id] ?? []),
  }));
}

/** `items` sorted by where their ids are in `ids`, those not there last (a stable sort). */
function inOrder<T extends { id: number }>(items: T[], ids: number[]): T[] {
  const place = (item: T) => {
    const found = ids.indexOf(item.id);
    return found < 0 ? ids.length : found;
  };
  return [...items].sort((a, b) => place(a) - place(b));
}

/** `items` with the one at `index` a place back or on; as they are at an end. */
function moved<T>(items: T[], index: number, step: Step): T[] {
  const other = index + step;
  if (other < 0 || other >= items.length) return items;
  const next = [...items];
  [next[index], next[other]] = [next[other], next[index]];
  return next;
}

/** `items` with the one at `from` taken out and put in at `to` (a drag). */
function movedTo<T>(items: T[], from: number, to: number): T[] {
  const next = [...items];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

/**
 * The projects by their hours of the last 60 days, most first; a stable sort,
 * so those without time keep their order at the bottom (NiceGUI's sort by
 * usage).
 */
function byUse<T extends { id: number }>(projects: T[], usage: ProjectUsage[]): T[] {
  const hours = new Map(usage.map((used) => [used.project_id, used.hours]));
  return [...projects].sort((a, b) => (hours.get(b.id) ?? 0) - (hours.get(a.id) ?? 0));
}

/** Whether a timer runs on any project of the view. */
function anyRunning(view: TimeView | undefined): boolean {
  return view?.customers.some((c) => c.projects.some((p) => p.running)) ?? false;
}

/**
 * Calls `onMidnight` at each midnight in `zone` (an IANA name), a few seconds
 * after, while the tab is signed in. Nothing without a zone, or for one this
 * browser does not know: the refetch on focus still picks the new day up.
 */
function useMidnight(zone: string | undefined, onMidnight: () => void) {
  const atMidnight = useEffectEvent(onMidnight);
  useEffect(() => {
    if (!zone) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      let wait: number;
      try {
        wait = msUntilNextMidnight(new Date(), zone);
      } catch {
        return; // a zone the browser's Intl does not have
      }
      timer = setTimeout(() => {
        if (!isSignedOut()) atMidnight();
        schedule();
      }, wait + MIDNIGHT_MARGIN_MS);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [zone]);
}
