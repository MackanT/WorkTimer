import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// The app run from source (`uv run -m main`, WORKTIMER_NEXT_UI=1) listens here.
const APP = "http://127.0.0.1:8080";

// Every path but /next and what lies under it: the API, and the NiceGUI pages
// with their files and their websocket (socket.io). The shell's links to the
// NiceGUI pages then work from the dev server too. Vite's own files and its
// reload socket sit under the base, /next/, so they stay here.
const OUTSIDE_NEXT = "^/(?!next(?:[/?]|$))";

// react-markdown and remark-gfm and the packages they bring
// (`npm ls --all --omit=dev react-markdown remark-gfm`): the unified, remark,
// micromark, mdast, hast and unist families, vfile, and their helpers.
const MARKDOWN_PACKAGES = new RegExp(
  "[\\\\/]node_modules[\\\\/](" +
    [
      "react-markdown",
      "remark-[^\\\\/]+",
      "unified",
      "micromark[^\\\\/]*",
      "mdast-util-[^\\\\/]+",
      "hast-util-[^\\\\/]+",
      "unist-util-[^\\\\/]+",
      "vfile[^\\\\/]*",
      "@ungap[\\\\/]structured-clone",
      "bail",
      "ccount",
      "character-entities[^\\\\/]*",
      "character-reference-invalid",
      "comma-separated-tokens",
      "decode-named-character-reference",
      "devlop",
      "escape-string-regexp",
      "estree-util-is-identifier-name",
      "extend",
      "html-url-attributes",
      "inline-style-parser",
      "is-alphabetical",
      "is-alphanumerical",
      "is-decimal",
      "is-hexadecimal",
      "is-plain-obj",
      "longest-streak",
      "markdown-table",
      "parse-entities",
      "property-information",
      "space-separated-tokens",
      "stringify-entities",
      "style-to-object",
      "trim-lines",
      "trough",
      "zwitch",
    ].join("|") +
    ")[\\\\/]",
);

export default defineConfig({
  // The app serves the build at /next (src/api/next_static.py), and react-router's
  // basename is /next: the dev server uses the same path, http://localhost:5173/next/.
  base: "/next/",
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // The browser's Origin and Sec-Fetch-Site go along unchanged, so the
    // app's cross-site guard sees a same-origin request.
    proxy: { [OUTSIDE_NEXT]: { target: APP, ws: true } },
  },
  build: {
    // Pages are loaded lazily (App.tsx); the libraries go into chunks of their
    // own, which also stay cached across releases that change only our code.
    // Vite 8 bundles with Rolldown: rolldownOptions and codeSplitting replace
    // rollupOptions and manualChunks.
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "react",
              test: /[\\/]node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/,
            },
            // Fluent's form controls (with what they use) in a chunk of their
            // own: all of Fluent in one passed Vite's 500 kB warning once the
            // stop dialog's Tracker-ID combobox came. Never raise the limit.
            {
              name: "fluent-forms",
              test: /[\\/]node_modules[\\/]@fluentui[\\/]react-(combobox|select|input|textarea|switch|checkbox|field|label)[\\/]/,
            },
            // ECharts and its renderer, zrender, only the Reports page imports
            // (spec next-ui-build-4 D9): in vendor, which the entry loads, they
            // took it past the 500 kB warning. In chunks of their own they load
            // with the Reports page alone; /next/time never asks for them.
            { name: "zrender", test: /[\\/]node_modules[\\/]zrender[\\/]/ },
            { name: "echarts", test: /[\\/]node_modules[\\/]echarts[\\/]/ },
            // react-markdown and remark-gfm, with what they use, only
            // shell/Markdown.tsx imports (spec next-ui-build-5 D10, D14;
            // next-ui-build-7 D13). Settings › Help draws its docs with it, and
            // the Board's update drawer its Preview and its comments, loading
            // it lazily. In vendor, which the entry loads, every page would
            // fetch them; here they load with Help, or with the drawer's first
            // Preview or comment.
            { name: "markdown", test: MARKDOWN_PACKAGES },
            { name: "fluent", test: /[\\/]node_modules[\\/]@fluentui[\\/]/ },
            { name: "vendor", test: /[\\/]node_modules[\\/]/ },
          ],
        },
      },
    },
  },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    setupFiles: ["./src/test/setup.ts"],
    restoreMocks: true,
    // Room for a few 5 s waits (src/test/setup.ts) on a busy CI runner.
    testTimeout: 20000,
    unstubGlobals: true,
  },
});
