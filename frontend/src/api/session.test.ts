import { focusManager, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, createQueryClient } from "./client";
import {
  endsSession,
  isSignedOut,
  markSignedOut,
  pollWhileSignedIn,
  SignedOutError,
  subscribeSession,
} from "./session";

const ME = { user_key: 3, is_owner: false, timezone: "Europe/Stockholm", long_timer_hours: 9, version: "6.5.0" };
const LOGIN_PAGE = "<!DOCTYPE html><html><body>Sign in with Cloudflare Access</body></html>";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function html(body: string, status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}

/** What a browser gives for `redirect: "manual"` when Access redirects to its login page. */
function opaqueRedirect(): Response {
  return {
    type: "opaqueredirect",
    status: 0,
    ok: false,
    redirected: false,
    url: "",
    headers: new Headers(),
    json: () => Promise.reject(new TypeError("opaque")),
  } as unknown as Response;
}

function stubFetch(...answers: Response[]) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const answer of answers) fetchMock.mockResolvedValueOnce(answer);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("endsSession", () => {
  it.each([
    ["an opaque redirect (Access's login page)", opaqueRedirect()],
    [
      "a visible redirect to another origin",
      new Response(null, {
        status: 302,
        headers: { location: "https://team.cloudflareaccess.com/cdn-cgi/access/login" },
      }),
    ],
    ["an HTML page where JSON was expected", html(LOGIN_PAGE)],
    ["an HTML refusal", html(LOGIN_PAGE, 403)],
    ["a 401", json({ detail: "Not signed in" }, 401)],
  ])("is true for %s", (_, response) => {
    expect(endsSession(response)).toBe(true);
  });

  it.each([
    ["a good JSON answer", json(ME)],
    ["a JSON error", json({ detail: "Not found" }, 404)],
    ["Cloudflare's HTML page when the app is down", html("<html>Bad gateway</html>", 502)],
  ])("is false for %s", (_, response) => {
    expect(endsSession(response)).toBe(false);
  });
});

describe("the client finds an ended session", () => {
  it.each([
    ["an opaque redirect", opaqueRedirect],
    ["an HTML page", () => html(LOGIN_PAGE)],
    ["a 401", () => json({ detail: "Not signed in" }, 401)],
  ])("%s marks the tab signed out", async (_, answer) => {
    stubFetch(answer());

    await expect(api.get("/api/me")).rejects.toBeInstanceOf(SignedOutError);
    expect(isSignedOut()).toBe(true);
  });

  it("a good JSON answer is the data, and the tab stays signed in", async () => {
    stubFetch(json(ME));

    await expect(api.get("/api/me")).resolves.toEqual(ME);
    expect(isSignedOut()).toBe(false);
  });

  it("asks without following redirects, with the same-origin cookies", async () => {
    const fetchMock = stubFetch(json(ME));

    await api.get("/api/me");

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/me");
    expect(init).toMatchObject({ redirect: "manual", credentials: "same-origin" });
  });

  it("sends nothing once signed out", async () => {
    const fetchMock = stubFetch(json({ detail: "Not signed in" }, 401), json(ME));

    await expect(api.get("/api/me")).rejects.toBeInstanceOf(SignedOutError);
    await expect(api.get("/api/me")).rejects.toBeInstanceOf(SignedOutError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("the signed-out state", () => {
  it("tells its listeners once", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSession(listener);

    markSignedOut();
    markSignedOut();
    unsubscribe();

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stops a poll", () => {
    const interval = pollWhileSignedIn(60_000);
    expect(interval()).toBe(60_000);

    markSignedOut();

    expect(interval()).toBe(false);
  });
});

describe("polling", () => {
  afterEach(() => {
    focusManager.setFocused(undefined);
    vi.useRealTimers();
  });

  it("stops when an answer ends the session, and focus no longer refetches", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
    const fetchMock = stubFetch(json(ME), opaqueRedirect(), json(ME), json(ME));
    const queryClient = createQueryClient();
    const observer = new QueryObserver(queryClient, {
      queryKey: ["me"],
      queryFn: () => api.get("/api/me"),
      refetchInterval: pollWhileSignedIn(1_000),
    });
    const unsubscribe = observer.subscribe(() => {});

    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(isSignedOut()).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().error).toBeInstanceOf(SignedOutError);
    unsubscribe();
    queryClient.clear();
  });
});
