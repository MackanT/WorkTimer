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
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { isSignedOut, pollWhileSignedIn, SignedOutError } from "../api/session";
import { FormHost } from "../forms/FormHost";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { notify } from "../shell/notify";
import { AMBER } from "../theme";
import { CustomerCard } from "../time/CustomerCard";
import { msUntilNextMidnight, type DayRange } from "../time/format";
import { Toolbar, type Span } from "../time/Toolbar";

type TimeView = components["schemas"]["TimeView"];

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
});

export function TimePage() {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const [selection, setSelection] = useState<Selection>({ span: "Day" });
  const [showBonus, setShowBonus] = useState(false);
  const queryClient = useQueryClient();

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

  useMidnight(me.data?.timezone, () => {
    void queryClient.invalidateQueries({ queryKey: ["time"] });
    if (selection.span === "Day") notify(NEW_DAY_TEXT, "info");
  });

  const range: DayRange | undefined =
    selection.span === "Custom"
      ? { start: selection.start, end: selection.end }
      : time.data && { start: time.data.start, end: time.data.end };

  let body;
  if (time.isPending) {
    body = <Spinner label="Loading…" />;
  } else if (time.isError) {
    body =
      time.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(time.error)}</MessageBarBody>
        </MessageBar>
      );
  } else {
    const { customers, span, start, end } = time.data;
    body = (
      <FormHost span={span} range={{ start, end }}>
        {(openForm) => (
          <>
            {customers.length === 0 && (
              <Text className={styles.empty}>{NO_CUSTOMERS_TEXT}</Text>
            )}
            <div className={mergeClasses(styles.cards, phone && styles.oneColumn)}>
              {customers.map((customer) => (
                <CustomerCard
                  key={customer.id}
                  customer={customer}
                  showBonus={showBonus}
                  onOpenForm={openForm}
                />
              ))}
              <button
                type="button"
                className={styles.addCustomer}
                onClick={() => openForm({ kind: "customer" })}
              >
                <Icon name="plus" size={24} />
                {ADD_CUSTOMER}
              </button>
            </div>
          </>
        )}
      </FormHost>
    );
  }

  return (
    <div className={styles.page}>
      <div className={styles.title}>
        <Icon name="clock" size={24} className={styles.icon} />
        <h1 className={styles.heading}>Time Tracker</h1>
      </div>
      <Toolbar
        span={selection.span}
        range={range}
        showBonus={showBonus}
        onSpan={(span) => setSelection({ span })}
        onCustom={(custom) => setSelection({ span: "Custom", ...custom })}
        onBonus={setShowBonus}
        phone={phone}
      />
      {body}
    </div>
  );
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
