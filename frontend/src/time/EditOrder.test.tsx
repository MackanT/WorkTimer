import { FluentProvider } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { setNotifier, type Notification } from "../shell/notify";
import { theme } from "../theme";
import { CustomerCard, type TimeCustomer } from "./CustomerCard";
import {
  CardMoves,
  ProjectMoves,
  SORT_BY_USE,
  SortByUse,
  SORTED_TEXT,
  type CardEdit,
  type Step,
} from "./EditOrder";

const ACME: TimeCustomer = {
  id: 1,
  name: "Acme",
  currency: "SEK",
  projects: [
    { id: 11, name: "Build", hours: 2.5, bonus: 1000, running: false },
    { id: 12, name: "Support", hours: 1.25, bonus: 250, running: true },
  ],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let notifications: Notification[] = [];
let stopNotifying: () => void = () => {};

beforeEach(() => {
  notifications = [];
  stopNotifying = setNotifier((notification) => notifications.push(notification));
});

afterEach(() => {
  stopNotifying();
});

/** The API: /api/timers has none running, the usage answers `usage` (or `status`). */
function mockApi(usage: unknown = { customer_id: 1, projects: [] }, status = 200) {
  const fetchMock = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/timers") return json({ timers: [] });
    if (url.pathname === "/api/customers/1/usage") return json(usage, status);
    return json({ detail: "Not found" }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function withProviders(children: ReactNode) {
  return (
    <FluentProvider theme={theme}>
      <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>
    </FluentProvider>
  );
}

/** Three items in a row with their arrows, moved by them: what a page does with the moves. */
function Row({ kind }: { kind: "card" | "project" }) {
  const [items, setItems] = useState(["Acme", "Globex", "Initech"]);
  const move = (index: number, step: Step) => {
    const next = [...items];
    [next[index], next[index + step]] = [next[index + step], next[index]];
    setItems(next);
  };
  const Moves = kind === "card" ? CardMoves : ProjectMoves;
  return (
    <ul>
      {items.map((name, index) => (
        <li key={name}>
          {name}
          <Moves
            name={name}
            first={index === 0}
            last={index === items.length - 1}
            onMove={(step) => move(index, step)}
          />
        </li>
      ))}
    </ul>
  );
}

function order(): string[] {
  return screen.getAllByRole("listitem").map((item) => item.textContent?.replace(/\W/g, "") ?? "");
}

describe("the arrows", () => {
  it("move a card left and right, each disabled at its end", async () => {
    const onMove = vi.fn();
    render(withProviders(<CardMoves name="Acme" first last={false} onMove={onMove} />));

    expect(screen.getByRole("button", { name: "Move Acme left" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Move Acme right" }));

    expect(onMove).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("move a project up and down, each disabled at its end", async () => {
    const onMove = vi.fn();
    render(withProviders(<ProjectMoves name="Build" first={false} last onMove={onMove} />));

    expect(screen.getByRole("button", { name: "Move Build down" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Move Build up" }));

    expect(onMove).toHaveBeenCalledExactlyOnceWith(-1);
  });

  it("are all disabled while the order is being saved", () => {
    render(
      withProviders(<CardMoves name="Acme" first={false} last={false} disabled onMove={vi.fn()} />),
    );

    expect(screen.getByRole("button", { name: "Move Acme left" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Move Acme right" })).toBeDisabled();
  });

  it("keep the focus with the keyboard, on the other arrow at an end", async () => {
    const user = userEvent.setup();
    render(withProviders(<Row kind="card" />));

    screen.getByRole("button", { name: "Move Acme right" }).focus();
    await user.keyboard("{Enter}");
    expect(order()).toEqual(["Globex", "Acme", "Initech"]);
    expect(screen.getByRole("button", { name: "Move Acme right" })).toHaveFocus();

    await user.keyboard("{Enter}");
    expect(order()).toEqual(["Globex", "Initech", "Acme"]);
    // Acme is last now: its → is disabled, so its ← has the focus.
    expect(screen.getByRole("button", { name: "Move Acme left" })).toHaveFocus();
  });

  it("move projects up and down with the keyboard", async () => {
    const user = userEvent.setup();
    render(withProviders(<Row kind="project" />));

    screen.getByRole("button", { name: "Move Initech up" }).focus();
    await user.keyboard("{Enter}");
    await user.keyboard("{Enter}");

    expect(order()).toEqual(["Initech", "Acme", "Globex"]);
    expect(screen.getByRole("button", { name: "Move Initech down" })).toHaveFocus();
  });
});

describe("Sort by use", () => {
  it("hands the page the hours of the last 60 days and says Save order keeps it", async () => {
    const usage = [{ project_id: 12, hours: 3.5 }];
    const fetchMock = mockApi({ customer_id: 1, projects: usage });
    const onSort = vi.fn();
    render(withProviders(<SortByUse customer={ACME} onSort={onSort} />));

    await userEvent.click(screen.getByRole("button", { name: SORT_BY_USE }));

    await waitFor(() => expect(onSort).toHaveBeenCalledExactlyOnceWith(usage));
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual(["/api/customers/1/usage"]);
    expect(notifications).toEqual([{ text: SORTED_TEXT, intent: "info", sticky: false }]);
  });

  it("sorts nothing and says why when the hours do not load", async () => {
    mockApi({ detail: "No such customer" }, 404);
    const onSort = vi.fn();
    render(withProviders(<SortByUse customer={ACME} onSort={onSort} />));

    await userEvent.click(screen.getByRole("button", { name: SORT_BY_USE }));

    await waitFor(() =>
      expect(notifications).toEqual([{ text: "No such customer", intent: "error", sticky: false }]),
    );
    expect(onSort).not.toHaveBeenCalled();
  });

  it("is disabled with fewer than two projects, and while the order is being saved", () => {
    const { rerender } = render(
      withProviders(<SortByUse customer={{ ...ACME, projects: [] }} onSort={vi.fn()} />),
    );
    expect(screen.getByRole("button", { name: SORT_BY_USE })).toBeDisabled();

    rerender(withProviders(<SortByUse customer={ACME} disabled onSort={vi.fn()} />));
    expect(screen.getByRole("button", { name: SORT_BY_USE })).toBeDisabled();
  });
});

describe("a card in Edit order", () => {
  function edit(overrides: Partial<CardEdit> = {}): CardEdit {
    return {
      first: false,
      last: false,
      onMove: vi.fn(),
      onMoveProject: vi.fn(),
      onDropProject: vi.fn(),
      onSort: vi.fn(),
      drag: true,
      busy: false,
      ...overrides,
    };
  }

  function renderCard(customer: TimeCustomer, cardEdit: CardEdit) {
    render(
      withProviders(
        <CustomerCard customer={customer} showBonus={false} onOpenForm={vi.fn()} edit={cardEdit} />,
      ),
    );
    return screen.getByRole("region", { name: customer.name });
  }

  it("has ← / → before its name, ↑ / ↓ on each row and Sort by use beside Add project", async () => {
    mockApi();
    const cardEdit = edit({ first: true });
    const card = renderCard(ACME, cardEdit);

    expect(within(card).getByRole("button", { name: "Move Acme left" })).toBeDisabled();
    const heading = within(card).getByRole("heading", { level: 2 });
    expect(heading.previousElementSibling).toContainElement(
      within(card).getByRole("button", { name: "Move Acme right" }),
    );
    expect(within(card).getByRole("button", { name: "Move Build up" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Move Support down" })).toBeDisabled();
    expect(within(card).getByRole("button", { name: "Add project" }).nextElementSibling).toBe(
      within(card).getByRole("button", { name: SORT_BY_USE }),
    );

    await userEvent.click(within(card).getByRole("button", { name: "Move Acme right" }));
    await userEvent.click(within(card).getByRole("button", { name: "Move Build down" }));

    expect(cardEdit.onMove).toHaveBeenCalledExactlyOnceWith(1);
    expect(cardEdit.onMoveProject).toHaveBeenCalledExactlyOnceWith(0, 1);
  });

  it("starts no timer: the boxes are disabled, a running one stays ticked", async () => {
    const fetchMock = mockApi();
    const card = renderCard(ACME, edit());

    const [build, support] = within(card).getAllByRole("checkbox");
    expect(build).toBeDisabled();
    expect(support).toBeDisabled();
    expect(support).toBeChecked();
    await userEvent.click(build);

    expect(build).not.toBeChecked();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("gives each row a grip to drag it on desktop", () => {
    mockApi();
    const card = renderCard(ACME, edit({ drag: true }));

    const grips = within(card).getAllByRole("button", { name: /^Drag / });
    expect(grips.map((grip) => grip.getAttribute("aria-label"))).toEqual([
      "Drag Build",
      "Drag Support",
    ]);
    expect(grips[0].closest("li")).toHaveTextContent("Build");
  });

  it("has the arrows only at phone width", () => {
    mockApi();
    const card = renderCard(ACME, edit({ drag: false }));

    expect(within(card).queryByRole("button", { name: /^Drag / })).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Move Build down" })).toBeEnabled();
  });

  it("moves a customer without projects like the rest", () => {
    mockApi();
    const card = renderCard({ ...ACME, projects: [] }, edit({ last: true }));

    expect(within(card).getByRole("button", { name: "Move Acme left" })).toBeEnabled();
    expect(within(card).getByRole("button", { name: "Move Acme right" })).toBeDisabled();
    expect(within(card).getByText("No projects yet")).toBeInTheDocument();
  });
});
