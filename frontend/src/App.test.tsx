import { FluentProvider } from "@fluentui/react-components";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import App, { SignedOutBanner } from "./App";
import { markSignedOut } from "./api/session";
import { theme } from "./theme";

function me(userKey: number) {
  return {
    user_key: userKey,
    is_owner: userKey === 1,
    timezone: "Europe/Stockholm",
    long_timer_hours: 9,
    version: "6.5.0",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** The app at `path`, with /api/me answering `answer`. */
function renderAt(path: string, answer: Response) {
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(answer);
  vi.stubGlobal("fetch", fetchMock);
  window.history.pushState({}, "", path);
  render(<App />);
  return fetchMock;
}

describe("the placeholder home", () => {
  it.each([
    ["/next/", 1, "the owner"],
    ["/next", 1, "the owner"],
    ["/next/time", 3, "another user"],
  ])("at %s greets user %i (%s) from /api/me", async (path, userKey) => {
    const fetchMock = renderAt(path, json(me(userKey)));

    expect(
      await screen.findByRole("heading", { name: `Hello, user ${userKey}` }),
    ).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith("/api/me", expect.anything());
  });

  it("shows the API's error", async () => {
    renderAt("/next/time", json({ detail: "Not found" }, 404));

    expect(await screen.findByText("Not found")).toBeInTheDocument();
  });

  it("says when a page does not exist", () => {
    renderAt("/next/nowhere", json(me(1)));

    expect(screen.getByText("This page does not exist.")).toBeInTheDocument();
  });
});

describe("an ended session", () => {
  it.each([
    ["a 401", () => json({ detail: "Not signed in" }, 401)],
    [
      "Access's login page",
      () => new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } }),
    ],
  ])("after %s shows one banner with Reload, no greeting", async (_, answer) => {
    renderAt("/next/time", answer());

    expect(await screen.findByText("Signed out — reload")).toBeInTheDocument();
    expect(screen.getAllByText("Signed out — reload")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(screen.queryByRole("heading")).not.toBeInTheDocument();
  });

  it("reloads the page from the banner", async () => {
    const reload = vi.fn();
    markSignedOut();
    render(
      <FluentProvider theme={theme}>
        <SignedOutBanner onReload={reload} />
      </FluentProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Reload" }));

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("shows no banner while signed in", () => {
    render(
      <FluentProvider theme={theme}>
        <SignedOutBanner />
      </FluentProvider>,
    );

    expect(screen.queryByText("Signed out — reload")).not.toBeInTheDocument();
  });
});
