/**
 * The TanStack Query keys of /api/data's lists (spec next-ui-build-6 D5),
 * shared by Settings › Data's cards, so one card can refresh another's list
 * without importing that card: an account import or a restore takes a backup
 * first, so it loads BACKUPS_KEY again, and a restore brings back the
 * earlier Excel imports too. Both lists sit under DATA_KEY, which refreshes
 * them together.
 */

/** Every /api/data list. */
export const DATA_KEY = ["data"] as const;

/** GET /api/data/backups: the user's backups, newest first. */
export const BACKUPS_KEY = ["data", "backups"] as const;

/** GET /api/data/paste/imports: the Excel paste import's earlier imports. */
export const EARLIER_IMPORTS_KEY = ["data", "paste", "imports"] as const;
