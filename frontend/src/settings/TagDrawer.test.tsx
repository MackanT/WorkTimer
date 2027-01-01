import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { setNotifier, type Notification } from "../shell/notify";
import { TAG_ICONS } from "../shell/tagIcons";
import { findOverlay } from "../test/overlays";
import { theme } from "../theme";
import {
  ADD_TITLE,
  DISCARD_TEXT,
  DISCARD_TITLE,
  HOLDS_SEPARATOR,
  NAME_PLACEHOLDER,
  NEW_COLOUR,
  NEW_ICON,
  PREVIEW_LABEL,
  PREVIEW_PLACEHOLDER,
  TagDrawer,
  type Tag,
} from "./TagDrawer";

const PATH = "/api/settings/tags";

/** The shipped tags, as the API answers them (config/devops_tags.yml.template). */
const SHIPPED: Tag[] = [
  { name: "Bug", icon: "bug_report", color: "#b71c1c" },
  { name: "Feature", icon: "star", color: "#ffb300" },
  { name: "Estimate", icon: "assignment", color: "#e57399" },
  { name: "Change Request", icon: "edit", color: "#1976d2" },
  { name: "New", icon: "new_releases", color: "#388e3c" },
];

/** The swatches' names, in order (the customer form's). */
const SWATCH_NAMES = ["Sky", "Violet", "Teal", "Rose", "Lime", "Amber", "Orange", "Orchid"];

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

/**
 * The tags API: a save answers `answer` (else the tags with the saved one in
 * its place, or after them), or waits while `hold` does.
 */
function mockApi(answer?: () => Response, hold?: Promise<void>) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const path = new URL(String(input), "http://localhost").pathname;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (path !== PATH) return json({ detail: "Not found" }, 404);
      if (hold) await hold;
      if (answer) return answer();
      const saved = { name: body.name, icon: body.icon ?? null, color: body.color ?? "#b71c1c" };
      return method === "POST"
        ? json([...SHIPPED, saved], 201)
        : json(SHIPPED.map((tag) => (tag.name === body.original ? saved : tag)));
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

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

/**
 * The drawer on `tag` (none: Add tag). `beforeSave` is the section's stop of a
 * read on its way: done at once unless given.
 */
async function renderDrawer(
  tag?: Tag,
  tags: Tag[] = SHIPPED,
  beforeSave: () => Promise<unknown> = async () => {},
) {
  const onSaved = vi.fn();
  const onClose = vi.fn();
  const before = vi.fn(beforeSave);
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <TagDrawer
          tag={tag}
          tags={tags}
          beforeSave={before}
          onSaved={onSaved}
          onClose={onClose}
        />
      </QueryClientProvider>
    </FluentProvider>,
  );
  const drawer = await findOverlay(tag ? `Edit ${tag.name}` : ADD_TITLE);
  const q = within(drawer);
  return {
    drawer,
    onSaved,
    onClose,
    beforeSave: before,
    user: userEvent.setup(),
    name: () => q.getByRole("textbox", { name: /^Name/, hidden: true }) as HTMLInputElement,
    button: (name: string) => q.getByRole("button", { name, hidden: true }),
    group: (name: string) => q.getByRole("group", { name, hidden: true }),
    custom: () => q.getByLabelText("Custom colour") as HTMLInputElement,
    question: () => q.queryByRole("alertdialog", { hidden: true }),
  };
}

type Drawer = Awaited<ReturnType<typeof renderDrawer>>;

/** The icons offered, by name, and the one pressed. */
function icons(form: Drawer) {
  const buttons = within(form.group("Icon")).getAllByRole("button", { hidden: true });
  return {
    names: buttons.map((button) => button.getAttribute("aria-label")),
    pressed: buttons
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.getAttribute("aria-label")),
  };
}

/** The colours offered, by name, and the one pressed. */
function swatches(form: Drawer) {
  const buttons = within(form.group("Colour")).getAllByRole("button", { hidden: true });
  return {
    names: buttons.map((button) => button.getAttribute("aria-label")),
    pressed: buttons
      .filter((button) => button.getAttribute("aria-pressed") === "true")
      .map((button) => button.getAttribute("aria-label")),
  };
}

/** The preview: its chip's text, the icon it draws and the colour it draws it in. */
function preview(form: Drawer) {
  const group = form.group(PREVIEW_LABEL);
  const chip = group.querySelector<HTMLElement>("[data-preview]")!;
  return {
    text: chip.textContent,
    icon: chip.querySelector("svg")?.getAttribute("data-icon"),
    colour: chip.querySelector<HTMLElement>("[data-tag-colour]")!.style.color,
    border: chip.style.borderColor,
  };
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

describe("adding a tag", () => {
  it("starts with no name, the flag in Sky, and a preview saying Tag name", async () => {
    mockApi();
    const form = await renderDrawer();

    expect(form.name()).toHaveValue("");
    expect(form.name()).toHaveAttribute("placeholder", NAME_PLACEHOLDER);
    expect(form.name()).toBeRequired();
    // The set of tagIcons.ts, in its order, each named by its label.
    expect(icons(form).names).toEqual(TAG_ICONS.map((icon) => icon.label));
    expect(icons(form).pressed).toEqual(["Flag"]);
    expect(form.group("Icon")).toHaveTextContent("Icon · Flag");
    expect(swatches(form).names).toEqual(SWATCH_NAMES);
    expect(swatches(form).pressed).toEqual(["Sky"]);
    expect(form.group("Colour")).toHaveTextContent("Colour · Sky");
    expect(preview(form)).toEqual({
      text: PREVIEW_PLACEHOLDER,
      icon: "flag",
      colour: "rgb(56, 189, 248)",
      border: "rgb(56, 189, 248)",
    });
    expect(NEW_ICON).toBe("flag");
    expect(NEW_COLOUR).toBe("#38bdf8");
    expect(form.button("Save")).toBeDisabled();
  });

  it("saves the name, icon and colour picked, after the others", async () => {
    mockApi();
    const form = await renderDrawer();

    await form.user.type(form.name(), "  Customer request ");
    await form.user.click(form.button("Person"));
    await form.user.click(form.button("Rose"));

    // The preview follows: the name without its spaces, the person in Rose.
    expect(preview(form)).toMatchObject({
      text: "Customer request",
      icon: "person",
      colour: "rgb(251, 113, 133)",
    });
    expect(icons(form).pressed).toEqual(["Person"]);
    expect(form.group("Colour")).toHaveTextContent("Colour · Rose");
    await form.user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: PATH,
        body: { name: "Customer request", icon: "person", color: "#fb7185" },
      },
    ]);
    expect(form.onSaved).toHaveBeenCalledWith([
      ...SHIPPED,
      { name: "Customer request", icon: "person", color: "#fb7185" },
    ]);
    expect(texts()).toEqual(["Tag Customer request saved"]);
  });

  it("takes a custom colour, shown by its code", async () => {
    mockApi();
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    fireEvent.change(form.custom(), { target: { value: "#12ABCD" } });

    expect(swatches(form).pressed).toEqual([]);
    expect(form.group("Colour")).toHaveTextContent("Colour · #12abcd");
    expect(preview(form).colour).toBe("rgb(18, 171, 205)");
    await form.user.click(form.button("Save"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()[0].body).toEqual({ name: "Spike", icon: "flag", color: "#12abcd" });
  });

  it.each([
    ["only spaces", "   ", null],
    ["another tag's name, case aside", " bug ", "A tag named 'bug' already exists."],
    ["a name holding ;", "Bug; Feature", HOLDS_SEPARATOR],
  ])("keeps Save disabled for %s", async (_, typed, message) => {
    mockApi();
    const form = await renderDrawer();

    await form.user.type(form.name(), typed);

    expect(form.button("Save")).toBeDisabled();
    if (message) {
      expect(within(form.drawer).getByRole("alert", { hidden: true })).toHaveTextContent(message);
    } else {
      expect(within(form.drawer).queryByRole("alert", { hidden: true })).toBeNull();
    }
    await form.user.keyboard("{Enter}");
    expect(writes()).toEqual([]);
  });

  it("keeps the drawer open with the server's refusal", async () => {
    mockApi(() => json({ detail: "A tag named 'Spike' already exists." }, 409));
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Save"));

    expect(
      await within(form.drawer).findByText("A tag named 'Spike' already exists."),
    ).toBeInTheDocument();
    expect(form.onClose).not.toHaveBeenCalled();
    expect(form.onSaved).not.toHaveBeenCalled();
    expect(texts()).toEqual([]);
    expect(form.button("Save")).toBeEnabled();
  });

  it("says nothing of a refusal a signed-out tab's banner explains", async () => {
    // A 401 ends the tab's session (api/session.ts): the banner says so.
    mockApi(() => json({ detail: "Not signed in" }, 401));
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Save"));

    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(within(form.drawer).queryByText("Not signed in")).toBeNull();
    expect(form.onClose).not.toHaveBeenCalled();
  });

  it("waits while it saves: nothing to change, no closing", async () => {
    let release = () => {};
    mockApi(undefined, new Promise<void>((resolve) => (release = resolve)));
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Save"));

    await waitFor(() => expect(form.name()).toBeDisabled());
    expect(form.button("Bug")).toBeDisabled();
    expect(form.button("Rose")).toBeDisabled();
    expect(form.button("Save")).toBeDisabled();
    expect(form.button("Close")).toBeDisabled();
    release();
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
  });

  it("asks before closing with a name typed, in the tag's words", async () => {
    mockApi();
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Close"));

    const question = form.question()!;
    expect(question).toHaveAccessibleName(DISCARD_TITLE);
    expect(question).toHaveTextContent(DISCARD_TEXT);
    await form.user.click(form.button("Keep editing"));
    expect(form.question()).toBeNull();
    expect(form.name()).toHaveValue("Spike");
    expect(form.onClose).not.toHaveBeenCalled();

    await form.user.click(form.button("Close"));
    await form.user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalled();
    expect(writes()).toEqual([]);
  });

  it("closes at once while nothing is changed", async () => {
    mockApi();
    const form = await renderDrawer();

    await form.user.click(form.button("Close"));

    expect(form.onClose).toHaveBeenCalled();
    expect(form.question()).toBeNull();
  });

  it("asks on Cancel with a name typed, as ✕ does", async () => {
    mockApi();
    const form = await renderDrawer();
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Cancel"));

    const question = form.question()!;
    expect(question).toHaveAccessibleName(DISCARD_TITLE);
    expect(question).toHaveTextContent(DISCARD_TEXT);
    // The question stands in for the footer's buttons.
    expect(within(form.drawer).queryByRole("button", { name: "Cancel", hidden: true })).toBeNull();
    await form.user.click(form.button("Keep editing"));
    expect(form.question()).toBeNull();
    expect(form.name()).toHaveValue("Spike");
    expect(form.onClose).not.toHaveBeenCalled();

    await form.user.click(form.button("Cancel"));
    await form.user.click(form.button("Discard"));
    expect(form.onClose).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual([]);
  });

  it("closes at once on Cancel while nothing is changed", async () => {
    mockApi();
    const form = await renderDrawer();

    await form.user.click(form.button("Cancel"));

    expect(form.onClose).toHaveBeenCalledTimes(1);
    expect(form.question()).toBeNull();
  });

  it("stops a read of the tags on its way before it sends the save", async () => {
    let stopped = () => {};
    const stopping = new Promise<void>((resolve) => (stopped = resolve));
    mockApi();
    const form = await renderDrawer(undefined, SHIPPED, () => stopping);
    await form.user.type(form.name(), "Spike");

    await form.user.click(form.button("Save"));

    await waitFor(() => expect(form.beforeSave).toHaveBeenCalledTimes(1));
    // Sent once the read is stopped, not before.
    expect(writes()).toEqual([]);
    stopped();
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes().map((call) => call.body)).toEqual([
      { name: "Spike", icon: NEW_ICON, color: NEW_COLOUR },
    ]);
  });
});

describe("editing a tag", () => {
  it("starts from the tag, Save disabled until something changes", async () => {
    mockApi();
    const form = await renderDrawer(SHIPPED[0]);

    expect(form.name()).toHaveValue("Bug");
    expect(icons(form).pressed).toEqual(["Bug"]);
    expect(form.group("Icon")).toHaveTextContent("Icon · Bug");
    // A colour that is no swatch: the custom one, named by its code.
    expect(swatches(form).pressed).toEqual([]);
    expect(form.group("Colour")).toHaveTextContent("Colour · #b71c1c");
    expect(form.custom()).toHaveValue("#b71c1c");
    expect(preview(form)).toMatchObject({ text: "Bug", icon: "bug", colour: "rgb(183, 28, 28)" });
    expect(form.button("Save")).toBeDisabled();

    // Spaces around the name are no change.
    await form.user.type(form.name(), "  ");
    expect(form.button("Save")).toBeDisabled();
  });

  it("renames it in its place, keeping its icon and colour", async () => {
    mockApi();
    const form = await renderDrawer(SHIPPED[0]);

    await form.user.clear(form.name());
    await form.user.type(form.name(), "Defect");
    await form.user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    // Only the name: an icon or colour left out keeps the tag's own.
    expect(writes()).toEqual([
      {
        method: "PUT",
        path: PATH,
        body: { original: "Bug", name: "Defect", icon: null, color: null },
      },
    ]);
    expect(form.onSaved).toHaveBeenCalledWith([
      { name: "Defect", icon: null, color: "#b71c1c" },
      ...SHIPPED.slice(1),
    ]);
    expect(texts()).toEqual(["Renamed Bug to Defect"]);
  });

  it("takes its own name in another case", async () => {
    mockApi();
    const form = await renderDrawer(SHIPPED[0]);

    await form.user.clear(form.name());
    await form.user.type(form.name(), "BUG");

    expect(within(form.drawer).queryByRole("alert", { hidden: true })).toBeNull();
    expect(form.button("Save")).toBeEnabled();
  });

  it("refuses another tag's name, case aside", async () => {
    mockApi();
    const form = await renderDrawer(SHIPPED[0]);

    await form.user.clear(form.name());
    await form.user.type(form.name(), "feature");

    expect(within(form.drawer).getByRole("alert", { hidden: true })).toHaveTextContent(
      "A tag named 'feature' already exists.",
    );
    expect(form.button("Save")).toBeDisabled();
  });

  it("sends the icon and colour picked, and says the tag is saved", async () => {
    mockApi();
    const form = await renderDrawer(SHIPPED[1]);

    await form.user.click(form.button("Sparkles"));
    await form.user.click(form.button("Amber"));
    await form.user.click(form.button("Save"));

    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()[0].body).toEqual({
      original: "Feature",
      name: "Feature",
      icon: "auto_awesome",
      color: "#fbbf24",
    });
    expect(texts()).toEqual(["Tag Feature saved"]);
  });

  it("shows an icon outside the set as the plain tag, and keeps it until another is picked", async () => {
    mockApi();
    const rocket: Tag = { name: "Launch", icon: "rocket_launch", color: "#a78bfa" };
    const form = await renderDrawer(rocket, [...SHIPPED, rocket]);

    expect(icons(form).pressed).toEqual([]);
    expect(form.group("Icon")).toHaveTextContent("Icon · rocket_launch");
    expect(form.group("Icon")).toHaveTextContent(
      "Its icon, rocket_launch, shows as the plain tag here and is kept until you pick another.",
    );
    expect(preview(form).icon).toBe("tag");
    expect(swatches(form).pressed).toEqual(["Violet"]);

    // A rename alone keeps it: no icon sent.
    await form.user.type(form.name(), "es");
    await form.user.click(form.button("Save"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()[0].body).toEqual({
      original: "Launch",
      name: "Launches",
      icon: null,
      color: null,
    });
  });

  it("puts the plain tag in place of an icon outside the set once Tag is picked", async () => {
    mockApi();
    const rocket: Tag = { name: "Launch", icon: "rocket_launch", color: "#a78bfa" };
    const form = await renderDrawer(rocket, [...SHIPPED, rocket]);

    await form.user.click(form.button("Tag"));

    expect(icons(form).pressed).toEqual(["Tag"]);
    expect(form.group("Icon")).not.toHaveTextContent("rocket_launch");
    await form.user.click(form.button("Save"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()[0].body).toMatchObject({ icon: "label", color: null });
  });

  it("shows a tag without an icon as the plain tag, and keeps none", async () => {
    mockApi();
    const plain: Tag = { name: "Plain", icon: null, color: "#38bdf8" };
    const form = await renderDrawer(plain, [plain]);

    expect(icons(form).pressed).toEqual(["Tag"]);
    expect(form.group("Icon")).toHaveTextContent("Icon · Tag");
    expect(preview(form).icon).toBe("tag");
    // Tag again is no change.
    await form.user.click(form.button("Tag"));
    expect(form.button("Save")).toBeDisabled();
  });

  it("keeps a colour it can't show as it is unless one is picked", async () => {
    mockApi();
    const odd: Tag = { name: "Odd", icon: "flag", color: "red" };
    const form = await renderDrawer(odd, [odd]);

    expect(form.group("Colour")).toHaveTextContent("Colour · red");
    expect(swatches(form).pressed).toEqual([]);
    // The picker starts on a colour of its own; the preview draws it in slate.
    expect(form.custom()).toHaveValue("#fbbf24");
    expect(preview(form).colour).toBe("rgb(148, 163, 184)");

    await form.user.type(form.name(), "ly");
    await form.user.click(form.button("Save"));
    await waitFor(() => expect(form.onClose).toHaveBeenCalled());
    expect(writes()[0].body).toEqual({ original: "Odd", name: "Oddly", icon: null, color: null });
  });
});
