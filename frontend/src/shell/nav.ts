/**
 * The shell's navigation (spec next-ui-build-1, decisions 7 and 21; decision
 * 44 of build 3; decisions 53 and 56): its entries and where each goes, and
 * the two layout states the shell keeps (the rail collapsed, the phone
 * layout).
 *
 * The entries are config/config_ui.yml's `navigation` without Data Input, Log
 * and Documentation: its keys, labels and order (tests/test_api_shell.py reads
 * this file and compares). Those three stay in NiceGUI's own nav only: the new
 * app covers Data Input on the Time Tracker, and Log and Documentation inside
 * Settings (spec next-ui-build-5 D10). The Time Tracker, the Board, Reports
 * and Settings have moved to the new front end: their entries are client-side
 * routes to /next/time, /next/board (spec next-ui-build-7 D9), /next/reports
 * (spec next-ui-build-4 D10) and /next/settings. Every other entry is today's
 * NiceGUI page, reached with a full page load.
 */
import { useCallback, useState, useSyncExternalStore } from "react";
import type { IconName } from "./icons";

/** Where an entry goes. */
export type NavTarget =
  /** A page of the new front end: a client-side route under /next. */
  | { kind: "route"; to: string }
  /** A NiceGUI page: a full page load. */
  | { kind: "page"; href: string };

export interface NavItem {
  /** config_ui.yml's navigation key. */
  key: string;
  label: string;
  icon: IconName;
  target: NavTarget;
}

function route(to: string): NavTarget {
  return { kind: "route", to };
}

function page(href: string): NavTarget {
  return { kind: "page", href };
}

export const NAV: readonly NavItem[] = [
  { key: "home", label: "Time Tracker", icon: "clock", target: route("/time") },
  { key: "board", label: "Board", icon: "board", target: route("/board") },
  { key: "reports", label: "Reports", icon: "reports", target: route("/reports") },
  { key: "query_editor", label: "Query Editor", icon: "code", target: page("/query_editor") },
  { key: "notepad", label: "Notepad", icon: "note", target: page("/notepad") },
  { key: "settings", label: "Settings", icon: "tune", target: route("/settings") },
];

/**
 * What an address under /next that leads nowhere shows: App.tsx's catch-all
 * route, and Settings for a section it does not have.
 */
export const NOT_FOUND_TEXT = "This page does not exist.";

// ── The rail collapsed, remembered per browser ──────────────────────────────

export const RAIL_COLLAPSED_KEY = "worktimer.rail.collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(RAIL_COLLAPSED_KEY) === "1";
  } catch {
    return false; // storage blocked: open, and not remembered
  }
}

/** Whether the rail is collapsed, and a setter that remembers it (localStorage). */
export function useRailCollapsed(): [boolean, (collapsed: boolean) => void] {
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const remember = useCallback((value: boolean) => {
    setCollapsed(value);
    try {
      window.localStorage.setItem(RAIL_COLLAPSED_KEY, value ? "1" : "0");
    } catch {
      // storage blocked: this page keeps it
    }
  }, []);
  return [collapsed, remember];
}

// ── The phone layout ────────────────────────────────────────────────────────

/** Below 700 px wide: a top bar, the rail as a drawer, the content full width. */
export const PHONE_QUERY = "(max-width: 699.98px)";

function phoneQuery(): MediaQueryList | null {
  return typeof window.matchMedia === "function" ? window.matchMedia(PHONE_QUERY) : null;
}

function subscribePhone(onChange: () => void): () => void {
  const query = phoneQuery();
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
}

function isPhone(): boolean {
  return phoneQuery()?.matches ?? false;
}

/** Whether the window is phone-wide, following resizes. */
export function usePhoneLayout(): boolean {
  return useSyncExternalStore(subscribePhone, isPhone, () => false);
}
