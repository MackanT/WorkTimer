import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  ACCENT_NOTE,
  ACCENT_TITLE,
  GeneralSection,
  OLD_DATA_SETTINGS,
  OPEN_OLD_SETTINGS,
  ROUNDING_NOTE,
  SAVE,
  TIME_SAVED,
  TIME_TITLE,
  TIMEZONE_LABEL,
  TIMEZONE_TITLE,
  UNDO,
} from "./GeneralSection";

type General = components["schemas"]["GeneralSettings"];
type Me = components["schemas"]["Me"];

/** Wednesday 23 December 2026, 15:42 in Stockholm (the mockup's). */
const NOW = new Date("2026-12-23T14:42:00Z");

const ZONES = [
  "America/New_York",
  "Europe/London",
  "Europe/Stockholm",
  "Pacific/Kiritimati",
  "UTC",
];

const SAVED: General = {
  timezone: "Europe/Stockholm",
  timezones: ZONES,
  target_hours_per_day: 8,
  target_percent: 100,
  long_timer_hours: 9,
  accent: "amber",
};

const ME: Me = {
  user_key: 1,
  is_owner: true,
  timezone: "Europe/Stockholm",
  long_timer_hours: 9,
  version: "6.9.0",
  accent: "amber",
};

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

/** The writes the API got: method, path and body. */
function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

interface Answers {
  /** GET /api/settings/general's answer (else the settings as saved). */
  general?: () => Response;
  /** A write's answer, instead of saving what it sends. */
  write?: (call: Call) => Response | undefined;
}

/** The API: the general settings as they are saved, which each write changes. */
function mockApi(answers: Answers = {}) {
  calls = [];
  let saved: General = { ...SAVED };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const call = { method, path, body };
      calls.push(call);
      if (method === "GET" && path === "/api/settings/general") {
        return answers.general ? answers.general() : json(saved);
      }
      if (method === "PUT" && path.startsWith("/api/settings/")) {
        const refused = answers.write?.(call);
        if (refused) return refused;
        saved = { ...saved, ...body };
        return json(saved);
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
  // Only Date: the page's clock still ticks, on a fixed now.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  stopNotifying();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The section, with /api/me and another page's query in the cache. */
async function renderGeneral(): Promise<QueryClient> {
  const queryClient = createQueryClient();
  queryClient.setQueryData(["me"], ME);
  queryClient.setQueryData(["time", { span: "Day" }], { span: "Day" });
  queryClient.setQueryData(["report", "month"], { days: 1 });
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={queryClient}>
        <GeneralSection />
      </QueryClientProvider>
    </FluentProvider>,
  );
  await screen.findByRole("region", { name: TIMEZONE_TITLE });
  return queryClient;
}

function card(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

/** Whether a save marked the query of `key` for a refresh. */
function invalidated(queryClient: QueryClient, key: unknown[]): boolean {
  return queryClient.getQueryState(key)?.isInvalidated ?? false;
}

describe("General", () => {
  it("shows the three cards, each under its heading", async () => {
    mockApi();
    await renderGeneral();

    for (const name of [TIMEZONE_TITLE, TIME_TITLE, ACCENT_TITLE]) {
      expect(within(card(name)).getByRole("heading", { level: 3 })).toHaveTextContent(name);
    }
    expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual([
      "Time zone",
      "Time and targets",
      "Accent colour",
    ]);
  });

  it("says it loads, then shows the settings", async () => {
    mockApi();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <GeneralSection />
        </QueryClientProvider>
      </FluentProvider>,
    );

    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: TIMEZONE_TITLE })).toBeInTheDocument();
    expect(calls).toEqual([{ method: "GET", path: "/api/settings/general", body: undefined }]);
  });

  it("shows the API's error when the settings do not load", async () => {
    mockApi({ general: () => json({ detail: "Not found" }, 404) });
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <GeneralSection />
        </QueryClientProvider>
      </FluentProvider>,
    );

    expect(await screen.findByText("Not found")).toBeInTheDocument();
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
  });

  it("shows nothing of its own once signed out: the banner says it", async () => {
    mockApi();
    markSignedOut();
    render(
      <FluentProvider theme={theme}>
        <QueryClientProvider client={createQueryClient()}>
          <GeneralSection />
        </QueryClientProvider>
      </FluentProvider>,
    );

    await waitFor(() => expect(screen.queryByText("Loading…")).not.toBeInTheDocument());
    expect(screen.queryByRole("region")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("the time zone", () => {
  it("is a select of the zones offered, on the user's, with the time there now", async () => {
    mockApi();
    await renderGeneral();

    const select = within(card(TIMEZONE_TITLE)).getByLabelText(TIMEZONE_LABEL);
    expect(select).toHaveValue("Europe/Stockholm");
    expect([...(select as HTMLSelectElement).options].map((option) => option.value)).toEqual(ZONES);
    expect(card(TIMEZONE_TITLE)).toHaveTextContent(
      "Your days, weeks, reports and exports follow it. There it's 15:42 on Wednesday 23 " +
        "December. Saved as soon as you pick one.",
    );
  });

  it("is saved the moment one is picked, says so, and shows the time there", async () => {
    mockApi();
    const queryClient = await renderGeneral();

    const select = within(card(TIMEZONE_TITLE)).getByLabelText(TIMEZONE_LABEL);
    await userEvent.selectOptions(select, "Pacific/Kiritimati");

    await waitFor(() => expect(texts()).toEqual(["Time zone saved: Pacific/Kiritimati"]));
    expect(notifications[0].intent).toBe("success");
    expect(writes()).toEqual([
      { method: "PUT", path: "/api/settings/timezone", body: { timezone: "Pacific/Kiritimati" } },
    ]);
    expect(select).toHaveValue("Pacific/Kiritimati");
    expect(card(TIMEZONE_TITLE)).toHaveTextContent("There it's 04:42 on Thursday 24 December.");
    // /api/me's copy follows, and every page's dates are asked again.
    expect(queryClient.getQueryData<Me>(["me"])?.timezone).toBe("Pacific/Kiritimati");
    expect(invalidated(queryClient, ["time", { span: "Day" }])).toBe(true);
    expect(invalidated(queryClient, ["report", "month"])).toBe(true);
  });

  it("goes back to the saved zone when the API refuses one", async () => {
    mockApi({ write: () => json({ detail: "Unknown time zone" }, 422) });
    const queryClient = await renderGeneral();

    const select = within(card(TIMEZONE_TITLE)).getByLabelText(TIMEZONE_LABEL);
    await userEvent.selectOptions(select, "UTC");

    await waitFor(() => expect(texts()).toEqual(["Unknown time zone"]));
    expect(notifications[0].intent).toBe("error");
    await waitFor(() => expect(select).toHaveValue("Europe/Stockholm"));
    expect(queryClient.getQueryData<Me>(["me"])?.timezone).toBe("Europe/Stockholm");
    expect(invalidated(queryClient, ["time", { span: "Day" }])).toBe(false);
  });
});

describe("time and targets", () => {
  /** The card's number field labelled `label`. */
  function field(label: string): HTMLInputElement {
    return within(card(TIME_TITLE)).getByLabelText(label) as HTMLInputElement;
  }

  function button(name: string): HTMLElement {
    return within(card(TIME_TITLE)).getByRole("button", { name });
  }

  /** The help line, or the out-of-bounds text, that describes a field. */
  function description(input: HTMLElement): string {
    return (input.getAttribute("aria-describedby") ?? "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
  }

  async function retype(input: HTMLElement, text: string) {
    await userEvent.clear(input);
    if (text) await userEvent.type(input, text);
  }

  it("shows the three settings with their units and help, Save and Undo off", async () => {
    mockApi();
    await renderGeneral();

    const rows = [
      ["Target hours per day", "8", "h", "Your working day, for the target. 0 means no target."],
      [
        "Target %",
        "100",
        "%",
        "Used when the customers you look at have no expected work %. 0 means no target.",
      ],
      ["Warn after", "9", "h", "A timer running longer than this gets a warning. 0 turns it off."],
    ];
    for (const [label, value, unit, help] of rows) {
      const input = field(label);
      expect(input).toHaveValue(value);
      expect(input).toHaveAttribute("inputmode", "decimal");
      expect(input).not.toHaveAttribute("aria-invalid", "true");
      expect(input.parentElement?.parentElement).toHaveTextContent(new RegExp(`^${unit}$`));
      expect(description(input)).toBe(help);
    }
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
  });

  it("has the rounding note, with a link to the old Settings' Data tab", async () => {
    mockApi();
    await renderGeneral();

    expect(card(TIME_TITLE)).toHaveTextContent(`${ROUNDING_NOTE} ${OPEN_OLD_SETTINGS}`);
    const link = within(card(TIME_TITLE)).getByRole("link", { name: OPEN_OLD_SETTINGS });
    expect(OLD_DATA_SETTINGS).toBe("/settings?tab=data");
    expect(link).toHaveAttribute("href", "/settings?tab=data");
    expect(link).not.toHaveAttribute("target");
  });

  it("turns Save and Undo changes on with a change, and Undo puts the saved values back", async () => {
    mockApi();
    await renderGeneral();

    await retype(field("Target %"), "80");
    expect(button(SAVE)).toBeEnabled();
    expect(button(UNDO)).toBeEnabled();

    await retype(field("Target %"), "100");
    expect(button(SAVE)).toBeDisabled(); // back to what is saved: nothing changed
    expect(button(UNDO)).toBeDisabled();

    await retype(field("Warn after"), "5");
    await userEvent.click(button(UNDO));
    expect(field("Warn after")).toHaveValue("9");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
    expect(writes()).toEqual([]);
  });

  it("compares what the fields mean: 8.0 over a saved 8 changes nothing, 7 does", async () => {
    mockApi();
    await renderGeneral();

    await retype(field("Target hours per day"), "8.0");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();

    await retype(field("Target hours per day"), "7");
    expect(button(SAVE)).toBeEnabled();
    expect(button(UNDO)).toBeEnabled();

    await retype(field("Target hours per day"), "8");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
    expect(writes()).toEqual([]);
  });

  it.each(["8.0", "08", "8,0", "8.", " 8 "])(
    "takes %j over a saved 8 as no change, so Enter saves nothing",
    async (text) => {
      mockApi();
      await renderGeneral();

      await retype(field("Target hours per day"), `${text}{Enter}`);

      expect(field("Target hours per day")).toHaveValue(text);
      expect(description(field("Target hours per day"))).toBe(
        "Your working day, for the target. 0 means no target.",
      );
      expect(button(SAVE)).toBeDisabled();
      expect(button(UNDO)).toBeDisabled();
      expect(writes()).toEqual([]);
    },
  );

  it.each([
    ["Target hours per day", "25", 24],
    ["Target hours per day", "-1", 24],
    ["Target hours per day", "", 24],
    ["Target %", "1000.5", 1000],
    ["Target %", "lots", 1000],
    ["Warn after", "24.1", 24],
    ["Warn after", "1e1", 24],
  ])("%s of %j says its bounds and turns Save off", async (label, text, max) => {
    mockApi();
    await renderGeneral();

    const input = field(label);
    await retype(input, text);

    expect(description(input)).toBe(`Enter a number from 0 to ${max}.`);
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeEnabled();
    // The other fields keep their help.
    const others = ["Target hours per day", "Target %", "Warn after"].filter((l) => l !== label);
    for (const other of others) expect(description(field(other))).not.toMatch(/^Enter a number/);
  });

  it.each([
    ["24", 24],
    ["0", 0],
    ["7.5", 7.5],
    ["7,5", 7.5],
    [" 6 ", 6],
  ])("takes %j as %d", async (text, value) => {
    mockApi();
    await renderGeneral();

    await retype(field("Target hours per day"), text);
    expect(description(field("Target hours per day"))).toBe(
      "Your working day, for the target. 0 means no target.",
    );
    await userEvent.click(button(SAVE));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0].body).toEqual({
      target_hours_per_day: value,
      target_percent: 100,
      long_timer_hours: 9,
    });
  });

  it("saves all three, says so, and shows what was saved with Save and Undo off", async () => {
    mockApi();
    const queryClient = await renderGeneral();

    await retype(field("Target hours per day"), "0");
    await retype(field("Target %"), "80");
    await retype(field("Warn after"), "5");
    await userEvent.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual([TIME_SAVED]));
    expect(TIME_SAVED).toBe("Saved. Reports use the new targets at once.");
    expect(notifications[0].intent).toBe("success");
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: "/api/settings/time",
        body: { target_hours_per_day: 0, target_percent: 80, long_timer_hours: 5 },
      },
    ]);
    expect(field("Target hours per day")).toHaveValue("0");
    expect(field("Target %")).toHaveValue("80");
    expect(field("Warn after")).toHaveValue("5");
    expect(button(SAVE)).toBeDisabled();
    expect(button(UNDO)).toBeDisabled();
    // The running timers' limit, in /api/me, and Reports' targets follow at once.
    expect(queryClient.getQueryData<Me>(["me"])?.long_timer_hours).toBe(5);
    expect(invalidated(queryClient, ["report", "month"])).toBe(true);
  });

  it("saves with Enter in a field", async () => {
    mockApi();
    await renderGeneral();

    await retype(field("Warn after"), "4{Enter}");

    await waitFor(() => expect(texts()).toEqual([TIME_SAVED]));
    expect(writes()[0].body).toEqual({
      target_hours_per_day: 8,
      target_percent: 100,
      long_timer_hours: 4,
    });
  });

  it("keeps the change when the save fails, and says why", async () => {
    mockApi({ write: () => json({ detail: "Your time settings file could not be read" }, 409) });
    const queryClient = await renderGeneral();

    await retype(field("Warn after"), "5");
    await userEvent.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Your time settings file could not be read"]));
    expect(notifications[0].intent).toBe("error");
    expect(field("Warn after")).toHaveValue("5");
    expect(button(SAVE)).toBeEnabled();
    expect(queryClient.getQueryData<Me>(["me"])?.long_timer_hours).toBe(9);
  });

  it("follows the saved settings while nothing is typed", async () => {
    mockApi();
    const queryClient = await renderGeneral();

    queryClient.setQueryData<General>(["settings", "general"], {
      ...SAVED,
      target_percent: 75,
    });

    await waitFor(() => expect(field("Target %")).toHaveValue("75"));
    expect(button(SAVE)).toBeDisabled();
  });
});

describe("the accent colour", () => {
  function swatches(): HTMLElement[] {
    return within(screen.getByRole("group", { name: ACCENT_TITLE })).getAllByRole("button");
  }

  function swatch(name: string): HTMLElement {
    return within(screen.getByRole("group", { name: ACCENT_TITLE })).getByRole("button", { name });
  }

  it("shows the seven, the user's ringed and ticked, under the mockup's note", async () => {
    mockApi();
    await renderGeneral();

    expect(card(ACCENT_TITLE)).toHaveTextContent(ACCENT_NOTE);
    expect(ACCENT_NOTE).toBe(
      "Buttons, selected items, focus rings and links. Customer colours and the charts keep " +
        "their own. Saved for you, on every device, as soon as you pick one.",
    );
    expect(swatches().map((button) => button.textContent)).toEqual([
      "Amber",
      "Orange",
      "Rose",
      "Violet",
      "Sky",
      "Teal",
      "Lime",
    ]);
    expect(swatches().map((button) => button.getAttribute("aria-pressed"))).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
      "false",
      "false",
    ]);
    const colours = swatches().map((button) => {
      const dot = button.querySelector<HTMLElement>("[aria-hidden='true']");
      return dot?.style.backgroundColor;
    });
    expect(colours).toEqual([
      "rgb(251, 191, 36)",
      "rgb(251, 146, 60)",
      "rgb(251, 113, 133)",
      "rgb(167, 139, 250)",
      "rgb(56, 189, 248)",
      "rgb(45, 212, 191)",
      "rgb(163, 230, 53)",
    ]);
    // The tick: on the selected one only.
    expect(swatch("Amber").querySelector("[data-icon='check']")).not.toBeNull();
    expect(swatch("Violet").querySelector("[data-icon='check']")).toBeNull();
  });

  it("saves one the moment it is picked, and updates /api/me so the app recolours", async () => {
    mockApi();
    const queryClient = await renderGeneral();

    await userEvent.click(swatch("Violet"));

    await waitFor(() => expect(texts()).toEqual(["Accent colour: Violet. Saved for you."]));
    expect(notifications[0].intent).toBe("success");
    expect(writes()).toEqual([
      { method: "PUT", path: "/api/settings/accent", body: { accent: "violet" } },
    ]);
    expect(swatch("Violet")).toHaveAttribute("aria-pressed", "true");
    expect(swatch("Amber")).toHaveAttribute("aria-pressed", "false");
    expect(swatch("Violet").querySelector("[data-icon='check']")).not.toBeNull();
    expect(queryClient.getQueryData<Me>(["me"])?.accent).toBe("violet");
    expect(queryClient.getQueryData<General>(["settings", "general"])?.accent).toBe("violet");
    // Nothing else depends on the accent: no other page is asked again.
    expect(invalidated(queryClient, ["time", { span: "Day" }])).toBe(false);
  });

  it("saves the picks in the order made, the last one staying", async () => {
    mockApi();
    const queryClient = await renderGeneral();

    await userEvent.click(swatch("Sky"));
    await userEvent.click(swatch("Teal"));

    await waitFor(() => expect(writes()).toHaveLength(2));
    expect(writes().map((call) => call.body)).toEqual([{ accent: "sky" }, { accent: "teal" }]);
    await waitFor(() => expect(queryClient.getQueryData<Me>(["me"])?.accent).toBe("teal"));
    expect(swatch("Teal")).toHaveAttribute("aria-pressed", "true");
  });

  it("asks nothing for the one already picked", async () => {
    mockApi();
    await renderGeneral();

    await userEvent.click(swatch("Amber"));

    expect(writes()).toEqual([]);
    expect(texts()).toEqual([]);
  });

  it("rings the saved one again when a pick fails, and says why", async () => {
    mockApi({ write: () => json({ detail: "WorkTimer had a problem" }, 500) });
    const queryClient = await renderGeneral();

    await userEvent.click(swatch("Rose"));

    await waitFor(() => expect(texts()).toEqual(["WorkTimer had a problem"]));
    expect(notifications[0].intent).toBe("error");
    await waitFor(() => expect(swatch("Amber")).toHaveAttribute("aria-pressed", "true"));
    expect(swatch("Rose")).toHaveAttribute("aria-pressed", "false");
    expect(queryClient.getQueryData<Me>(["me"])?.accent).toBe("amber");
  });

  it("previews a button, a link, a ticked box and a selected tab, none of which reacts", async () => {
    mockApi();
    await renderGeneral();

    const preview = card(ACCENT_TITLE).querySelector<HTMLElement>("[data-preview]")!;
    expect(preview).toHaveAttribute("inert");
    expect(preview).toHaveTextContent(/^PreviewSaveA linkTickedSelected tab$/i);
    const q = within(preview);
    expect(q.getByRole("button", { name: SAVE })).toBeInTheDocument();
    expect(q.getByRole("button", { name: "A link" })).toBeInTheDocument();
    expect(q.getByRole("checkbox", { name: "Ticked" })).toBeChecked();
    expect(q.getByRole("tab", { name: "Selected tab" })).toHaveAttribute("aria-selected", "true");
  });
});
