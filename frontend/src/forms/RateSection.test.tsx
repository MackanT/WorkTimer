import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { FormDrawer, type Confirmation } from "./FormDrawer";
import {
  CHANGE_RATE,
  HISTORY,
  HISTORY_AFTER,
  INVOICED_NOTE,
  KEEP_RATE,
  NO_CHANGE,
  NOTHING_REPRICED,
  RateSection,
  type RateDraft,
} from "./RateSection";

type RatePeriod = components["schemas"]["RatePeriod"];
type RatePlan = components["schemas"]["RatePlan"];

/** Granvik's three periods, as the seed has them: 950, 1 000 and 1 050 SEK/h. */
const PERIODS: RatePeriod[] = [
  { valid_from: "2026-01-01", valid_to: "2026-05-31", wage: 950 },
  { valid_from: "2026-06-01", valid_to: "2026-11-04", wage: 1000 },
  { valid_from: "2026-11-05", valid_to: null, wage: 1050 },
];

/** A plan for `wage` from `from`, with the periods after it and what it re-prices. */
function planOf(
  wage: number,
  from: string,
  after: RatePeriod[],
  effect: Partial<RatePlan> = {},
): RatePlan {
  return {
    currency: "SEK",
    wage,
    valid_from: from,
    before: PERIODS,
    after,
    entries: 0,
    first_day: null,
    last_day: null,
    cost_before: 0,
    cost_after: 0,
    ...effect,
  };
}

/** 1 200 SEK/h from 5 Nov 2026: Granvik's last period changed, 26 entries 3 050 SEK dearer. */
const RAISE = planOf(
  1200,
  "2026-11-05",
  [PERIODS[0], PERIODS[1], { valid_from: "2026-11-05", valid_to: null, wage: 1200 }],
  {
    entries: 26,
    first_day: "2026-11-05",
    last_day: "2026-12-18",
    cost_before: 21350,
    cost_after: 24400,
  },
);

/** 1 100 SEK/h from 1 Dec 2026: a new period, after which nothing is logged. */
const NEW_PERIOD = planOf(1100, "2026-12-01", [
  PERIODS[0],
  PERIODS[1],
  { valid_from: "2026-11-05", valid_to: "2026-11-30", wage: 1050 },
  { valid_from: "2026-12-01", valid_to: null, wage: 1100 },
]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

/** The removal's preview and its answer. */
function mockApi(answers: { preview?: () => Response; remove?: () => Response } = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (method === "POST" && path === "/api/customers/7/rate-preview") {
        return answers.preview ? answers.preview() : json(REMOVE_JUNE);
      }
      if (method === "POST" && path === "/api/customers/7/rates/remove") {
        return answers.remove ? answers.remove() : json(REMOVE_JUNE);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

/** Removing the change on 1 Jun 2026: 950 SEK/h again until 4 Nov, two entries cheaper. */
const REMOVE_JUNE = planOf(
  950,
  "2026-06-01",
  [{ valid_from: "2026-01-01", valid_to: "2026-11-04", wage: 950 }, PERIODS[2]],
  {
    entries: 2,
    first_day: "2026-07-01",
    last_day: "2026-07-15",
    cost_before: 3500,
    cost_after: 3325,
  },
);

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

interface HarnessProps {
  plan?: RatePlan;
  planError?: string;
  rateError?: string;
  start?: RateDraft;
  onError?: (message: string | null) => void;
}

/** The section in a drawer, as the customer form holds it: its draft and its question. */
function Harness({ plan, planError, rateError, start, onError = () => {} }: HarnessProps) {
  const [draft, setDraft] = useState<RateDraft>(start ?? { open: false, rate: "", from: "" });
  const [question, setQuestion] = useState<Confirmation | null>(null);
  return (
    <FormDrawer
      title="Update customer"
      dirty={false}
      busy={question?.busy}
      onClose={() => {}}
      footer={<button type="button">Save</button>}
      confirmation={question}
    >
      <RateSection
        customerId={7}
        currency="SEK"
        periods={PERIODS}
        current={PERIODS[2]}
        draft={draft}
        onOpen={() => setDraft({ open: true, rate: "1050", from: "2026-12-19" })}
        onDraft={setDraft}
        plan={draft.open ? plan : undefined}
        planError={planError}
        rateError={rateError}
        disabled={false}
        onAsk={setQuestion}
        onError={onError}
      />
    </FormDrawer>
  );
}

async function renderSection(props: HarnessProps = {}) {
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <Harness {...props} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay("Update customer");
  const q = within(drawer);
  return {
    drawer,
    table: (name: string) => q.getByRole("table", { name, hidden: true }),
    rows: (name: string) =>
      within(q.getByRole("table", { name, hidden: true }))
        .getAllByRole("row", { hidden: true })
        .slice(1)
        .map((row) => row.textContent),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => q.queryByRole("button", { name, hidden: true }),
    status: () => q.getByRole("status", { hidden: true }),
    question: () => q.getByRole("alertdialog", { hidden: true }),
  };
}

const OPEN: RateDraft = { open: true, rate: "1200", from: "2026-11-05" };

describe("the rate and its history", () => {
  it("shows the rate in force since its day over the history, ✕ on each change after the first", async () => {
    mockApi();
    const section = await renderSection();

    expect(section.drawer).toHaveTextContent("1 050 SEK/h");
    expect(section.drawer).toHaveTextContent("since 5 Nov 2026");
    expect(section.rows(HISTORY)).toEqual([
      "1 Jan 202631 May 2026950 SEK/h",
      "1 Jun 20264 Nov 20261 000 SEK/h",
      "5 Nov 2026ongoing1 050 SEK/h",
    ].map((text) => text.replace(/ (?=\d{3} SEK)/, " ")));
    expect(section.queryButton("Remove the rate change on 1 Jan 2026")).not.toBeInTheDocument();
    expect(section.button("Remove the rate change on 1 Jun 2026")).toBeEnabled();
    expect(section.button("Remove the rate change on 5 Nov 2026")).toBeEnabled();
    expect(section.button(CHANGE_RATE)).toBeEnabled();
  });

  it("opens New rate and From with Change rate, and Keep the rate closes them", async () => {
    const user = userEvent.setup();
    mockApi();
    const section = await renderSection();

    await user.click(section.button(CHANGE_RATE));
    const q = within(section.drawer);
    expect(q.getByRole("spinbutton", { name: "New rate", hidden: true })).toHaveValue(1050);
    expect(q.getByLabelText("From")).toHaveValue("2026-12-19");
    expect(section.drawer).toHaveTextContent("SEK/h");

    await user.click(section.button(KEEP_RATE));
    expect(q.queryByRole("spinbutton", { name: "New rate", hidden: true })).toBeNull();
    expect(section.button(CHANGE_RATE)).toBeEnabled();
  });
});

describe("what saving re-prices", () => {
  it("says it in one line, and the history after saving marks what changes", async () => {
    mockApi();
    const section = await renderSection({ plan: RAISE, start: OPEN });

    expect(section.status()).toHaveTextContent(
      "Saving re-prices 26 entries (5 Nov 2026 – 18 Dec 2026): +3 050 SEK.",
    );
    expect(section.rows(HISTORY_AFTER)).toEqual([
      "1 Jan 202631 May 2026950 SEK/h",
      "1 Jun 20264 Nov 20261 000 SEK/h",
      "5 Nov 2026CHANGEDongoing1 200 SEK/h",
    ].map((text) => text.replace(/ (?=\d{3} SEK)/, " ")));
    // No removing while a change is typed.
    expect(section.queryButton("Remove the rate change on 1 Jun 2026")).not.toBeInTheDocument();
  });

  it("marks a period of its own NEW and one it shortens CHANGED", async () => {
    mockApi();
    const section = await renderSection({ plan: NEW_PERIOD, start: OPEN });

    const rows = section.rows(HISTORY_AFTER);
    expect(rows[2]).toContain("5 Nov 2026CHANGED30 Nov 2026");
    expect(rows[3]).toContain("1 Dec 2026NEWongoing");
    expect(section.status()).toHaveTextContent(NOTHING_REPRICED);
  });

  it("says when it is already the rate from then, and the history stays as it is", async () => {
    mockApi();
    const section = await renderSection({ plan: planOf(1050, "2026-12-19", PERIODS), start: OPEN });

    expect(section.status()).toHaveTextContent(NO_CHANGE);
    expect(section.table(HISTORY)).toBeInTheDocument();
    expect(section.drawer).not.toHaveTextContent("CHANGED");
    expect(section.button("Remove the rate change on 1 Jun 2026")).toBeEnabled();
  });

  it("shows a lower rate's difference with a minus, and one entry's day once", async () => {
    mockApi();
    const lower = planOf(
      1000,
      "2026-12-18",
      [
        PERIODS[0],
        PERIODS[1],
        { valid_from: "2026-11-05", valid_to: "2026-12-17", wage: 1050 },
        { valid_from: "2026-12-18", valid_to: null, wage: 1000 },
      ],
      {
        entries: 1,
        first_day: "2026-12-18",
        last_day: "2026-12-18",
        cost_before: 2362.5,
        cost_after: 2250,
      },
    );
    const section = await renderSection({ plan: lower, start: OPEN });

    // 112.50 rounds half to even, as the Time Tracker's totals do.
    expect(section.status()).toHaveTextContent(
      "Saving re-prices 1 entry (18 Dec 2026): −112 SEK.",
    );
  });

  it("says why New rate is not one, and why the preview failed", async () => {
    mockApi();
    const section = await renderSection({
      start: { open: true, rate: "10.5", from: "2026-12-19" },
      rateError: "A rate is a whole number, 0 or more.",
      planError: "Could not reach WorkTimer: check the connection and try again",
    });

    expect(section.drawer).toHaveTextContent("A rate is a whole number, 0 or more.");
    expect(section.status()).toHaveTextContent("Could not reach WorkTimer");
  });
});

describe("removing a change", () => {
  it("asks in the footer what removing it does, then removes it at once", async () => {
    const user = userEvent.setup();
    mockApi();
    const section = await renderSection();

    await user.click(section.button("Remove the rate change on 1 Jun 2026"));

    const question = await waitFor(() => {
      const found = section.question();
      expect(found).toHaveTextContent("Change");
      return found;
    });
    expect(question).toHaveAccessibleName("Remove the rate change on 1 Jun 2026?");
    expect(question).toHaveTextContent("From 1 Jun 2026950 SEK/h, the earlier rate");
    expect(question).toHaveTextContent("Re-priced2 entries, 1 Jul 2026 – 15 Jul 2026");
    expect(question).toHaveTextContent("Change−175 SEK");
    expect(question).toHaveTextContent(INVOICED_NOTE);
    // The preview of the earlier rate from that day: nothing removed yet.
    expect(calls).toEqual([
      {
        method: "POST",
        path: "/api/customers/7/rate-preview",
        body: { wage: 950, valid_from: "2026-06-01" },
      },
    ]);

    await user.click(within(question).getByRole("button", { name: "Remove", hidden: true }));

    await waitFor(() =>
      expect(notifications).toEqual([
        {
          text: "Rate change on 1 Jun 2026 removed · 2 entries re-priced",
          intent: "success",
          sticky: false,
        },
      ]),
    );
    expect(calls[1]).toEqual({
      method: "POST",
      path: "/api/customers/7/rates/remove",
      body: { valid_from: "2026-06-01", request_id: expect.any(String) },
    });
    expect(within(section.drawer).queryByRole("alertdialog", { hidden: true })).toBeNull();
  });

  it("removes nothing when the question is cancelled", async () => {
    const user = userEvent.setup();
    mockApi();
    const section = await renderSection();

    await user.click(section.button("Remove the rate change on 5 Nov 2026"));
    const question = await waitFor(() => {
      const found = section.question();
      expect(found).toHaveTextContent("the earlier rate");
      return found;
    });
    await user.click(within(question).getByRole("button", { name: "Cancel", hidden: true }));

    expect(within(section.drawer).queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(calls.map((call) => call.path)).toEqual(["/api/customers/7/rate-preview"]);
    expect(notifications).toEqual([]);
  });

  it("says nothing is re-priced, without the note, when no time is logged then", async () => {
    const user = userEvent.setup();
    const none = planOf(1000, "2026-11-05", [PERIODS[0], { ...PERIODS[1], valid_to: null }]);
    mockApi({ preview: () => json(none), remove: () => json(none) });
    const section = await renderSection();

    await user.click(section.button("Remove the rate change on 5 Nov 2026"));
    const question = await waitFor(() => {
      const found = section.question();
      expect(found).toHaveTextContent("Re-pricednothing");
      return found;
    });
    expect(question).not.toHaveTextContent(INVOICED_NOTE);
    await user.click(within(question).getByRole("button", { name: "Remove", hidden: true }));

    await waitFor(() =>
      expect(notifications.map((n) => n.text)).toEqual(["Rate change on 5 Nov 2026 removed"]),
    );
  });

  it("shows the server's refusal in the form and takes the question away", async () => {
    const user = userEvent.setup();
    const onError = vi.fn();
    mockApi({ remove: () => json({ detail: "No rate change starts on 1 Jun 2026." }, 409) });
    const section = await renderSection({ onError });

    await user.click(section.button("Remove the rate change on 1 Jun 2026"));
    const question = await waitFor(() => {
      const found = section.question();
      expect(found).toHaveTextContent("the earlier rate");
      return found;
    });
    await user.click(within(question).getByRole("button", { name: "Remove", hidden: true }));

    await waitFor(() => expect(onError).toHaveBeenLastCalledWith("No rate change starts on 1 Jun 2026."));
    expect(within(section.drawer).queryByRole("alertdialog", { hidden: true })).toBeNull();
    expect(notifications).toEqual([]);
  });
});
