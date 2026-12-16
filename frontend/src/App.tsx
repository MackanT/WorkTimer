import {
  Button,
  FluentProvider,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Text,
  tokens,
} from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { createQueryClient } from "./api/client";
import { SIGNED_OUT_TEXT, useSignedOut } from "./api/session";
import { TimePage } from "./pages/TimePage";
import { Shell } from "./shell/Shell";
import { theme } from "./theme";

/** The app is served at /next (spec next-ui-build-1 B2). */
const BASENAME = "/next";

const useStyles = makeStyles({
  // The window's height: the shell scrolls its page, not the window.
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
    <FluentProvider theme={theme} className={styles.root}>
      <QueryClientProvider client={queryClient}>
        <SignedOutBanner />
        <BrowserRouter basename={BASENAME}>
          <Shell>
            <Routes>
              <Route index element={<Navigate to="/time" replace />} />
              <Route path="time" element={<TimePage />} />
              <Route path="*" element={<Text>This page does not exist.</Text>} />
            </Routes>
          </Shell>
        </BrowserRouter>
      </QueryClientProvider>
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
