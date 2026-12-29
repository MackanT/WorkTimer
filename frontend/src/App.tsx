import {
  Button,
  FluentProvider,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  Text,
  tokens,
} from "@fluentui/react-components";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useEffect, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { api, createQueryClient } from "./api/client";
import { SIGNED_OUT_TEXT, useSignedOut } from "./api/session";
import { NOT_FOUND_TEXT } from "./shell/nav";
import { Shell } from "./shell/Shell";
import { DEFAULT_ACCENT, isAccent, themeFor, type Accent } from "./theme";

/** The app is served at /next (spec next-ui-build-1 B2). */
const BASENAME = "/next";

/**
 * Where this browser keeps the accent it last showed (spec next-ui-build-5
 * D6): the theme while /api/me loads, so a page load does not flash amber.
 */
export const ACCENT_KEY = "worktimer.accent";

// Each page is its own chunk, loaded when it is first shown: the shell comes
// up at once, and no chunk of the build grows past Vite's warning size.
const TimePage = lazy(() => import("./pages/TimePage").then((m) => ({ default: m.TimePage })));
const BoardPage = lazy(() => import("./pages/BoardPage").then((m) => ({ default: m.BoardPage })));
const ReportsPage = lazy(() =>
  import("./pages/ReportsPage").then((m) => ({ default: m.ReportsPage })),
);
const SettingsPage = lazy(() =>
  import("./pages/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);

const useStyles = makeStyles({
  // The window's height: the shell scrolls its page, not the window. On a div
  // inside FluentProvider, never on the provider: Fluent copies the provider's
  // className onto the mount node of every popup (menus, popovers, tooltips,
  // notifications), which sits over the page, and this window-high background
  // there hid the whole page while one was open.
  root: {
    display: "flex",
    flexDirection: "column",
    height: "100dvh",
    backgroundColor: tokens.colorNeutralBackground2,
  },
  banner: {
    flexShrink: 0,
    zIndex: 1000,
  },
});

/**
 * The whole app: queries, the theme in the user's accent, the signed-out
 * banner and the shell with its pages. The queries sit outside the theme,
 * which follows /api/me's accent.
 */
export default function App() {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <ThemedApp />
    </QueryClientProvider>
  );
}

/** The accent this browser last showed; amber without one, or where storage is blocked. */
function rememberedAccent(): Accent {
  try {
    const stored = window.localStorage.getItem(ACCENT_KEY);
    return isAccent(stored) ? stored : DEFAULT_ACCENT;
  } catch {
    return DEFAULT_ACCENT;
  }
}

function rememberAccent(accent: Accent): void {
  try {
    window.localStorage.setItem(ACCENT_KEY, accent);
  } catch {
    // storage blocked: the next page load starts in amber
  }
}

/**
 * The accent to show (spec next-ui-build-5 D6): /api/me's, the user's own;
 * while it loads (or fails) the one this browser showed last, else amber.
 * Each accent shown is remembered for the next page load. Settings › General
 * updates /api/me's cache when one is picked, so the whole app changes colour
 * at once.
 */
function useAccent(): Accent {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const [remembered] = useState(rememberedAccent);
  const own = me.data?.accent;
  const accent = isAccent(own) ? own : remembered;
  useEffect(() => rememberAccent(accent), [accent]);
  return accent;
}

function ThemedApp() {
  const accent = useAccent();
  return (
    <FluentProvider theme={themeFor(accent)}>
      <AppRoot />
    </FluentProvider>
  );
}

function AppRoot() {
  const styles = useStyles();
  return (
    <div className={styles.root} data-app-root="">
      <SignedOutBanner />
      <BrowserRouter basename={BASENAME}>
        <Shell>
          <Suspense fallback={<Spinner label="Loading…" />}>
            <Routes>
              <Route index element={<Navigate to="/time" replace />} />
              <Route path="time" element={<TimePage />} />
              {/* The Board and its Hierarchy, one page whose view follows the
                  address (spec next-ui-build-7 D9). */}
              <Route path="board" element={<BoardPage />} />
              <Route path="board/hierarchy" element={<BoardPage />} />
              <Route path="reports" element={<ReportsPage />} />
              {/* Settings, a section of it, and a doc of Help (spec next-ui-build-5
                  D10): SettingsPage reads the section and says when there is none
                  of that name. */}
              <Route path="settings" element={<SettingsPage />} />
              <Route path="settings/:section" element={<SettingsPage />} />
              <Route path="settings/help/:doc" element={<SettingsPage />} />
              <Route path="*" element={<Text>{NOT_FOUND_TEXT}</Text>} />
            </Routes>
          </Suspense>
        </Shell>
      </BrowserRouter>
    </div>
  );
}

/** One banner once the session has ended (api/session.ts), with Reload. */
export function SignedOutBanner({ onReload = reloadPage }: { onReload?: () => void }) {
  const signedOut = useSignedOut();
  const styles = useStyles();
  if (!signedOut) return null;
  return (
    <MessageBar intent="warning" className={styles.banner}>
      <MessageBarBody>{SIGNED_OUT_TEXT}</MessageBarBody>
      <MessageBarActions>
        <Button appearance="primary" onClick={onReload}>
          Reload
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}

function reloadPage() {
  window.location.reload();
}
