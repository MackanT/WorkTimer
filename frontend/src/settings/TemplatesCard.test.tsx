import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { markSignedOut } from "../api/session";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import {
  CANCEL,
  HELP,
  INTRO,
  LEVEL,
  NOT_SAVED,
  PLACEHOLDER,
  RESET,
  RESET_CONFIRM,
  RESET_TEXT,
  SAVE,
  TEMPLATE,
  TemplatesCard,
  TITLE,
} from "./TemplatesCard";

type Templates = components["schemas"]["DescriptionTemplates"];

const PATH = "/api/settings/work-items/templates";
const RESET_PATH = "/api/settings/work-items/templates/reset";

/** The templates WorkTimer ships, by level (config_ui.yml's, shortened). */
const SHIPPED: Readonly<Record<string, string>> = {
  Epic: "**Created Date:** {{today}}\n\n## Strategic Goal\n",
  Feature: "**Created Date:** {{today}}\n\n## Feature Description\n",
  "User Story": "**Received Date:** {{today}}\n**Source:** {{source}}\n",
};

/** The user's own, over them: Epic's, and one for a level that ships none. */
const OWN: Readonly<Record<string, string>> = {
  Epic: "## Our epic\n{{today}}\n",
  Bug: "## Steps\n",
};

/** The levels in the API's order. */
const LEVELS = ["Epic", "Feature", "User Story", "Task", "Bug"];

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

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

interface Answers {
  /** The levels GET answers (else LEVELS). */
  levels?: string[];
  /** A change's answer, instead of making it. */
  write?: (call: Call) => Response | undefined;
}

/**
 * The API, as the server keeps the templates: the shipped ones with the
 * user's own over them; a save makes the text the level's own, a reset drops
 * it. Each answers the level as it is then, and every GET the levels. The
 * store outlives a render, as the user's file does.
 */
function mockApi(answers: Answers = {}) {
  calls = [];
  const own: Record<string, string> = { ...OWN };
  const level = (name: string) => {
    const ships = Object.hasOwn(SHIPPED, name) ? SHIPPED[name] : "";
    const text = Object.hasOwn(own, name) ? own[name] : ships;
    return { level: name, text, shipped: text === ships };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const call = { method, path, body };
      calls.push(call);
      if (path === PATH && method === "GET") {
        return json({ levels: (answers.levels ?? LEVELS).map(level) } satisfies Templates);
      }
      const refused = answers.write?.(call);
      if (refused) return refused;
      if (path === PATH && method === "PUT") {
        own[body.level] = body.text;
        return json(level(body.level));
      }
      if (path === RESET_PATH && method === "POST") {
        delete own[body.level];
        return json(level(body.level));
      }
      return json({ detail: "Not found" }, 404);
    }),
  );
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
});

/** The card on a page of its own, as a reload gives it: a new query cache. */
function renderCard() {
  return render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <TemplatesCard />
      </QueryClientProvider>
    </FluentProvider>,
  );
}

function card(): HTMLElement {
  return screen.getByRole("region", { name: TITLE });
}

/** The card, its levels loaded. */
async function renderLoaded() {
  const view = renderCard();
  await within(card()).findByRole("combobox", { name: LEVEL });
  return view;
}

function level(): HTMLSelectElement {
  return within(card()).getByRole("combobox", { name: LEVEL }) as HTMLSelectElement;
}

function box(): HTMLTextAreaElement {
  return within(card()).getByRole("textbox", { name: TEMPLATE }) as HTMLTextAreaElement;
}

function button(name: string): HTMLElement {
  return within(card()).getByRole("button", { name });
}

/** The texts Level offers, in order. */
function levelTexts(): string[] {
  return [...level().options].map((option) => option.textContent ?? "");
}

/** Types `text` in place of the box's (userEvent reads { and [ as keys: doubled, they are typed). */
async function replaceText(user: ReturnType<typeof userEvent.setup>, text: string) {
  await user.clear(box());
  await user.type(
    box(),
    text.replaceAll("{", "{{").replaceAll("[", "[[").replaceAll("\n", "{Enter}"),
  );
}

function dialog(): HTMLElement {
  return screen.getByRole("alertdialog");
}

describe("the card", () => {
  it("opens on the first level, with its text as stored, the help and nothing to save", async () => {
    mockApi();
    await renderLoaded();

    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
    expect(card()).toHaveTextContent(INTRO);
    expect(level()).toHaveValue("Epic");
    expect(levelTexts()).toEqual(LEVELS);
    expect(box()).toHaveValue(OWN.Epic);
    expect(box()).toHaveAttribute("placeholder", PLACEHOLDER);
    expect(box()).toHaveAccessibleDescription(HELP);
    // The user's own: it can go back to the shipped one; nothing to save yet.
    expect(button(SAVE)).toBeDisabled();
    expect(button(RESET)).toBeEnabled();
    expect(calls).toEqual([{ method: "GET", path: PATH, body: undefined }]);
  });

  it("shows each level's text, and a level without one empty with the placeholder", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(level(), "Feature");
    expect(box()).toHaveValue(SHIPPED.Feature);
    // The shipped one already: nothing to reset.
    expect(button(RESET)).toBeDisabled();

    await user.selectOptions(level(), "Task");
    expect(box()).toHaveValue("");
    expect(box()).toHaveAttribute("placeholder", PLACEHOLDER);
    expect(button(SAVE)).toBeDisabled();
    expect(button(RESET)).toBeDisabled();

    // The user's own for a level that ships none.
    await user.selectOptions(level(), "Bug");
    expect(box()).toHaveValue(OWN.Bug);
    expect(button(RESET)).toBeEnabled();
  });

  it("takes any level name, one an object has a property for included", async () => {
    const user = userEvent.setup();
    mockApi({ levels: ["Epic", "constructor"] });
    await renderLoaded();

    await user.selectOptions(level(), "constructor");
    expect(box()).toHaveValue("");
    expect(button(SAVE)).toBeDisabled();
    await user.type(box(), "x");
    await user.selectOptions(level(), "Epic");

    expect(levelTexts()).toEqual(["Epic", `constructor${NOT_SAVED}`]);
  });

  it("says it loads, and shows the API's error when the templates do not load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async () => json({ detail: "Not found" }, 404)),
    );
    renderCard();

    expect(within(card()).getByText("Loading…")).toBeInTheDocument();
    expect(await within(card()).findByText("Not found")).toBeInTheDocument();
    expect(within(card()).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
  });

  it("shows nothing of its own once signed out: the banner says it", async () => {
    mockApi();
    markSignedOut();
    renderCard();

    await waitFor(() => expect(within(card()).queryByText("Loading…")).toBeNull());
    expect(within(card()).queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("editing and saving", () => {
  it("keeps an edit while another level shows, and saves the level shown alone", async () => {
    const user = userEvent.setup();
    mockApi();
    const view = await renderLoaded();
    const feature = "## What it does\n**Source:** {{source}}\n";
    const story = "## The story\n";

    await user.selectOptions(level(), "Feature");
    await replaceText(user, feature);
    expect(box()).toHaveValue(feature);
    expect(button(SAVE)).toBeEnabled();
    expect(button(RESET)).toBeEnabled();

    // Another level: its own text; the edit waits, its level marked.
    await user.selectOptions(level(), "User Story");
    expect(box()).toHaveValue(SHIPPED["User Story"]);
    expect(button(SAVE)).toBeDisabled();
    expect(levelTexts()).toEqual(["Epic", `Feature${NOT_SAVED}`, "User Story", "Task", "Bug"]);
    await replaceText(user, story);

    // Back: the edit as it was.
    await user.selectOptions(level(), "Feature");
    expect(box()).toHaveValue(feature);
    await user.click(button(SAVE));

    await waitFor(() =>
      expect(texts()).toEqual(["Feature template saved. New work items use it."]),
    );
    expect(notifications[0].intent).toBe("success");
    expect(writes()).toEqual([
      { method: "PUT", path: PATH, body: { level: "Feature", text: feature } },
    ]);
    // As saved: nothing to save, and the user's own now, so it can be reset.
    expect(box()).toHaveValue(feature);
    expect(button(SAVE)).toBeDisabled();
    expect(button(RESET)).toBeEnabled();
    // User Story's edit is still an edit, not saved.
    expect(levelTexts()).toEqual(["Epic", "Feature", `User Story${NOT_SAVED}`, "Task", "Bug"]);
    await user.selectOptions(level(), "User Story");
    expect(box()).toHaveValue(story);
    expect(button(SAVE)).toBeEnabled();

    // A reload: the card asks again; the saved one is there, the edit not saved is gone.
    view.unmount();
    await renderLoaded();
    await user.selectOptions(level(), "Feature");
    expect(box()).toHaveValue(feature);
    await user.selectOptions(level(), "User Story");
    expect(box()).toHaveValue(SHIPPED["User Story"]);
  });

  it("takes an edit typed back to the stored text as no change", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(box(), "x");
    expect(button(SAVE)).toBeEnabled();
    await user.type(box(), "{Backspace}");

    expect(box()).toHaveValue(OWN.Epic);
    expect(button(SAVE)).toBeDisabled();
    expect(levelTexts()[0]).toBe("Epic");
  });

  it("counts every character, spaces too, and saves a text emptied as none", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.type(box(), " ");
    expect(button(SAVE)).toBeEnabled();

    await user.clear(box());
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual(["Epic template saved. New work items use it."]));
    expect(writes().map((call) => call.body)).toEqual([{ level: "Epic", text: "" }]);
    expect(box()).toHaveValue("");
    // Epic ships one: reset puts it back.
    expect(button(RESET)).toBeEnabled();
  });

  it("keeps the edit and says why when the save is refused", async () => {
    const user = userEvent.setup();
    const refusal =
      "Your description_templates.yml could not be read, so nothing was saved: fix or remove " +
      "it, then save again";
    mockApi({ write: () => json({ detail: refusal }, 409) });
    await renderLoaded();

    await user.type(box(), "more");
    await user.click(button(SAVE));

    await waitFor(() => expect(texts()).toEqual([refusal]));
    expect(notifications[0].intent).toBe("error");
    expect(box()).toHaveValue(`${OWN.Epic}more`);
    expect(button(SAVE)).toBeEnabled();
  });
});

describe("resetting", () => {
  it("asks first, then puts the shipped one back", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.click(button(RESET));
    expect(within(dialog()).getByRole("heading")).toHaveTextContent("Reset the Epic template?");
    expect(dialog()).toHaveAccessibleDescription(RESET_TEXT);
    await user.click(within(dialog()).getByRole("button", { name: RESET_CONFIRM }));

    await waitFor(() => expect(texts()).toEqual(["Epic template reset."]));
    expect(notifications[0].intent).toBe("success");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes()).toEqual([{ method: "POST", path: RESET_PATH, body: { level: "Epic" } }]);
    expect(box()).toHaveValue(SHIPPED.Epic);
    expect(button(RESET)).toBeDisabled();
    expect(button(SAVE)).toBeDisabled();
  });

  it("changes nothing on Cancel", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.click(button(RESET));
    await user.click(within(dialog()).getByRole("button", { name: CANCEL }));

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(writes()).toEqual([]);
    expect(box()).toHaveValue(OWN.Epic);
    expect(button(RESET)).toBeEnabled();
  });

  it("drops the level's edit, and offers it on a shipped level with one", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(level(), "Feature");
    await user.type(box(), "extra");
    // An edit on the shipped one: a reset would drop it.
    expect(button(RESET)).toBeEnabled();
    await user.click(button(RESET));
    expect(within(dialog()).getByRole("heading")).toHaveTextContent("Reset the Feature template?");
    await user.click(within(dialog()).getByRole("button", { name: RESET_CONFIRM }));

    await waitFor(() => expect(texts()).toEqual(["Feature template reset."]));
    expect(writes().map((call) => call.body)).toEqual([{ level: "Feature" }]);
    expect(box()).toHaveValue(SHIPPED.Feature);
    expect(levelTexts()[1]).toBe("Feature");
    expect(button(RESET)).toBeDisabled();
  });

  it("empties a level that ships none", async () => {
    const user = userEvent.setup();
    mockApi();
    await renderLoaded();

    await user.selectOptions(level(), "Bug");
    await user.click(button(RESET));
    expect(within(dialog()).getByRole("heading")).toHaveTextContent("Reset the Bug template?");
    await user.click(within(dialog()).getByRole("button", { name: RESET_CONFIRM }));

    await waitFor(() => expect(texts()).toEqual(["Bug template reset."]));
    expect(box()).toHaveValue("");
    expect(button(RESET)).toBeDisabled();
  });

  it("says why in the dialog when the reset is refused, and keeps the template", async () => {
    const user = userEvent.setup();
    const refusal =
      "Your description_templates.yml could not be read, so nothing was saved: fix or remove " +
      "it, then save again";
    mockApi({ write: () => json({ detail: refusal }, 409) });
    await renderLoaded();

    await user.click(button(RESET));
    await user.click(within(dialog()).getByRole("button", { name: RESET_CONFIRM }));

    expect(await within(dialog()).findByText(refusal)).toBeInTheDocument();
    expect(texts()).toEqual([]);
    await user.click(within(dialog()).getByRole("button", { name: CANCEL }));
    // The dialog gone first, aria-hidden or not. Fluent's focus manager can leave the page
    // aria-hidden a moment after the dialog has closed (seen once on a busy worker), so the box
    // is read hidden or not.
    await waitFor(() => expect(screen.queryByRole("alertdialog", { hidden: true })).toBeNull());
    expect(screen.getByRole("textbox", { name: TEMPLATE, hidden: true })).toHaveValue(OWN.Epic);
  });
});
