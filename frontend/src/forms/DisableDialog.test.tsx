import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import type { RunningTimer } from "../timers/useTimers";
import {
  DISABLE_CUSTOMER_TEXT,
  DISABLE_PROJECT_TEXT,
  DisableDialog,
  RESTART_TEXT,
  STOP_PROJECT_TEXT,
  type DisableTarget,
} from "./DisableDialog";

type TimeCustomer = components["schemas"]["TimeCustomer"];

const BUILD = { id: 11, name: "Build", hours: 2.5, bonus: 1000, running: false };
const SUPPORT = { id: 12, name: "Support", hours: 0, bonus: 0, running: false };
const ACME: TimeCustomer = {
  id: 1,
  name: "Acme",
  currency: "SEK",
  color: "#38bdf8",
  projects: [BUILD, SUPPORT],
};
const DISABLE_BUILD: DisableTarget = { kind: "project", customer: ACME, project: BUILD };
const DISABLE_ACME: DisableTarget = { kind: "customer", customer: ACME };

/** A timer running on one of Acme's projects. */
function timerOn(projectId: number, projectName: string): RunningTimer {
  return {
    id: 500 + projectId,
    customer_id: 1,
    customer_name: "Acme",
    project_id: projectId,
    project_name: projectName,
    start_epoch: 1_772_000_000,
    start_local: "2026-02-25 07:13:20",
    long: false,
    since_yesterday: false,
    warnings: [],
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Answers {
  /** The running timers (GET /api/timers). */
  timers?: RunningTimer[];
  /** The disable's answer, each try in turn; one that throws is a network error. */
  disable?: Array<() => Response>;
}

/** What the dialog asked, by method and path, with the JSON it sent. */
interface Call {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

function mockApi({ timers = [], disable = [] }: Answers = {}) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: url.pathname, body });
      if (method === "GET" && url.pathname === "/api/timers") return json({ timers });
      if (method === "POST" && url.pathname.endsWith("/disable")) {
        const answer = disable.shift();
        return answer ? answer() : json({ id: 1, name: "Disabled", enabled: false });
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

function disables(): Call[] {
  return calls.filter((call) => call.method === "POST");
}

function timersAsked(): number {
  return calls.filter((call) => call.path === "/api/timers").length;
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => stopNotifying());

/**
 * The open alert dialog named `name`, also when Fluent's focus manager has
 * marked it aria-hidden in jsdom (as src/test/overlays.ts finds a dialog).
 */
async function findAlert(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = screen.queryAllByRole("alertdialog", { hidden: true }).find((dialog) => {
      const ids = (dialog.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean);
      const label = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      return label.trim() === name;
    });
    if (!found) throw new Error(`No open alert dialog named "${name}"`);
    return found;
  });
}

async function renderDialog(target: DisableTarget, title: string) {
  const onClose = vi.fn();
  const queryClient = createQueryClient();
  const invalidated = vi.spyOn(queryClient, "invalidateQueries");
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={queryClient}>
        <DisableDialog target={target} onClose={onClose} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  // The running timers have loaded.
  await waitFor(() => expect(timersAsked()).toBe(1));
  const dialog = await findAlert(title);
  const q = within(dialog);
  return {
    onClose,
    dialog,
    invalidatedKeys: () => invalidated.mock.calls.map(([filters]) => filters?.queryKey),
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    buttons: () =>
      q.queryAllByRole("button", { hidden: true }).map((button) => button.textContent),
  };
}

describe("disabling a project", () => {
  it("asks first: what happens, Cancel and Disable", async () => {
    mockApi();
    const { dialog, buttons } = await renderDialog(DISABLE_BUILD, "Disable Build?");

    expect(dialog).toHaveTextContent(DISABLE_PROJECT_TEXT);
    expect(dialog).toHaveTextContent("Add project can enable it again.");
    expect(dialog).not.toHaveTextContent("Data Input");
    expect(dialog).not.toHaveTextContent(RESTART_TEXT);
    expect(buttons()).toEqual(["Cancel", "Disable"]);
    expect(disables()).toEqual([]);
  });

  it("disables it with a request id, notifies, closes and loads the cards again", async () => {
    mockApi();
    const user = userEvent.setup();
    const { onClose, button, invalidatedKeys } = await renderDialog(
      DISABLE_BUILD,
      "Disable Build?",
    );

    await user.click(button("Disable"));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(disables()).toEqual([
      {
        method: "POST",
        path: "/api/projects/11/disable",
        body: { request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) },
      },
    ]);
    expect(notifications).toEqual([{ text: "Build disabled", intent: "success", sticky: false }]);
    await waitFor(() => expect(invalidatedKeys()).toContainEqual(["time"]));
    expect(invalidatedKeys()).toContainEqual(["customer-projects"]);
  });

  it("closes on Cancel and on Escape without disabling", async () => {
    mockApi();
    const user = userEvent.setup();
    const { onClose, button } = await renderDialog(DISABLE_BUILD, "Disable Build?");

    await user.click(button("Cancel"));
    expect(onClose).toHaveBeenCalledOnce();
    await user.keyboard("{Escape}");

    expect(onClose).toHaveBeenCalledTimes(2);
    expect(disables()).toEqual([]);
  });

  it("says its timer runs and offers only Close while the card shows it running", async () => {
    mockApi();
    const user = userEvent.setup();
    const running = { ...BUILD, running: true };
    const { dialog, buttons, button, onClose } = await renderDialog(
      { kind: "project", customer: { ...ACME, projects: [running, SUPPORT] }, project: running },
      "Build's timer is running",
    );

    expect(dialog).toHaveTextContent(STOP_PROJECT_TEXT);
    expect(buttons()).toEqual(["Close"]);
    await user.click(button("Close"));
    expect(onClose).toHaveBeenCalledOnce();
    expect(disables()).toEqual([]);
  });

  it("knows of a timer from the running timers too", async () => {
    mockApi({ timers: [timerOn(11, "Build")] });

    const { buttons } = await renderDialog(DISABLE_BUILD, "Build's timer is running");

    expect(buttons()).toEqual(["Close"]);
  });

  it("shows the server's refusal, with only Close, and loads the timers again", async () => {
    mockApi({ disable: [() => json({ detail: "A timer runs on Build. Stop it first." }, 409)] });
    const user = userEvent.setup();
    const { dialog, button, buttons, onClose } = await renderDialog(
      DISABLE_BUILD,
      "Disable Build?",
    );

    await user.click(button("Disable"));

    await waitFor(() => expect(dialog).toHaveTextContent("A timer runs on Build. Stop it first."));
    expect(buttons()).toEqual(["Close"]);
    await waitFor(() => expect(timersAsked()).toBe(2));
    expect(onClose).not.toHaveBeenCalled();
    expect(notifications).toEqual([]);
  });

  it("keeps the dialog open after a network error, and a retry sends the same request id", async () => {
    mockApi({
      disable: [
        () => {
          throw new TypeError("Failed to fetch");
        },
        () => json({ id: 11, customer_id: 1, name: "Build", enabled: false, work_item_id: null }),
      ],
    });
    const user = userEvent.setup();
    const { dialog, button, onClose } = await renderDialog(DISABLE_BUILD, "Disable Build?");

    await user.click(button("Disable"));
    await waitFor(() => expect(dialog).toHaveTextContent("Could not reach WorkTimer"));
    expect(onClose).not.toHaveBeenCalled();
    await user.click(button("Disable"));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    const [first, retry] = disables();
    expect(retry.body?.request_id).toBe(first.body?.request_id);
  });
});

describe("disabling a customer", () => {
  it("asks first and says the tracker connection restarts", async () => {
    mockApi();

    const { dialog, buttons } = await renderDialog(DISABLE_ACME, "Disable Acme?");

    expect(dialog).toHaveTextContent(`${DISABLE_CUSTOMER_TEXT} ${RESTART_TEXT}`);
    expect(dialog).toHaveTextContent("Add customer can enable it again.");
    expect(dialog).not.toHaveTextContent("Data Input");
    expect(buttons()).toEqual(["Cancel", "Disable"]);
  });

  it("disables it and notifies that the tracker connection restarts", async () => {
    mockApi();
    const user = userEvent.setup();
    const { onClose, button } = await renderDialog(DISABLE_ACME, "Disable Acme?");

    await user.click(button("Disable"));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(disables()).toMatchObject([{ path: "/api/customers/1/disable" }]);
    expect(notifications).toEqual([
      { text: "Acme disabled · your tracker connection restarts", intent: "success", sticky: false },
    ]);
  });

  it("names the project whose timer runs, one the card does not show too", async () => {
    // Old is disabled: not on the card, but its timer still runs.
    mockApi({ timers: [timerOn(13, "Old")] });

    const { dialog, buttons } = await renderDialog(DISABLE_ACME, "A timer runs on Acme");

    expect(dialog).toHaveTextContent(
      "Old's timer is running. Stop it first, then disable the customer.",
    );
    expect(buttons()).toEqual(["Close"]);
  });

  it("knows of a timer from the card's rows too", async () => {
    mockApi();
    const projects = [BUILD, { ...SUPPORT, running: true }];

    const { dialog, buttons } = await renderDialog(
      { kind: "customer", customer: { ...ACME, projects } },
      "A timer runs on Acme",
    );

    expect(dialog).toHaveTextContent("Support's timer is running.");
    expect(buttons()).toEqual(["Close"]);
  });
});
