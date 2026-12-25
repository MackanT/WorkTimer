import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  levelToShow,
  NO_PREFS,
  prefKey,
  readPrefs,
  rememberPref,
  tabToShow,
  WORKING_LEVEL,
} from "./prefs";

beforeEach(() => {
  window.localStorage.clear();
});

describe("the remembered choices", () => {
  it("are kept per user, one key per choice: worktimer.board.<name>.<user_key>", () => {
    rememberPref(3, "tab", "Demo Webshop · Webshop");
    rememberPref(3, "combined", true);
    rememberPref(3, "level", "Epics");
    rememberPref(3, "done", true);
    rememberPref(3, "view", "hierarchy");

    expect(prefKey("tab", 3)).toBe("worktimer.board.tab.3");
    expect(window.localStorage.getItem("worktimer.board.tab.3")).toBe(
      '"Demo Webshop · Webshop"',
    );
    expect(window.localStorage.getItem("worktimer.board.combined.3")).toBe("true");
    expect(readPrefs(3)).toEqual({
      tab: "Demo Webshop · Webshop",
      combined: true,
      level: "Epics",
      done: true,
      view: "hierarchy",
    });
    // Another user on the same browser has their own.
    expect(readPrefs(4)).toEqual(NO_PREFS);
    rememberPref(4, "tab", "Demo Helpdesk");
    expect(readPrefs(4).tab).toBe("Demo Helpdesk");
    expect(readPrefs(3).tab).toBe("Demo Webshop · Webshop");
  });

  it("read as nothing remembered: the first tab, not Combined, the Board view", () => {
    expect(readPrefs(1)).toEqual({
      tab: null,
      combined: false,
      level: null,
      done: false,
      view: "board",
    });
  });

  it("drop what is not of its kind, never failing", () => {
    window.localStorage.setItem("worktimer.board.tab.1", "not json");
    window.localStorage.setItem("worktimer.board.combined.1", '"yes"');
    window.localStorage.setItem("worktimer.board.level.1", "7");
    window.localStorage.setItem("worktimer.board.done.1", "1");
    window.localStorage.setItem("worktimer.board.view.1", '"sideways"');

    expect(readPrefs(1)).toEqual(NO_PREFS);

    window.localStorage.setItem("worktimer.board.tab.1", '""');
    expect(readPrefs(1).tab).toBeNull();
  });

  it("survive storage that is blocked: nothing is read, and remembering does not fail", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
    try {
      expect(readPrefs(1)).toEqual(NO_PREFS);
      expect(() => rememberPref(1, "combined", true)).not.toThrow();
    } finally {
      get.mockRestore();
      set.mockRestore();
    }
  });
});

describe("the tab to show", () => {
  const tabs = [{ key: "Demo Helpdesk" }, { key: "Demo Webshop · Webshop" }];

  it("is the remembered one while the tabs have it", () => {
    expect(tabToShow(tabs, "Demo Webshop · Webshop")).toBe(tabs[1]);
  });

  it("falls back to the first when the remembered one is gone, or none is", () => {
    expect(tabToShow(tabs, "Acme Analytics")).toBe(tabs[0]);
    expect(tabToShow(tabs, null)).toBe(tabs[0]);
  });

  it("is none without tabs", () => {
    expect(tabToShow([], "Demo Helpdesk")).toBeNull();
  });
});

describe("the combined board's level to show", () => {
  const levels = ["Epics", "Features", WORKING_LEVEL, "Tasks"];

  it("is the remembered one while the board has it", () => {
    expect(levelToShow(levels, "Epics")).toBe("Epics");
  });

  it("falls back to the working level, else the first", () => {
    expect(levelToShow(levels, "Stories")).toBe("Working items");
    expect(levelToShow(levels, null)).toBe("Working items");
    expect(levelToShow(["Epics", "Tasks"], null)).toBe("Epics");
  });

  it("is none before the levels are known", () => {
    expect(levelToShow([], "Epics")).toBeNull();
  });
});
