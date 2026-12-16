/**
 * The sign-in session as this tab sees it (spec next-ui-build-1, decision 15).
 *
 * On the server, Cloudflare Access signs people in. Once its session expires,
 * an API request no longer reaches WorkTimer: Access answers it with a
 * redirect to its login page on another origin (fetch with `redirect:
 * "manual"` gives an opaque redirect, which hides where to) or with a login
 * page in HTML. WorkTimer itself answers 401 without a valid sign-in. The API
 * never redirects and always answers JSON, so any of these means the session
 * is gone: the tab is signed out until it reloads. The app then shows one
 * "Signed out — reload" banner, client.ts sends no more requests and polling
 * stops (`pollWhileSignedIn`, and the query client's focus refetch).
 */
import { useSyncExternalStore } from "react";

export const SIGNED_OUT_TEXT = "Signed out — reload";

/** A request that found, or was refused because of, an ended session. */
export class SignedOutError extends Error {
  constructor() {
    super(SIGNED_OUT_TEXT);
    this.name = "SignedOutError";
  }
}

/** What the detection reads of a response. */
export type ResponseHead = Pick<Response, "type" | "status" | "headers">;

/**
 * Whether an API answer means the session has ended: a redirect (opaque, as
 * browsers give it with `redirect: "manual"`, or a visible 3xx), a 401, or an
 * HTML page where JSON was expected. An HTML 5xx page is Cloudflare's own
 * when the app is down: an error, not a sign-out.
 */
export function endsSession(response: ResponseHead): boolean {
  if (response.type === "opaqueredirect") return true;
  if (response.status >= 300 && response.status < 400) return true;
  if (response.status === 401) return true;
  return isHtml(response) && response.status < 500;
}

function isHtml(response: ResponseHead): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
}

// ── The tab's state ─────────────────────────────────────────────────────────

let signedOut = false;
const listeners = new Set<() => void>();

export function isSignedOut(): boolean {
  return signedOut;
}

/** Mark the tab signed out (once: later calls change nothing). */
export function markSignedOut(): void {
  if (signedOut) return;
  signedOut = true;
  for (const listener of listeners) listener();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Whether the tab is signed out, re-rendering when it becomes so. */
export function useSignedOut(): boolean {
  return useSyncExternalStore(subscribeSession, isSignedOut, isSignedOut);
}

/**
 * A query's `refetchInterval` that polls every `ms` while signed in and stops
 * once signed out: `useQuery({ ..., refetchInterval: pollWhileSignedIn(60_000) })`.
 */
export function pollWhileSignedIn(ms: number): () => number | false {
  return () => (signedOut ? false : ms);
}

/** Signed in again: for tests only (a real tab reloads). */
export function resetSession(): void {
  signedOut = false;
}
