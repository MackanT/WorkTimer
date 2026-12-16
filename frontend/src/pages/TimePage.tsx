/**
 * The Time Tracker at /next/time. A placeholder until its view moves in (spec
 * next-ui-build-1, ticket 05): it greets the signed-in user from /api/me.
 */
import { Spinner, Text, Title2 } from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { api, errorMessage } from "../api/client";
import { SignedOutError } from "../api/session";

export function TimePage() {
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
