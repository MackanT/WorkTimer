/**
 * Enabling a disabled project again (spec next-ui-build-3, ticket 04;
 * decision 43), for Add project's list (ProjectForm) and the card ⋮'s "Enable
 * a project" (src/time/menus.tsx): one copy since ticket 16. POST
 * /api/projects/{id}/enable with a request id (C2): a retry of the same
 * project after a network error sends the lost request's. Afterwards, also
 * after a failure, the cards and the customer's projects load again.
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { api } from "../api/client";
import type { components } from "../api/schema";
import { useRequestId } from "../timers/useTimers";

type Project = components["schemas"]["Project"];

/** The query key of a customer's projects (GET /api/projects). */
export function customerProjectsKey(customerId: number) {
  return ["customer-projects", customerId] as const;
}

/**
 * Enables one of the customer's disabled projects, `mutate(projectId)`. The
 * callbacks are the mutation's own, so they run also once the menu that
 * started it has closed: `onEnabled` with the project enabled, `onFailed`
 * with the failure (a SignedOutError included: the caller decides what a
 * signed-out tab shows).
 */
export function useEnableProject(
  customerId: number,
  onEnabled: (project: Project) => void,
  onFailed: (failure: unknown) => void,
) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (projectId: number) =>
      api.post("/api/projects/{project_id}/enable", {
        path: { project_id: projectId },
        body: requestId.stamp(`POST /api/projects/${projectId}/enable`, {}),
      }),
    onSuccess: (project) => onEnabled(project),
    onError: (failure) => onFailed(failure),
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["time"] }),
        queryClient.invalidateQueries({ queryKey: customerProjectsKey(customerId) }),
      ]);
    },
  });
}
