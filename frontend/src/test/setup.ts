import "@testing-library/jest-dom/vitest";
import { cleanup, configure } from "@testing-library/react";
import { afterEach } from "vitest";
import { resetSession } from "../api/session";

// jsdom has no ResizeObserver, and Fluent's MessageBar watches its width with
// one: a stand-in that never reports.
window.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// findBy… and waitFor wait up to 5 s, not Testing Library's 1 s: on a busy CI
// runner (GitHub's: 15 workers on a few cores) rendering the whole app took
// longer than 1 s and tests failed that pass on any idle machine. They still
// return as soon as what they wait for is there.
configure({ asyncUtilTimeout: 5000 });

// Each test starts with an empty page and a signed-in tab.
afterEach(() => {
  cleanup();
  resetSession();
});
