import {
  Button,
  FluentProvider,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  Text,
  Title2,
  tokens,
} from "@fluentui/react-components";
import { QueryClientProvider, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { BrowserRouter, Route, Routes } from "react-router";
import { api, createQueryClient, errorMessage } from "./api/client";
import { SIGNED_OUT_TEXT, SignedOutError, useSignedOut } from "./api/session";
import { theme } from "./theme";

/** The app is served at /next (spec next-ui-build-1 B2). */
const BASENAME = "/next";

const useStyles = makeStyles({
  root: {
    minHeight: "100vh",
    backgroundColor: tokens.colorNeutralBackground2,
  },
  banner: {
    position: "sticky",
    top: 0,
    zIndex: 1000,
  },
  page: {
    padding: `${tokens.spacingVerticalXXL} ${tokens.spacingHorizontalXXL}`,
  },
});

/** The whole app: theme, queries, the signed-out banner and the pages. */
export default function App() {
  const [queryClient] = useState(createQueryClient);
  const styles = useStyles();
  return (
    <FluentProvider theme={theme} className={styles.root}>
      <QueryClientProvider client={queryClient}>
        <SignedOutBanner />
        <BrowserRouter basename={BASENAME}>
          <main className={styles.page}>
            <Routes>
              <Route index element={<Home />} />
              <Route path="time" element={<Home />} />
              <Route path="*" element={<Text>This page does not exist.</Text>} />
            </Routes>
          </main>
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

/** The placeholder home (/next/ and /next/time) until the Time Tracker moves in. */
function Home() {
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  if (me.isPending) return <Spinner label="Loading…" />;
  if (me.isError) {
    return me.error instanceof SignedOutError ? null : <Text>{errorMessage(me.error)}</Text>;
  }
  return <Title2 as="h1">{`Hello, user ${me.data.user_key}`}</Title2>;
}
