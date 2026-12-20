/**
 * Deleting a finished entry (spec next-ui-build-2, ticket 08), for Manage
 * entries' rows (EntriesList) and the edit form's Delete (EntryForm): POST
 * /api/entries/{id}/delete, each entry with a request id of its own (C2),
 * kept until a try gets an answer, so a retry after a network error sends the
 * lost request's. A deleted entry leaves Manage entries' lists at once; then
 * the lists and the cards load again.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import type { components } from "../api/schema";
import { requestIdKeeper, type RequestId } from "../timers/useTimers";

type TimeEntry = components["schemas"]["TimeEntry"];
type ProjectEntries = components["schemas"]["ProjectEntries"];

/** Deletes an entry: `mutate(entry)`. */
export function useDeleteEntry() {
  const queryClient = useQueryClient();
  const [requestIds] = useState(() => new Map<number, RequestId>());
  const idFor = (entryId: number) => {
    let keeper = requestIds.get(entryId);
    if (!keeper) requestIds.set(entryId, (keeper = requestIdKeeper()));
    return keeper;
  };
  return useMutation({
    mutationFn: (entry: TimeEntry) =>
      api.post("/api/entries/{entry_id}/delete", {
        path: { entry_id: entry.id },
        body: idFor(entry.id).stamp(`POST /api/entries/${entry.id}/delete`, {}),
      }),
    // Off the lists at once, before they load again.
    onSuccess: (_, entry) =>
      queryClient.setQueriesData<ProjectEntries>({ queryKey: ["entries"] }, (old) =>
        old && { entries: old.entries.filter((e) => e.id !== entry.id) },
      ),
    onSettled: (_, error, entry) => {
      idFor(entry.id).settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["entries"] }),
        queryClient.invalidateQueries({ queryKey: ["time"] }),
      ]);
    },
  });
}
