import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { PHONE_QUERY } from "../shell/nav";
import { setNotifier, type Notification } from "../shell/notify";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import type { Tag } from "./TagDrawer";
import {
  ADD_TAG,
  DELETE_TEXT,
  INTRO,
  NO_TAGS,
  RESET,
  RESET_CONFIRM,
  RESET_TEXT,
  RESET_TITLE,
  TagsSection,
  TITLE,
} from "./TagsSection";

const PATH = "/api/settings/tags";

/** config/devops_tags.yml.template's tags, as the API answers them. */
const SHIPPED: Tag[] = [
  { name: "Bug", icon: "bug_report", color: "#b71c1c" },
  { name: "Feature", icon: "star", color: "#ffb300" },
  { name: "Estimate", icon: "assignment", color: "#e57399" },
  { name: "Change Request", icon: "edit", color: "#1976d2" },
  { name: "New", icon: "new_releases", color: "#388e3c" },
];

/** The user's tags before a test: in their own order, not by name. */
function mine(): Tag[] {
  return [
    { name: "feature", icon: "star", color: "#fbbf24" },
    { name: "Bug", icon: "bug_report", color: "#b71c1c" },
    { name: "Launch", icon: "rocket_launch", color: "#a78bfa" },
    { name: "Plain", icon: null, color: "red" },
  ];
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

interface Call {
  method: string;
  path: string;
  query: Record<string, string>;
  body?: Record<string, unknown>;
}

let calls: Call[] = [];
let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};
/** Set: the next GET takes the tags as they are then, and answers once it resolves. */
let heldRead: Promise<void> | null = null;

/** Holds back the next GET's answer; the function returned lets it go. */
function holdNextRead(): () => void {
  let release = () => {};
  heldRead = new Promise<void>((resolve) => (release = resolve));
  return release;
}

function writes(): Call[] {
  return calls.filter((call) => call.method !== "GET");
}

function texts(): string[] {
  return notifications.map((notification) => notification.text);
}

interface Answers {
  /** The tags before the test (else mine()). */
  tags?: Tag[];
  /** An answer instead of the change's own. */
  write?: (call: Call) => Response | undefined;
  /** GET's answer instead of the tags. */
  read?: () => Response;
}

/**
 * The API, as work_item_settings keeps the tags: an add after the others, an
 * edit in its place, a delete by name, a reset to the shipped ones; each
 * answers the tags as they are then.
 */
function mockApi(answers: Answers = {}) {
  calls = [];
  let stored = answers.tags ?? mine();
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(String(input), "http://localhost");
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const call = {
        method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        body,
      };
      calls.push(call);
      if (url.pathname === PATH && method === "GET" && heldRead) {
        const [held, then] = [heldRead, stored];
        heldRead = null;
        await held;
        return json(then);
      }
      if (url.pathname === PATH && method === "GET") return answers.read?.() ?? json(stored);
      if (!url.pathname.startsWith(PATH)) return json({ detail: "Not found" }, 404);
      const refused = answers.write?.(call);
      if (refused) return refused;
      if (url.pathname === `${PATH}/reset`) stored = SHIPPED.map((tag) => ({ ...tag }));
      else if (method === "DELETE") stored = stored.filter((tag) => tag.name !== call.query.name);
      else if (method === "POST") stored = [...stored, { icon: null, color: "#b71c1c", ...body }];
      else
        stored = stored.map((tag) =>
          tag.name !== body.original
            ? tag
            : {
                name: body.name,
                icon: body.icon ?? tag.icon,
                color: body.color ?? tag.color,
              },
        );
      return json(stored, method === "POST" && url.pathname === PATH ? 201 : 200);
    }),
  );
}

/** A window phone-wide or not: only the phone query matches, and only on a phone. */
function stubScreen(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query === PHONE_QUERY,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
  stubScreen(false);
});

afterEach(() => {
  stopNotifying();
  vi.unstubAllGlobals();
  heldRead = null;
});

function renderSection(client: QueryClient = createQueryClient()) {
  return render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={client}>
        <TagsSection />
      </QueryClientProvider>
    </FluentProvider>,
  );
}

/**
 * The card, also while Fluent's focus manager still marks the page behind a
 * closed drawer or dialog aria-hidden in jsdom (src/test/overlays.ts).
 */
function card(): HTMLElement {
  return screen.getByRole("region", { name: TITLE, hidden: true });
}

/** The section, its tags loaded. */
async function renderLoaded(client?: QueryClient) {
  renderSection(client);
  await waitFor(() => expect(within(card()).getByRole("button", { name: ADD_TAG })).toBeEnabled());
  return userEvent.setup();
}

/** The table's rows, each its cells' texts (the header's included). */
function rows(): string[][] {
  const table = within(card()).getByRole("table", { name: "Your tags, by name", hidden: true });
  return [...table.querySelectorAll("tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent ?? ""),
  );
}

/** The names the table lists, in order. */
function names(): string[] {
  return rows()
    .slice(1)
    .map(([name]) => name);
}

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

function anyAlert(): HTMLElement | null {
  return screen.queryByRole("alertdialog", { hidden: true });
}

function inside(element: HTMLElement) {
  return {
    button: (name: string) => within(element).getByRole("button", { name, hidden: true }),
    name: () => within(element).getByRole("textbox", { name: /^Name/, hidden: true }),
  };
}

describe("the card", () => {
  it("is a region its title names from the first render on", () => {
    mockApi();
    renderSection();

    const region = card();
    expect(within(region).getByRole("heading", { level: 3 })).toHaveTextContent(TITLE);
    expect(region).toHaveTextContent(INTRO);
    expect(within(region).getByRole("button", { name: ADD_TAG })).toBeDisabled();
    expect(within(region).getByRole("button", { name: RESET })).toBeDisabled();
  });

  it("lists the tags by name, case aside: icon with its name, colour, edit and delete", async () => {
    mockApi();
    await renderLoaded();

    expect(rows()).toEqual([
      ["Name", "Icon", "Colour", "Actions"],
      ["Bug", "Bug", "#b71c1c", ""],
      ["feature", "Star", "Amber", ""],
      // An icon outside the set by its stored name; none as the plain tag.
      ["Launch", "rocket_launch", "Violet", ""],
      ["Plain", "Tag", "red", ""],
    ]);
    const table = within(card()).getByRole("table");
    const icons = [...table.querySelectorAll("tbody svg[data-icon]")].map((icon) =>
      icon.getAttribute("data-icon"),
    );
    expect(icons).toEqual(
      ["bug", "edit", "trash", "star", "edit", "trash"].concat([
        "tag",
        "edit",
        "trash",
        "tag",
        "edit",
        "trash",
      ]),
    );
    // Each colour a chip in it, its text readable on it; one it can't show in slate.
    const chips = [...table.querySelectorAll<HTMLElement>("[data-tag-colour]")];
    expect(chips.map((chip) => [chip.style.backgroundColor, chip.style.color])).toEqual([
      ["rgb(183, 28, 28)", "rgb(255, 255, 255)"],
      ["rgb(251, 191, 36)", "rgb(15, 23, 42)"],
      ["rgb(167, 139, 250)", "rgb(15, 23, 42)"],
      ["rgb(148, 163, 184)", "rgb(15, 23, 42)"],
    ]);
    for (const name of ["Bug", "feature", "Launch", "Plain"]) {
      expect(within(card()).getByRole("button", { name: `Edit ${name}` })).toBeEnabled();
      expect(within(card()).getByRole("button", { name: `Delete ${name}` })).toBeEnabled();
    }
    expect(within(card()).getByRole("button", { name: RESET })).toBeEnabled();
  });

  it("says when there are no tags", async () => {
    mockApi({ tags: [] });
    await renderLoaded();

    expect(card()).toHaveTextContent(NO_TAGS);
    expect(within(card()).queryByRole("table")).toBeNull();
  });

  it("says why the tags could not be had, with nothing to change", async () => {
    mockApi({ read: () => json({ detail: "Not found" }, 404) });
    renderSection();

    expect(await within(card()).findByText("Not found")).toBeInTheDocument();
    expect(within(card()).getByRole("button", { name: ADD_TAG })).toBeDisabled();
    expect(within(card()).getByRole("button", { name: RESET })).toBeDisabled();
  });

  it("is a list at a phone's width, one tag a row", async () => {
    stubScreen(true);
    mockApi();
    await renderLoaded();

    expect(within(card()).queryByRole("table")).toBeNull();
    const list = within(card()).getByRole("list", { name: "Your tags, by name" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "BugBug#b71c1c",
      "featureStarAmber",
      "Launchrocket_launchViolet",
      "PlainTagred",
    ]);
    expect(within(items[0]).getByRole("button", { name: "Edit Bug" })).toBeInTheDocument();
    expect(within(items[0]).getByRole("button", { name: "Delete Bug" })).toBeInTheDocument();
  });
});

describe("the drawer", () => {
  it("adds a tag, which the list shows in its place by name", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: ADD_TAG }));
    const drawer = await findOverlay("Add a tag");
    // Another tag's name, case aside, is refused before it is sent.
    await user.type(inside(drawer).name(), "launch");
    expect(within(drawer).getByRole("alert", { hidden: true })).toHaveTextContent(
      "A tag named 'launch' already exists.",
    );
    expect(inside(drawer).button("Save")).toBeDisabled();
    await user.clear(inside(drawer).name());
    await user.type(inside(drawer).name(), "Customer request");
    await user.click(inside(drawer).button("Person"));
    await user.click(inside(drawer).button("Save"));

    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(writes()).toEqual([
      {
        method: "POST",
        path: PATH,
        query: {},
        body: { name: "Customer request", icon: "person", color: "#38bdf8" },
      },
    ]);
    expect(names()).toEqual(["Bug", "Customer request", "feature", "Launch", "Plain"]);
    expect(rows()[2]).toEqual(["Customer request", "Person", "Sky", ""]);
    expect(texts()).toEqual(["Tag Customer request saved"]);
  });

  it("edits a tag with a rename, the list following", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: "Edit Bug" }));
    const drawer = await findOverlay("Edit Bug");
    await user.clear(inside(drawer).name());
    await user.type(inside(drawer).name(), "Defect");
    await user.click(inside(drawer).button("Save"));

    await waitFor(() => expect(anyOverlay()).toBeNull());
    expect(writes().map((call) => call.body)).toEqual([
      { original: "Bug", name: "Defect", icon: null, color: null },
    ]);
    expect(names()).toEqual(["Defect", "feature", "Launch", "Plain"]);
    expect(rows()[1]).toEqual(["Defect", "Bug", "#b71c1c", ""]);
    expect(texts()).toEqual(["Renamed Bug to Defect"]);
  });
});

describe("delete", () => {
  it("asks first, and Cancel keeps the tag", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: "Delete Bug" }));
    const dialog = await findAlert("Delete Bug?");
    expect(dialog).toHaveTextContent(DELETE_TEXT);
    await user.click(inside(dialog).button("Cancel"));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(writes()).toEqual([]);
    expect(names()).toEqual(["Bug", "feature", "Launch", "Plain"]);
  });

  it("closes on Escape, deleting nothing", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: "Delete Bug" }));
    await findAlert("Delete Bug?");
    await user.keyboard("{Escape}");

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(writes()).toEqual([]);
  });

  it("drops the tag by its name on Delete", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: "Delete Launch" }));
    const dialog = await findAlert("Delete Launch?");
    await user.click(inside(dialog).button("Delete"));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(writes()).toEqual([
      { method: "DELETE", path: PATH, query: { name: "Launch" }, body: undefined },
    ]);
    expect(names()).toEqual(["Bug", "feature", "Plain"]);
    expect(texts()).toEqual(["Deleted Launch"]);
  });

  it("keeps the question with the server's refusal", async () => {
    const refusal = "Your devops_tags.yml could not be read, so nothing was saved";
    mockApi({ write: () => json({ detail: refusal }, 409) });
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: "Delete Bug" }));
    const dialog = await findAlert("Delete Bug?");
    await user.click(inside(dialog).button("Delete"));

    expect(await within(dialog).findByText(refusal)).toBeInTheDocument();
    expect(names()).toEqual(["Bug", "feature", "Launch", "Plain"]);
    expect(texts()).toEqual([]);
  });
});

describe("reset", () => {
  it("asks first, naming the five shipped tags, then puts them back", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: RESET }));
    const dialog = await findAlert(RESET_TITLE);
    expect(dialog).toHaveTextContent(RESET_TEXT);
    expect(RESET_TEXT).toBe(
      "Your tags are replaced by the five WorkTimer ships with: Bug, Feature, Estimate, " +
        "Change Request and New.",
    );
    await user.click(inside(dialog).button(RESET_CONFIRM));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(writes().map((call) => [call.method, call.path])).toEqual([["POST", `${PATH}/reset`]]);
    expect(names()).toEqual(["Bug", "Change Request", "Estimate", "Feature", "New"]);
    expect(rows().slice(1)).toEqual([
      ["Bug", "Bug", "#b71c1c", ""],
      ["Change Request", "Pencil", "#1976d2", ""],
      ["Estimate", "Clipboard", "#e57399", ""],
      ["Feature", "Star", "#ffb300", ""],
      ["New", "Badge", "#388e3c", ""],
    ]);
    expect(texts()).toEqual(["Tags reset"]);
  });

  it("changes nothing on Cancel", async () => {
    mockApi();
    const user = await renderLoaded();

    await user.click(within(card()).getByRole("button", { name: RESET }));
    const dialog = await findAlert(RESET_TITLE);
    await user.click(inside(dialog).button("Cancel"));

    await waitFor(() => expect(anyAlert()).toBeNull());
    expect(writes()).toEqual([]);
  });
});

describe("a read on its way when a change starts", () => {
  type Change = (user: ReturnType<typeof userEvent.setup>) => Promise<void>;
  const changes: [string, Change, string[]][] = [
    [
      "an added tag",
      async (user) => {
        await user.click(within(card()).getByRole("button", { name: ADD_TAG }));
        const drawer = await findOverlay("Add a tag");
        await user.type(inside(drawer).name(), "Spike");
        await user.click(inside(drawer).button("Save"));
        await waitFor(() => expect(anyOverlay()).toBeNull());
      },
      ["Bug", "feature", "Launch", "Plain", "Spike"],
    ],
    [
      "a delete",
      async (user) => {
        await user.click(within(card()).getByRole("button", { name: "Delete Launch" }));
        await user.click(inside(await findAlert("Delete Launch?")).button("Delete"));
        await waitFor(() => expect(anyAlert()).toBeNull());
      },
      ["Bug", "feature", "Plain"],
    ],
    [
      "a reset",
      async (user) => {
        await user.click(within(card()).getByRole("button", { name: RESET }));
        await user.click(inside(await findAlert(RESET_TITLE)).button(RESET_CONFIRM));
        await waitFor(() => expect(anyAlert()).toBeNull());
      },
      ["Bug", "Change Request", "Estimate", "Feature", "New"],
    ],
  ];

  it.each(changes)("never puts back the tags from before %s", async (_, change, after) => {
    mockApi();
    const client = createQueryClient();
    const user = await renderLoaded(client);
    const before = names();

    // A read on its way (as a tab's focus starts one), with the tags from before the change.
    const release = holdNextRead();
    void client.refetchQueries();
    await waitFor(() => expect(calls.filter((call) => call.method === "GET")).toHaveLength(2));
    await change(user);
    await waitFor(() => expect(names()).toEqual(after));

    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(names()).toEqual(after);
    expect(names()).not.toEqual(before);
  });
});
