import { FluentProvider } from "@fluentui/react-components";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import {
  Card,
  DONE_HALF,
  MOVE_TO,
  UNASSIGNED,
  type BoardCard,
  type CardDrag,
  type CardProps,
  type NewItem,
} from "./Card";
import type { MoveTarget } from "./useMove";

/** Webshop's story 103 as GET /api/board/items gives it (tests/test_api_board.py). */
const STORY: BoardCard = {
  customer_id: 6,
  customer: "Demo Webshop",
  project: "Webshop",
  board: "Demo Webshop · Webshop",
  id: 103,
  type: "User Story",
  title: "Show the order summary beside the payment form",
  state: "Active",
  column: "Active",
  done_half: false,
  priority: 2,
  assignee: "Alex Demo",
  parent: { id: 102, type: "Feature", title: "One-page checkout" },
  children: [
    { id: 104, type: "Task", title: "Build the summary component", state: "Active" },
    { id: 105, type: "Task", title: "Write tests for the summary", state: "New" },
  ],
  child_level: { name: "Tasks", type: "Task" },
};

/** The Helpdesk's story 102: a key in its title, one open sub-task. */
const HELPDESK_STORY: BoardCard = {
  ...STORY,
  customer_id: 7,
  customer: "Demo Helpdesk",
  project: null,
  board: "Demo Helpdesk",
  id: 102,
  type: "Story",
  title: "HELP-119 Reset a password without calling support",
  state: "In Review",
  column: "In Review",
  priority: 2,
  assignee: "Robin Demo",
  parent: { id: 101, type: "Epic", title: "HELP-118 Customer portal" },
  children: [
    {
      id: 104,
      type: "Sub-task",
      title: "HELP-121 Expire the link after an hour",
      state: "In Progress",
    },
  ],
  child_level: { name: "Sub-tasks", type: "Sub-task" },
};

function renderCard(more: Partial<CardProps> = {}) {
  const props: CardProps = {
    card: STORY,
    combined: false,
    color: "#a3e635",
    kind: "demo",
    onOpen: vi.fn(),
    moves: [],
    onMove: vi.fn(),
    ...more,
  };
  const view = render(
    <FluentProvider theme={theme}>
      <Card {...props} />
    </FluentProvider>,
  );
  return { ...props, unmount: view.unmount };
}

/** Story 103's Move to… in Active: the board's other columns and its Done column. */
const MOVES: MoveTarget[] = [
  { column: "New", done: false },
  { column: "Resolved", done: false },
  { column: "Closed", done: true },
];

/** A card's drag parts, as Columns.tsx gives them (no DndContext here). */
function dragParts(more: Partial<CardDrag> = {}): CardDrag {
  return {
    ref: vi.fn(),
    listeners: { onKeyDown: vi.fn() },
    describedBy: "drag-help",
    dragging: false,
    ...more,
  };
}

function card(name: string | RegExp = /^#/) {
  return screen.getByRole("article", { name });
}

describe("a card", () => {
  it("is named by its id and title, with its priority, parent and assignee", () => {
    renderCard();

    const story = card("#103 Show the order summary beside the payment form");
    expect(within(story).getByRole("img", { name: "Priority: High" })).toBeInTheDocument();
    expect(within(story).getByText("#103")).toBeInTheDocument();
    expect(within(story).getByText("Feature #102 – One-page checkout")).toBeInTheDocument();
    expect(within(story).getByText("Alex Demo")).toBeInTheDocument();
    expect(within(story).queryByText(DONE_HALF)).not.toBeInTheDocument();
    // A tab's card: no customer line.
    expect(within(story).queryByText("Demo Webshop · Webshop · User Story")).toBeNull();
    // Its edge is the customer's colour.
    expect(story).toHaveStyle({ borderLeft: "3px solid #a3e635" });
  });

  it.each([
    [1, "Critical"],
    [3, "Medium"],
    [4, "Low"],
  ])("names priority %i %s", (priority, name) => {
    renderCard({ card: { ...STORY, priority } });

    expect(screen.getByRole("img", { name: `Priority: ${name}` })).toHaveAttribute(
      "title",
      `Priority: ${name}`,
    );
  });

  it("has no priority dot without a priority, and says Unassigned without an assignee", () => {
    renderCard({ card: { ...STORY, priority: null, assignee: null, parent: null } });

    expect(within(card()).queryByRole("img")).not.toBeInTheDocument();
    expect(within(card()).getByText(UNASSIGNED)).toBeInTheDocument();
    expect(within(card()).queryByText(/–/)).not.toBeInTheDocument(); // no parent line
  });

  it("says ✓ Done in a split column's Done half", () => {
    renderCard({ card: { ...STORY, id: 109, title: "Pay by invoice", done_half: true } });

    expect(within(card("#109 Pay by invoice")).getByText(DONE_HALF)).toBeInTheDocument();
  });

  it("opens the item from its title", async () => {
    const user = userEvent.setup();
    const { onOpen } = renderCard({ card: HELPDESK_STORY });

    await user.click(
      screen.getByRole("button", { name: "HELP-119 Reset a password without calling support" }),
    );

    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: 7, id: 102 });
  });

  it("on the combined board, names the customer's board and the type beside its dot", () => {
    renderCard({ card: HELPDESK_STORY, combined: true, color: "#a78bfa" });

    const line = within(card()).getByText("Demo Helpdesk · Story");
    const dot = line.parentElement!.querySelector("[data-dot]");
    expect(dot).toHaveStyle({ backgroundColor: "#a78bfa" });
  });
});

describe("a card's children", () => {
  it("opens its list from the children line, each child opening its own item", async () => {
    const user = userEvent.setup();
    const { onOpen } = renderCard();
    const toggle = screen.getByRole("button", { name: "2 Tasks" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const rows = within(screen.getByRole("list")).getAllByRole("button");
    expect(rows.map((row) => row.textContent)).toEqual([
      "#104Build the summary componentActive",
      "#105Write tests for the summaryNew",
    ]);
    await user.click(rows[1]);
    expect(onOpen).toHaveBeenCalledExactlyOnceWith({ customerId: 6, id: 105 });

    await user.click(toggle);

    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();
  });

  it("names one child by its type, and the Helpdesk's by its sub-task level", () => {
    renderCard({ card: HELPDESK_STORY });

    expect(screen.getByRole("button", { name: "1 Sub-task" })).toBeInTheDocument();
  });

  it("has no children line without open children", () => {
    renderCard({ card: { ...STORY, children: [] } });

    expect(screen.queryByRole("button", { name: /Tasks?$/ })).not.toBeInTheDocument();
  });
});

describe("a card's ⋮ menu", () => {
  it.each([
    ["demo", "Open in Demo"],
    ["devops", "Open in Azure DevOps"],
    ["jira", "Open in Jira"],
  ] as const)("on a %s tracker links %s to the item's page, in a new tab", async (kind, text) => {
    const user = userEvent.setup();
    renderCard({ kind });

    await user.click(screen.getByRole("button", { name: "More for #103" }));

    const link = await screen.findByRole("menuitem", { name: text });
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/api/work-items/6/103/open");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("names the customer and id the link opens", async () => {
    const user = userEvent.setup();
    renderCard({ card: HELPDESK_STORY, kind: null });

    await user.click(screen.getByRole("button", { name: "More for #102" }));

    expect(await screen.findByRole("menuitem", { name: "Open in its tracker" })).toHaveAttribute(
      "href",
      "/api/work-items/7/102/open",
    );
  });
});

describe("a card's Move to…", () => {
  it("lists where it can go under MOVE TO, before Open in, and moves it there", async () => {
    const user = userEvent.setup();
    const { onMove } = renderCard({ moves: MOVES });

    await user.click(screen.getByRole("button", { name: "More for #103" }));

    const group = await screen.findByRole("group", { name: MOVE_TO });
    expect(
      within(group)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual(["New", "Resolved", "Closed"]);
    const items = screen.getAllByRole("menuitem").map((item) => item.textContent);
    expect(items).toEqual(["New", "Resolved", "Closed", "Open in Demo"]);

    await user.click(within(group).getByRole("menuitem", { name: "Closed" }));

    expect(onMove).toHaveBeenCalledExactlyOnceWith({ column: "Closed", done: true });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  });

  it("has no MOVE TO where it can go nowhere", async () => {
    const user = userEvent.setup();
    renderCard({ moves: [] });

    await user.click(screen.getByRole("button", { name: "More for #103" }));

    expect(await screen.findByRole("menuitem", { name: "Open in Demo" })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: MOVE_TO })).not.toBeInTheDocument();
  });
});

describe("a card that drags", () => {
  it("takes the focus, with its drag instructions, and hands its keys to the drag", async () => {
    const user = userEvent.setup();
    const drag = dragParts();
    render(<div id="drag-help">Press Space to pick it up</div>);
    renderCard({ drag });

    const story = card();
    expect(drag.ref).toHaveBeenCalledWith(story);
    expect(story).toHaveAttribute("tabindex", "0");
    expect(story).toHaveAccessibleDescription("Press Space to pick it up");
    story.focus();
    await user.keyboard(" ");
    expect(drag.listeners!.onKeyDown).toHaveBeenCalled();
  });

  it("does not take the focus without its drag parts (a tracker not connected)", () => {
    renderCard();

    expect(card()).not.toHaveAttribute("tabindex");
    expect(card()).not.toHaveAccessibleDescription();
  });

  it("gives the focus back after a move took it: to the card, or to its ⋮ button", () => {
    const { unmount } = renderCard({ drag: dragParts(), refocus: "card" });
    expect(card()).toHaveFocus();
    unmount();

    renderCard({ drag: dragParts(), refocus: "menu" });
    expect(screen.getByRole("button", { name: "More for #103" })).toHaveFocus();
  });

  it("never takes the focus from where the user put it", () => {
    render(<input aria-label="Elsewhere" />);
    screen.getByRole("textbox", { name: "Elsewhere" }).focus();

    renderCard({ drag: dragParts(), refocus: "card" });

    expect(screen.getByRole("textbox", { name: "Elsewhere" })).toHaveFocus();
  });
});

describe("adding under a card", () => {
  it("has a ＋ beside the ⋮ for its child level, the card its parent", async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn<(item: NewItem) => void>();
    const { onOpen } = renderCard({ onAdd });

    const add = screen.getByRole("button", { name: "Add Task under #103" });
    expect(add).toHaveAttribute("title", "Add Task under #103");
    // Right before the ⋮.
    expect(add.nextElementSibling).toBe(screen.getByRole("button", { name: "More for #103" }));

    await user.click(add);

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "Task",
      parent: 103,
    });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("offers Add <type> in the ⋮ menu too, after Open in", async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn<(item: NewItem) => void>();
    renderCard({ moves: MOVES, onAdd });

    await user.click(screen.getByRole("button", { name: "More for #103" }));

    const add = await screen.findByRole("menuitem", { name: "Add Task" });
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "New",
      "Resolved",
      "Closed",
      "Open in Demo",
      "Add Task",
    ]);
    await user.click(add);

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "Task",
      parent: 103,
    });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
  });

  it("adds a Helpdesk story's sub-task without a project", async () => {
    const user = userEvent.setup();
    const onAdd = vi.fn<(item: NewItem) => void>();
    renderCard({ card: HELPDESK_STORY, onAdd });

    await user.click(screen.getByRole("button", { name: "Add Sub-task under #102" }));

    expect(onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 7,
      project: undefined,
      type: "Sub-task",
      parent: 102,
    });
  });

  it("has neither on the lowest level", async () => {
    const user = userEvent.setup();
    renderCard({
      card: { ...STORY, id: 104, type: "Task", title: "Build it", child_level: null },
      onAdd: vi.fn(),
    });

    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More for #104" }));
    expect(await screen.findByRole("menuitem", { name: "Open in Demo" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Add / })).not.toBeInTheDocument();
  });

  it("has neither without an add (a tracker not connected)", async () => {
    const user = userEvent.setup();
    renderCard();

    expect(screen.queryByRole("button", { name: /^Add / })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More for #103" }));
    expect(await screen.findByRole("menuitem", { name: "Open in Demo" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /^Add / })).not.toBeInTheDocument();
  });
});
