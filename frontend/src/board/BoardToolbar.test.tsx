import { FluentProvider, tabClassNames } from "@fluentui/react-components";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { theme } from "../theme";
import {
  ADD_WORK_ITEM,
  AddWorkItemButton,
  BoardNotice,
  BoardToolbar,
  SyncLine,
  type AddWorkItemButtonProps,
  type BoardToolbarProps,
  type SyncLineProps,
} from "./BoardToolbar";
import type { NewItem } from "./Card";
import type { BoardFilters, BoardView } from "./types";
import type { BoardTab, SyncStatus } from "./useBoard";

function tab(key: string, types: string[], preferred: string, more: Partial<BoardTab> = {}) {
  const [customer, project = null] = key.split(" · ");
  return {
    key,
    label: key,
    customer_id: customer === "Demo Helpdesk" ? 7 : 6,
    customer,
    project,
    color: customer === "Demo Helpdesk" ? "#a78bfa" : "#a3e635",
    tracker: "Demo board",
    kind: "demo",
    connected: true,
    last_sync: "2026-11-28T11:40:00+01:00",
    types,
    preferred_type: preferred,
    moves_state: [],
    ...more,
  } satisfies BoardTab;
}

const HELPDESK = tab("Demo Helpdesk", ["Sub-task", "Story", "Epic"], "Story");
const WEBSHOP = tab(
  "Demo Webshop · Webshop",
  ["Task", "User Story", "Feature", "Epic"],
  "User Story",
);
const PLATFORM = tab("Demo Webshop · Data Platform", ["Task", "Issue", "Epic"], "Issue");
const TABS = [HELPDESK, WEBSHOP, PLATFORM];
const LEVELS = ["Epics", "Features", "Working items", "Tasks"];

const FILTERS: BoardFilters = {
  tab: "Demo Helpdesk",
  type: "Story",
  combined: false,
  level: "Working items",
  q: "",
  done: false,
};

function wrap(ui: React.ReactNode) {
  return render(
    <FluentProvider theme={theme}>
      <MemoryRouter>{ui}</MemoryRouter>
    </FluentProvider>,
  );
}

function props(more: Partial<BoardToolbarProps> = {}): BoardToolbarProps {
  return {
    view: "board",
    tabs: TABS,
    levels: LEVELS,
    tab: HELPDESK,
    filters: FILTERS,
    search: "",
    inclDone: false,
    onTab: vi.fn(),
    onType: vi.fn(),
    onLevel: vi.fn(),
    onSearch: vi.fn(),
    onInclDone: vi.fn(),
    onCombined: vi.fn(),
    ...more,
  };
}

/**
 * The toolbar as the page holds it: the tab, type, level, search and the two
 * boxes in state, as useBoard keeps them (without its remembering).
 */
function Stateful({ view = "board", tabs = TABS }: { view?: BoardView; tabs?: BoardTab[] }) {
  const [shown, setShown] = useState(tabs[0]);
  const [type, setType] = useState(tabs[0].preferred_type);
  const [level, setLevel] = useState("Working items");
  const [search, setSearch] = useState("");
  const [inclDone, setInclDone] = useState(false);
  const [combined, setCombined] = useState(false);
  return (
    <BoardToolbar
      view={view}
      tabs={tabs}
      levels={LEVELS}
      tab={shown}
      filters={{
        tab: shown.key,
        type,
        combined: view === "board" && combined,
        level,
        q: search.trim(),
        done: inclDone,
      }}
      search={search}
      inclDone={inclDone}
      onTab={(key) => setShown(tabs.find((each) => each.key === key)!)}
      onType={setType}
      onLevel={setLevel}
      onSearch={setSearch}
      onInclDone={setInclDone}
      onCombined={setCombined}
    />
  );
}

/** A tab's label (Fluent draws it twice, the second copy hidden, to reserve its bold width). */
function label(element: HTMLElement): string | null | undefined {
  return element.querySelector(`.${tabClassNames.content}`)?.textContent;
}

function tabs(): HTMLElement[] {
  return within(screen.getByRole("tablist", { name: "Board" })).getAllByRole("tab");
}

/** A group's chips and whether each is pressed. */
function chips(name: string): [string, string | null][] {
  return within(screen.getByRole("group", { name }))
    .getAllByRole("button")
    .map((chip) => [chip.textContent ?? "", chip.getAttribute("aria-pressed")]);
}

function search() {
  return screen.getByRole("searchbox", { name: "Search the board" });
}

const BANNER =
  "Not connected to Demo board. These are the items from its last sync, 27 Nov 2026, 12:50. " +
  "Moves and saves are refused until it connects again: " +
  "check its token under Settings › Trackers.";

describe("the tabs", () => {
  it("are a tablist named Board, a tab per board with its customer's dot, the shown one selected", () => {
    wrap(<BoardToolbar {...props({ tab: WEBSHOP })} />);

    expect(tabs().map(label)).toEqual([
      "Demo Helpdesk",
      "Demo Webshop · Webshop",
      "Demo Webshop · Data Platform",
    ]);
    expect(tabs().map((each) => each.getAttribute("aria-selected"))).toEqual([
      "false",
      "true",
      "false",
    ]);
    const dots = tabs().map((each) => each.querySelector<HTMLElement>("[data-dot]"));
    expect(dots.map((dot) => dot?.style.backgroundColor)).toEqual([
      "rgb(167, 139, 250)",
      "rgb(163, 230, 53)",
      "rgb(163, 230, 53)",
    ]);
  });

  it("change the tab", async () => {
    const user = userEvent.setup();
    const given = props();
    wrap(<BoardToolbar {...given} />);

    await user.click(tabs()[2]);

    expect(given.onTab).toHaveBeenCalledWith("Demo Webshop · Data Platform");
  });

  it("leave out the dot of a customer without a colour", () => {
    wrap(<BoardToolbar {...props({ tabs: [{ ...HELPDESK, color: null }, WEBSHOP] })} />);

    expect(tabs()[0].querySelector("[data-dot]")).toBeNull();
    expect(tabs()[1].querySelector("[data-dot]")).not.toBeNull();
  });

  it("with one board only show its name instead", () => {
    wrap(<BoardToolbar {...props({ tabs: [HELPDESK] })} />);

    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
    expect(screen.getByText("Demo Helpdesk")).toBeInTheDocument();
  });
});

describe("a tab whose tracker is down", () => {
  const down = { ...HELPDESK, connected: false, last_sync: "2026-11-27T12:50:00+01:00" };

  it("says Not connected, with the banner and its last sync in the user's zone", () => {
    wrap(<BoardToolbar {...props({ tabs: [down, WEBSHOP], tab: down })} />);

    expect(tabs().map(label)).toEqual(["Demo Helpdesk Not connected", "Demo Webshop · Webshop"]);
    expect(screen.getByRole("tab", { name: "Demo Helpdesk Not connected" })).toBeInTheDocument();
    expect(screen.getByText(/^These are the items/).closest("[role=group]")).toHaveTextContent(
      BANNER,
    );
    expect(screen.getByRole("link", { name: "Settings › Trackers" })).toHaveAttribute(
      "href",
      "/settings/trackers",
    );
  });

  it("leaves out its last sync when it has none", () => {
    wrap(<BoardToolbar {...props({ tabs: [down, WEBSHOP], tab: { ...down, last_sync: null } })} />);

    expect(screen.getByText(/^These are the items/).closest("[role=group]")).toHaveTextContent(
      "Not connected to Demo board. These are the items. Moves and saves are refused until it " +
        "connects again: check its token under Settings › Trackers.",
    );
  });

  it("has no banner while another tab is shown", () => {
    wrap(<BoardToolbar {...props({ tabs: [down, WEBSHOP], tab: WEBSHOP })} />);

    expect(screen.getByRole("tab", { name: "Demo Helpdesk Not connected" })).toBeInTheDocument();
    expect(screen.queryByText(/^These are the items/)).not.toBeInTheDocument();
  });

  it("names its tracker as the tab has it, or its tracker when it has none any more", () => {
    wrap(<BoardToolbar {...props({ tabs: [HELPDESK], tab: { ...down, tracker: null } })} />);

    expect(screen.getByText("Not connected to its tracker.")).toBeInTheDocument();
  });
});

describe("the filters", () => {
  it("are the tab's type chips, starting on the type given, then the search and Combined", () => {
    wrap(
      <BoardToolbar {...props({ tab: WEBSHOP, filters: { ...FILTERS, type: "User Story" } })} />,
    );

    expect(chips("Type")).toEqual([
      ["Task", "false"],
      ["User Story", "true"],
      ["Feature", "false"],
      ["Epic", "false"],
    ]);
    expect(search()).toHaveAttribute("placeholder", "Title, #id, assignee, parent…");
    expect(screen.getByRole("checkbox", { name: "Combined" })).not.toBeChecked();
    expect(screen.queryByRole("group", { name: "Level" })).not.toBeInTheDocument();
  });

  it("pick a type", async () => {
    const user = userEvent.setup();
    const given = props();
    wrap(<BoardToolbar {...given} />);

    await user.click(within(screen.getByRole("group", { name: "Type" })).getByText("Epic"));
    await user.click(within(screen.getByRole("group", { name: "Type" })).getByText("Story"));

    expect(given.onType).toHaveBeenCalledTimes(1); // the type shown is not picked again
    expect(given.onType).toHaveBeenCalledWith("Epic");
  });

  it("switch from type to level chips with Combined, which hides the tabs, and back", async () => {
    const user = userEvent.setup();
    wrap(<Stateful />);
    expect(chips("Type")).toEqual([
      ["Sub-task", "false"],
      ["Story", "true"],
      ["Epic", "false"],
    ]);

    await user.click(screen.getByRole("checkbox", { name: "Combined" }));

    expect(screen.getByRole("checkbox", { name: "Combined" })).toBeChecked();
    expect(chips("Level")).toEqual([
      ["Epics", "false"],
      ["Features", "false"],
      ["Working items", "true"],
      ["Tasks", "false"],
    ]);
    expect(screen.queryByRole("group", { name: "Type" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tablist")).not.toBeInTheDocument();

    await user.click(within(screen.getByRole("group", { name: "Level" })).getByText("Epics"));
    expect(chips("Level")[0]).toEqual(["Epics", "true"]);

    await user.click(screen.getByRole("checkbox", { name: "Combined" }));

    expect(chips("Type")[1]).toEqual(["Story", "true"]); // the tab's type as it was
    expect(screen.getByRole("tablist", { name: "Board" })).toBeInTheDocument();
  });

  it("show Incl. done only with a search", async () => {
    const user = userEvent.setup();
    wrap(<Stateful />);
    expect(screen.queryByRole("checkbox", { name: "Incl. done" })).not.toBeInTheDocument();

    await user.type(search(), "  ");
    expect(screen.queryByRole("checkbox", { name: "Incl. done" })).not.toBeInTheDocument();

    await user.type(search(), "#101");
    const done = screen.getByRole("checkbox", { name: "Incl. done" });
    expect(done).not.toBeChecked();
    await user.click(done);
    expect(done).toBeChecked();

    await user.clear(search());
    expect(screen.queryByRole("checkbox", { name: "Incl. done" })).not.toBeInTheDocument();
  });

  it("hand the search on as typed", async () => {
    const user = userEvent.setup();
    const given = props({ search: "#10" });
    wrap(<BoardToolbar {...given} />);
    expect(search()).toHaveValue("#10");

    await user.type(search(), " ");

    expect(given.onSearch).toHaveBeenLastCalledWith("#10 "); // trimmed by useBoard
  });

  it("are the Board view's: the Hierarchy shows the tabs and the tab, even when Combined", () => {
    wrap(
      <BoardToolbar
        {...props({ view: "hierarchy", tab: WEBSHOP, filters: { ...FILTERS, combined: false } })}
      />,
    );

    expect(tabs()[1]).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("group", { name: "Type" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Combined" })).not.toBeInTheDocument();
  });
});

describe("the sync line", () => {
  function line(more: Partial<SyncLineProps> = {}) {
    const given: SyncLineProps = {
      status: STATUS,
      sync: { busy: false, ready: true, start: vi.fn() },
      ...more,
    };
    wrap(<SyncLine {...given} />);
    return given;
  }

  const STATUS: SyncStatus = {
    state: "ready",
    running: false,
    last_sync: "2026-12-25T15:40:00+01:00",
    last_full_sync: "2026-12-25T03:10:00+01:00",
    last_result: null,
  };

  it("says when the last sync ended, in the user's zone, with Sync now", async () => {
    const user = userEvent.setup();
    const given = line();

    expect(screen.getByText("Synced at 15:40")).toHaveAttribute(
      "datetime",
      "2026-12-25T15:40:00+01:00",
    );
    const button = screen.getByRole("button", { name: "Sync now" });
    expect(button).toBeEnabled();

    await user.click(button);
    expect(given.sync.start).toHaveBeenCalledTimes(1);
  });

  it("takes the full sync's time when it ended last", () => {
    line({ status: { ...STATUS, last_sync: null, last_full_sync: "2026-12-25T09:05:00+01:00" } });

    expect(screen.getByText("Synced at 09:05")).toBeInTheDocument();
  });

  it("says nothing of a sync before one has ended", () => {
    line({ status: { ...STATUS, last_sync: null, last_full_sync: null } });

    expect(screen.queryByText(/^Synced at/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled();
  });

  it("reads Syncing… while a sync runs, the button disabled", () => {
    line({ sync: { busy: true, ready: false, start: vi.fn() } });

    expect(screen.queryByText(/^Synced at/)).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Syncing…" });
    expect(button).toBeDisabled();
    expect(screen.getAllByText("Syncing…")).toHaveLength(2); // the line and the button
  });

  it("disables Sync now until the trackers are ready", () => {
    line({ status: undefined, sync: { busy: false, ready: false, start: vi.fn() } });

    expect(screen.getByRole("button", { name: "Sync now" })).toBeDisabled();
  });
});

describe("Add work item", () => {
  function button(more: Partial<AddWorkItemButtonProps> = {}) {
    const given: AddWorkItemButtonProps = {
      view: "board",
      tabs: TABS,
      tab: WEBSHOP,
      filters: { ...FILTERS, tab: WEBSHOP.key, type: "User Story" },
      under: null,
      onAdd: vi.fn<(item: NewItem) => void>(),
      ...more,
    };
    wrap(<AddWorkItemButton {...given} />);
    return given;
  }

  /** Feature #102's add under it, as the Hierarchy tells it. */
  const UNDER: NewItem = { customerId: 6, project: "Webshop", type: "User Story", parent: 102 };

  it("presets the tab's customer, its tracker project and the type shown", async () => {
    const user = userEvent.setup();
    const given = button();

    const add = screen.getByRole("button", { name: ADD_WORK_ITEM });
    expect(add.querySelector("svg")).toHaveAttribute("data-icon", "plus");
    await user.click(add);

    expect(given.onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "User Story",
    });
  });

  it("presets no project for a customer with one (its tab is the customer)", async () => {
    const user = userEvent.setup();
    const given = button({ tab: HELPDESK, filters: FILTERS });

    await user.click(screen.getByRole("button", { name: ADD_WORK_ITEM }));

    expect(given.onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 7,
      project: undefined,
      type: "Story",
    });
  });

  it("on the combined board presets no customer, the user having several", async () => {
    const user = userEvent.setup();
    const given = button({ filters: { ...FILTERS, tab: WEBSHOP.key, combined: true } });

    await user.click(screen.getByRole("button", { name: ADD_WORK_ITEM }));

    expect(given.onAdd).toHaveBeenCalledExactlyOnceWith({});
  });

  it("on the combined board presets the user's one tracker customer, nothing more", async () => {
    const user = userEvent.setup();
    const given = button({
      tabs: [WEBSHOP, PLATFORM],
      tab: PLATFORM,
      filters: { ...FILTERS, tab: PLATFORM.key, type: "Issue", combined: true },
    });

    await user.click(screen.getByRole("button", { name: ADD_WORK_ITEM }));

    expect(given.onAdd).toHaveBeenCalledExactlyOnceWith({ customerId: 6 });
  });

  it("on a focused Hierarchy reads Add under #<id> and adds under it", async () => {
    const user = userEvent.setup();
    const given = button({ view: "hierarchy", under: UNDER });

    await user.click(screen.getByRole("button", { name: "Add under #102" }));

    expect(given.onAdd).toHaveBeenCalledExactlyOnceWith(UNDER);
  });

  it("on the Hierarchy without a focus adds as on the Board; the Board leaves the focus be", async () => {
    const user = userEvent.setup();
    const hierarchy = button({ view: "hierarchy" });
    await user.click(screen.getByRole("button", { name: ADD_WORK_ITEM }));
    expect(hierarchy.onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "User Story",
    });
    cleanup();

    const board = button({ under: UNDER });
    expect(screen.queryByRole("button", { name: /Add under/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: ADD_WORK_ITEM }));
    expect(board.onAdd).toHaveBeenCalledExactlyOnceWith({
      customerId: 6,
      project: "Webshop",
      type: "User Story",
    });
  });

  it("is not there while the tab's tracker is not connected, on either view", () => {
    const shown = { ...WEBSHOP, connected: false };
    button({ tab: shown, tabs: [HELPDESK, shown, PLATFORM] });
    expect(screen.queryByRole("button", { name: ADD_WORK_ITEM })).not.toBeInTheDocument();
    cleanup();

    button({ view: "hierarchy", tab: shown, under: UNDER });
    expect(screen.queryByRole("button", { name: /^Add/ })).not.toBeInTheDocument();
  });

  it("on the combined board, is there while any tracker is connected", () => {
    const combined = { ...FILTERS, tab: WEBSHOP.key, combined: true };
    const helpdeskDown = { ...HELPDESK, connected: false };
    button({ filters: combined, tabs: [helpdeskDown, WEBSHOP, PLATFORM] });
    expect(screen.getByRole("button", { name: ADD_WORK_ITEM })).toBeInTheDocument();
    cleanup();

    const offline = TABS.map((each) => ({ ...each, connected: false }));
    button({ filters: combined, tabs: offline, tab: offline[1] });
    expect(screen.queryByRole("button", { name: ADD_WORK_ITEM })).not.toBeInTheDocument();
  });
});

describe("the states", () => {
  it("connecting: Connecting to your trackers…", () => {
    wrap(<BoardNotice kind="connecting" />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Connecting to your trackers…" +
        "Your work items show here once WorkTimer has connected and the first sync is done.",
    );
  });

  it("the first sync with nothing cached: Syncing…", () => {
    wrap(<BoardNotice kind="syncing" />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Syncing…Your work items show here once the first sync with your tracker is done.",
    );
  });

  it("no board: NiceGUI's text, with a link to Settings › Trackers", () => {
    wrap(<BoardNotice kind="none" />);

    expect(screen.getByText("No customers with tracker data available.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Settings › Trackers" })).toHaveAttribute(
      "href",
      "/settings/trackers",
    );
  });
});
