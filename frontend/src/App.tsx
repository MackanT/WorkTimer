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
import { QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { createQueryClient } from "./api/client";
import { SIGNED_OUT_TEXT, useSignedOut } from "./api/session";
import { NOT_FOUND_TEXT } from "./shell/nav";
import { Shell } from "./shell/Shell";
import { theme } from "./theme";

/** The app is served at /next (spec next-ui-build-1 B2). */
const BASENAME = "/next";

// Each page is its own chunk, loaded when it is first shown: the shell comes
// up at once, and no chunk of the build grows past Vite's warning size.
const TimePage = lazy(() => import("./pages/TimePage").then((m) => ({ default: m.TimePage })));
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

/** The whole app: theme, queries, the signed-out banner and the shell with its pages. */
export default function App() {
  const [queryClient] = useState(createQueryClient);
  const styles = useStyles();
  return (
    <FluentProvider theme={theme}>
      <div className={styles.root} data-app-root="">
        <QueryClientProvider client={queryClient}>
          <SignedOutBanner />
          <BrowserRouter basename={BASENAME}>
            <Shell>
              <Suspense fallback={<Spinner label="Loading…" />}>
                <Routes>
                  <Route index element={<Navigate to="/time" replace />} />
                  <Route path="time" element={<TimePage />} />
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
        </QueryClientProvider>
      </div>
    </FluentProvider>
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
