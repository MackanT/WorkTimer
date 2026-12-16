import "@testing-library/jest-dom/vitest";
import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetSession } from "../api/session";

// jsdom has no ResizeObserver, and Fluent's MessageBar watches its width with
// one: a stand-in that never reports.
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// Each test starts with an empty page and a signed-in tab.
afterEach(() => {
  cleanup();
  resetSession();
});
