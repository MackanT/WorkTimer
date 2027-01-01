/**
 * How often a view asks the API again while the user's trackers connect
 * (spec next-ui-build-8 D15, D21 Q24): the Form defaults card
 * (settings/FormDefaultsCard.tsx), Fetch members (settings/FetchMembersDialog.tsx)
 * and the add form (forms/AddWorkItemForm.tsx) each ask every 2 s until the
 * answer no longer says "connecting". Defined here, in a module of its own,
 * so the add form, which the entry chunk holds, takes the number without
 * pulling a settings card in with it.
 */

/** Two seconds between two asks while the trackers connect. */
export const CONNECTING_POLL_MS = 2_000;
