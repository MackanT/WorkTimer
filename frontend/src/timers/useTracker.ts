/**
 * The tracker section's choice (TrackerSection.tsx), one copy for the stop
 * dialog and the entry form (spec next-ui-build-2, ticket 07): what GET
 * /api/tracker/options offers for the project, and what was chosen in the
 * form.
 */
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client";
import { isSignedOut } from "../api/session";
import type { Tracker } from "./TrackerSection";

/** While the user's first sync with the tracker runs, its options load again this often. */
export const TRACKER_SYNC_POLL_MS = 5_000;

export interface TrackerChoice {
  /** The tracker section's choice; its options are undefined without a connected tracker. */
  tracker: Tracker;
  /** What the tracker offers is known (or could not be asked): saving may go. */
  known: boolean;
  /** The project's default work item: the entry form's Work item field's at first. */
  defaultId: number | null;
  /** Something in the section was changed. */
  changed: boolean;
}

/**
 * The tracker section's options for the project (GET /api/tracker/options),
 * and the choice made: the work item chosen, or else the default one the
 * server preselects (`selected_id`). Another tracker project lists its own
 * items; the item chosen stays when it is one of them.
 *
 * "Store to tracker" is never on without a work item: off (and disabled in
 * the section) while Tracker-ID is empty, whether cleared, being searched or
 * not in another tracker project's list. With an item chosen it is what the
 * user switched it to, else on only when the server preselected an item.
 */
export function useTracker(projectId: number): TrackerChoice {
  const [project, setProject] = useState<string | null>(null);
  // undefined: not changed in the form, the server's choice holds
  const [picked, setPicked] = useState<number | null | undefined>(undefined);
  const [store, setStore] = useState<boolean | undefined>(undefined);
  const query = useQuery({
    queryKey: ["tracker-options", projectId, project],
    queryFn: ({ signal }) =>
      api.get("/api/tracker/options", {
        query: { project_id: projectId, tracker_project: project },
        signal,
      }),
    placeholderData: keepPreviousData,
    refetchInterval: (q) =>
      q.state.data?.syncing && !isSignedOut() ? TRACKER_SYNC_POLL_MS : false,
  });
  const options = query.data?.available ? query.data : undefined;
  const listed = (id: number | null) =>
    id !== null && (options?.items ?? []).some((item) => item.id === id);
  const workItemId =
    picked === undefined ? (options?.selected_id ?? null) : listed(picked) ? picked : null;
  const preselected = options !== undefined && options.selected_id !== null;
  return {
    tracker: {
      options,
      project: project ?? options?.project ?? null,
      workItemId,
      store: workItemId !== null && (store ?? preselected),
      setProject,
      pick: setPicked,
      setStore,
    },
    known: query.data !== undefined || query.isError,
    defaultId: query.data?.default_id ?? null,
    changed: project !== null || picked !== undefined || store !== undefined,
  };
}
