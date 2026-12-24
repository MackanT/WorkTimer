import { FluentProvider } from "@fluentui/react-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import { theme } from "../theme";
import { DataSection } from "./DataSection";
import { BACKUPS_KEY, DATA_KEY, EARLIER_IMPORTS_KEY } from "./dataKeys";

/** The cards, in the mockup's order: each a region its title names. */
const CARDS = ["Backups", "Import an account", "Import time from Excel"] as const;

/**
 * The section. Every API path answers 404 here: this is the layout's test,
 * and each card's own test has its states.
 */
function renderData() {
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ detail: "Not found" }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    ),
  );
  render(
    <QueryClientProvider client={createQueryClient()}>
      <FluentProvider theme={theme}>
        <DataSection />
      </FluentProvider>
    </QueryClientProvider>,
  );
}

describe("Settings › Data", () => {
  it("lays out the three cards in the mockup's order, each named by its title", () => {
    renderData();

    const cards = CARDS.map((name) => screen.getByRole("region", { name }));
    for (const [i, card] of cards.entries()) {
      expect(within(card).getByRole("heading", { level: 3, name: CARDS[i] })).toBeInTheDocument();
      if (i > 0) {
        // Each after the one before it, not inside it.
        expect(cards[i - 1].compareDocumentPosition(card)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      }
    }
  });

  it("leaves the title and description to the page", () => {
    renderData();

    // SettingsPage.tsx shows "Data" and "Backups and imports" above it.
    expect(screen.queryByRole("heading", { level: 2 })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Data" })).toBeNull();
    expect(screen.queryByText("Backups and imports")).toBeNull();
  });

  it("no longer links to the old Settings", () => {
    renderData();

    expect(screen.queryByRole("link", { name: "Open the old Settings" })).toBeNull();
  });
});

describe("the lists' query keys", () => {
  /** Whether `key`'s query is marked to load again. */
  function stale(client: QueryClient, key: readonly unknown[]): boolean | undefined {
    return client.getQueryState(key)?.isInvalidated;
  }

  function withBothLists(): QueryClient {
    const client = new QueryClient();
    client.setQueryData(BACKUPS_KEY, []);
    client.setQueryData(EARLIER_IMPORTS_KEY, []);
    return client;
  }

  it("refresh one card's list from another without touching the rest", async () => {
    const client = withBothLists();

    await client.invalidateQueries({ queryKey: BACKUPS_KEY });

    expect(stale(client, BACKUPS_KEY)).toBe(true);
    expect(stale(client, EARLIER_IMPORTS_KEY)).toBe(false);
  });

  it("refresh both lists together under the data key", async () => {
    const client = withBothLists();

    await client.invalidateQueries({ queryKey: DATA_KEY });

    expect(stale(client, BACKUPS_KEY)).toBe(true);
    expect(stale(client, EARLIER_IMPORTS_KEY)).toBe(true);
  });
});
