import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { theme } from "../theme";
import {
  ADD_A_TRACKER,
  MANAGE_TRACKERS,
  NO_TRACKERS,
  PROJECT_HINT,
  TrackerFields,
  type TrackerFieldsProps,
  type TrackerValue,
} from "./TrackerFields";

type Tracker = components["schemas"]["Tracker"];

/** What GET /api/trackers says beside the name and type, which is all the section reads. */
const DETAILS = {
  address: null,
  has_token: true,
  token_expires: null,
  customers: [],
  disabled_customers: [],
  email: null,
};

const TRACKERS: Tracker[] = [
  { ...DETAILS, name: "Board", type: "devops" },
  { ...DETAILS, name: "Demo board", type: "demo" },
  { ...DETAILS, name: "Jira", type: "jira" },
];

/** GET /api/trackers/{name}/projects, by tracker: what a connection or the customers list. */
const PROJECTS: Record<string, { projects: string[]; live: boolean }> = {
  Board: { projects: ["Web", "Shared", "Infra"], live: true },
  "Demo board": { projects: ["Webshop", "Data Platform"], live: false },
  Jira: { projects: ["GLX"], live: false },
};

const NONE: TrackerValue = { tracker: null, project: "", extras: [] };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The paths the section asked. */
let asked: string[] = [];

function mockApi() {
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), "http://localhost");
      asked.push(url.pathname);
      const found = url.pathname.match(/^\/api\/trackers\/(.+)\/projects$/);
      const projects = found && PROJECTS[decodeURIComponent(found[1])];
      return projects ? json(projects) : json({ detail: "No such tracker" }, 404);
    }),
  );
}

/** What a test gives the section besides its value: its trackers and the ways to the drawer. */
type Extra = Partial<
  Pick<TrackerFieldsProps, "trackers" | "defaultOpen" | "onManage" | "onAddTracker">
>;

type HarnessProps = { start: TrackerValue; seen: TrackerValue[]; extra: Extra };

/** The section in a form of its own that keeps what it is told. */
function Harness({ start, seen, extra }: HarnessProps) {
  const [value, setValue] = useState(start);
  return (
    <TrackerFields
      value={value}
      trackers={TRACKERS}
      {...extra}
      onChange={(next) => {
        seen.push(next);
        setValue(next);
      }}
    />
  );
}

function renderSection(start: TrackerValue = NONE, extra: Extra = {}) {
  mockApi();
  const seen: TrackerValue[] = [];
  render(
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>
        <Harness start={start} seen={seen} extra={extra} />
      </QueryClientProvider>
    </FluentProvider>,
  );
  return {
    /** The latest value the section gave the form. */
    last: () => seen[seen.length - 1],
    toggle: () => screen.getByRole("button", { name: /^Tracker/ }),
    tracker: () => screen.getByRole("combobox", { name: "Tracker" }) as HTMLSelectElement,
    project: () => screen.getByRole("combobox", { name: "Tracker project" }) as HTMLInputElement,
    adding: () => screen.getByRole("combobox", { name: "Add a tracker project" }),
    more: () => screen.queryByRole("group", { name: "More tracker projects" }),
  };
}

/** The open list's options, by their text, once the projects are in. */
async function options(): Promise<string[]> {
  const listbox = await screen.findByRole("listbox");
  await waitFor(() => expect(within(listbox).queryAllByRole("option").length).toBeGreaterThan(0));
  return within(listbox)
    .getAllByRole("option")
    .map((option) => option.textContent ?? "");
}

describe("the TRACKER section", () => {
  it("is folded away without a tracker and says None", async () => {
    const user = userEvent.setup();
    const section = renderSection();

    expect(section.toggle()).toHaveAttribute("aria-expanded", "false");
    expect(section.toggle()).toHaveTextContent("TrackerNone");
    expect(screen.queryByRole("combobox", { name: "Tracker" })).toBeNull();

    await user.click(section.toggle());

    expect(section.toggle()).toHaveAttribute("aria-expanded", "true");
    const choices = [...section.tracker().options].map((option) => option.textContent);
    expect(choices).toEqual(["None", "DevOps · Board", "Demo · Demo board", "Jira · Jira"]);
    expect(section.tracker().value).toBe("");
    expect(screen.queryByRole("combobox", { name: "Tracker project" })).toBeNull();
    expect(asked).toEqual([]); // no tracker: no projects asked
  });

  it("starts open with a tracker, its summary the tracker, its project and how many more", () => {
    const section = renderSection({ tracker: "Board", project: "Web", extras: ["Shared", "Infra"] });

    expect(section.toggle()).toHaveAttribute("aria-expanded", "true");
    expect(section.toggle()).toHaveTextContent("DevOps · Board · Web · +2");
    expect(section.tracker().value).toBe("Board");
    expect(section.project().value).toBe("Web");
  });

  it("offers the tracker's projects for Tracker project, with the hint", async () => {
    const user = userEvent.setup();
    const section = renderSection();
    await user.click(section.toggle());

    await user.selectOptions(section.tracker(), "Board");

    expect(section.last()).toEqual({ tracker: "Board", project: "", extras: [] });
    expect(screen.getByText(PROJECT_HINT)).toBeInTheDocument();
    await waitFor(() => expect(asked).toContain("/api/trackers/Board/projects"));
    await user.click(section.project());
    expect(await options()).toEqual(["Web", "Shared", "Infra"]);
    await user.click(screen.getByRole("option", { name: "Shared" }));

    expect(section.last()).toEqual({ tracker: "Board", project: "Shared", extras: [] });
    expect(section.toggle()).toHaveTextContent("DevOps · Board · Shared");
  });

  it("takes a typed tracker project the list does not have", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Jira", project: "", extras: [] });

    await user.type(section.project(), "NEWPROJ");

    expect(section.last()).toEqual({ tracker: "Jira", project: "NEWPROJ", extras: [] });
    expect(section.project().value).toBe("NEWPROJ");
  });

  it("asks a tracker's projects by its name, spaces and all", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Demo board", project: "", extras: [] });

    await user.click(section.project());

    expect(await options()).toEqual(["Webshop", "Data Platform"]);
    expect(asked).toEqual(["/api/trackers/Demo%20board/projects"]);
  });

  it("starts another tracker's project and more projects afresh", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Board", project: "Web", extras: ["Shared"] });

    await user.selectOptions(section.tracker(), "Demo board");
    expect(section.last()).toEqual({ tracker: "Demo board", project: "", extras: [] });

    await user.selectOptions(section.tracker(), "None");
    expect(section.last()).toEqual({ tracker: null, project: "", extras: [] });
    expect(screen.queryByRole("combobox", { name: "Tracker project" })).toBeNull();
  });

  it("has More tracker projects for Azure DevOps and the Demo tracker, not for Jira", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Board", project: "Web", extras: [] });
    expect(section.more()).not.toBeNull();

    await user.selectOptions(section.tracker(), "Demo board");
    expect(section.more()).not.toBeNull();

    await user.selectOptions(section.tracker(), "Jira");
    expect(section.more()).toBeNull();
  });
});

describe("More tracker projects", () => {
  it("shows each as a chip, the main one left out", () => {
    const section = renderSection({ tracker: "Board", project: "Web", extras: ["Shared", "Web"] });

    const chips = within(section.more()!).getAllByRole("listitem");
    expect(chips.map((chip) => chip.textContent)).toEqual(["Shared"]);
    expect(section.toggle()).toHaveTextContent("DevOps · Board · Web · +1");
  });

  it("adds one with Add and one with Enter, each once and never the main one", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Board", project: "Web", extras: [] });
    const add = within(section.more()!).getByRole("button", { name: "Add" });
    expect(add).toBeDisabled();

    await user.type(section.adding(), " Shared ");
    await user.click(add);
    expect(section.last().extras).toEqual(["Shared"]);
    expect(section.adding()).toHaveValue("");

    await user.type(section.adding(), "Infra{Enter}");
    expect(section.last().extras).toEqual(["Shared", "Infra"]);

    for (const again of ["Shared", "Web"]) {
      await user.type(section.adding(), `${again}{Enter}`);
      expect(section.last().extras).toEqual(["Shared", "Infra"]);
      expect(section.adding()).toHaveValue("");
    }
    const chips = within(section.more()!).getAllByRole("listitem");
    expect(chips.map((chip) => chip.textContent)).toEqual(["Shared", "Infra"]);
  });

  it("suggests the tracker's projects not chosen yet", async () => {
    const section = renderSection({ tracker: "Board", project: "Web", extras: ["Shared"] });

    const list = document.getElementById(section.adding().getAttribute("list") ?? "");
    await waitFor(() =>
      expect([...list!.querySelectorAll("option")].map((o) => o.value)).toEqual(["Infra"]),
    );
  });

  it("removes a chip with its ✕", async () => {
    const user = userEvent.setup();
    const section = renderSection({ tracker: "Board", project: "Web", extras: ["Shared", "Infra"] });

    await user.click(screen.getByRole("button", { name: "Remove Shared" }));

    expect(section.last().extras).toEqual(["Infra"]);
    expect(screen.queryByRole("button", { name: "Remove Shared" })).toBeNull();
  });
});

describe("the way to the Trackers drawer", () => {
  it("has Manage trackers under the tracker choice", async () => {
    const user = userEvent.setup();
    const onManage = vi.fn();
    const onAddTracker = vi.fn();
    const section = renderSection(NONE, { onManage, onAddTracker });
    await user.click(section.toggle());

    expect(section.tracker()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ADD_A_TRACKER })).toBeNull();
    await user.click(screen.getByRole("button", { name: MANAGE_TRACKERS }));

    expect(onManage).toHaveBeenCalledOnce();
    expect(onAddTracker).not.toHaveBeenCalled();
  });

  it("draws Manage trackers after the mockup's link icon, with no chevron", async () => {
    const user = userEvent.setup();
    const section = renderSection(NONE, { onManage: vi.fn() });
    await user.click(section.toggle());

    const manage = screen.getByRole("button", { name: MANAGE_TRACKERS });
    const icons = manage.querySelectorAll("svg");
    expect([...icons].map((icon) => icon.getAttribute("data-icon"))).toEqual(["link"]);
    // Leading: the icon comes before the text.
    expect(manage.firstChild).toContainElement(icons[0]);
    expect(icons[0]).toHaveAttribute("aria-hidden", "true");
  });

  it("with no trackers says so and offers Add a tracker in the choice's place", async () => {
    const user = userEvent.setup();
    const onManage = vi.fn();
    const onAddTracker = vi.fn();
    const section = renderSection(NONE, { trackers: [], onManage, onAddTracker });
    await user.click(section.toggle());

    expect(screen.getByText(NO_TRACKERS)).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Tracker" })).toBeNull();
    expect(screen.queryByRole("button", { name: MANAGE_TRACKERS })).toBeNull();
    await user.click(screen.getByRole("button", { name: ADD_A_TRACKER }));

    expect(onAddTracker).toHaveBeenCalledOnce();
  });

  it("offers neither without the drawer", async () => {
    const user = userEvent.setup();
    const section = renderSection(NONE, { trackers: [] });
    await user.click(section.toggle());

    expect(section.tracker()).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: MANAGE_TRACKERS })).toBeNull();
    expect(screen.queryByRole("button", { name: ADD_A_TRACKER })).toBeNull();
  });

  it("starts open when told, without a tracker too", () => {
    const section = renderSection(NONE, { defaultOpen: true, onManage: vi.fn() });

    expect(section.toggle()).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("button", { name: MANAGE_TRACKERS })).toBeInTheDocument();
  });
});
