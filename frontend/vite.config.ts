import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The app run from source (`uv run -m main`, WORKTIMER_NEXT_UI=1) listens here.
const APP = "http://127.0.0.1:8080";

export default defineConfig({
  // The app serves the build at /next (src/api/next_static.py), and react-router's
  // basename is /next: the dev server uses the same path, http://localhost:5173/next/.
  base: "/next/",
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // The API on the app. The browser's Origin and Sec-Fetch-Site go along
    // unchanged, so the app's cross-site guard sees a same-origin request.
    proxy: { "/api": { target: APP } },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
    unstubGlobals: true,
  },
});
