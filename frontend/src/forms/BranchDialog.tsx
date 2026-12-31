/**
 * Create branch (spec next-ui-build-8 D13, ticket 14; inventory F1; the
 * mockup, Main.dc.html 281, 386–395, 821): a small centred Fluent dialog over
 * a work item's update drawer (WorkItemForm.tsx), opened by its "Create
 * branch" for an item whose tracker makes git branches (Azure Repos, the Demo
 * Webshop), that makes a branch and links it to the item.
 *
 * - **"Create a branch for #<id>"**, 460 px wide (the screen's less 24 px on a
 *   phone), the drawer dimmed behind it. It asks GET
 *   /api/work-items/{customer_id}/{item_id}/branches on every opening (nothing
 *   kept from the last: a branch made since is listed), "Loading the
 *   repositories…" meanwhile.
 * - **The fields:** Repository (the item's project's repositories, the one
 *   named like the project first), Branch name (the suggested one: the
 *   tracker's branch template among the form defaults, else
 *   <type>/<id>-<title>) and Source branch (the repository's branches, its
 *   default chosen; choosing another repository chooses that one's default),
 *   then "Made from the source branch's latest commit and linked to the work
 *   item."
 * - **Create** (disabled while the name is empty) posts {repository, name,
 *   source} to the same path, a spinner in the button meanwhile. Made: the
 *   dialog closes and "Branch <name> made in <repo>" is notified; made but
 *   not linked to the item, the tracker's words for that follow in orange.
 *   The tracker's refusal (409: a name the repository has, a source branch
 *   gone) or a bad value (422) stays in the dialog with its message, the
 *   cursor back in Branch name: the fields and Create are disabled while it
 *   runs, so a browser has taken the cursor out of the dialog, and without it
 *   there Esc would not reach the dialog.
 * - **Nothing to offer:** a project without repositories says why ("No
 *   repositories found — the token may lack Code (Read & Write) scope"), and a
 *   refusal of the list (not connected, a tracker without branches) says
 *   "Could not load the repositories" and the message; both with only Close.
 * - **Closing:** Cancel, Close and Esc close the dialog and leave the drawer
 *   open (Fluent's nested dialog takes Esc before the drawer sees it); a click
 *   beside it does too while nothing was edited. While Create runs, nothing
 *   closes it.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Field,
  Input,
  makeStyles,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Select,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { workItemKey } from "../board/boardKeys";
import type { WorkItemRef } from "../board/types";
import { notify } from "../shell/notify";
import { slate } from "../theme";

type CreateBranch = components["schemas"]["CreateBranch"];
type GitRepository = components["schemas"]["GitRepository"];

export const CREATE_BRANCH = "Create branch";
export const LOADING_REPOSITORIES = "Loading the repositories…";
export const LOAD_REPOSITORIES_ERROR = "Could not load the repositories";
export const BRANCH_HELP =
  "Made from the source branch's latest commit and linked to the work item.";

/** The answer's longest name (CreateBranch's). */
const MAX_NAME = 255;

/** The dialog's title for item `id`. */
function branchTitle(id: number): string {
  return `Create a branch for #${id}`;
}

/** The notification once the branch is made. */
function madeText(name: string, repository: string): string {
  return `Branch ${name} made in ${repository}`;
}

/** GET …/branches: under the item's key, asked again on every opening. */
function branchesKey(item: WorkItemRef) {
  return [...workItemKey(item), "branches"] as const;
}

/** What the fields hold once edited: undefined while each keeps its preset. */
interface Edits {
  repository?: string;
  name?: string;
  source?: string;
}

const useStyles = makeStyles({
  surface: { width: "460px", maxWidth: "calc(100vw - 24px)", boxSizing: "border-box" },
  // Over the drawer, whose own backdrop dims the page: the drawer dimmed too (the mockup's).
  backdrop: { backgroundColor: "rgba(2, 6, 23, 0.66)" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
});

export interface BranchDialogProps {
  /** The work item: its customer and its id there. */
  item: WorkItemRef;
  /** Closes it: Cancel, Close, Esc, or the branch made. */
  onClose: () => void;
}

export function BranchDialog({ item, onClose }: BranchDialogProps) {
  const styles = useStyles();
  const path = { customer_id: item.customerId, item_id: item.id };
  const offered = useQuery({
    queryKey: branchesKey(item),
    queryFn: ({ signal }) =>
      api.get("/api/work-items/{customer_id}/{item_id}/branches", { path, signal }),
    // Asked anew on every opening, and only then: the choices stay while they are edited.
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const create = useMutation({
    mutationFn: (body: CreateBranch) =>
      api.post("/api/work-items/{customer_id}/{item_id}/branches", { path, body }),
  });
  const busy = create.isPending;
  const [edits, setEdits] = useState<Edits>({});
  const [error, setError] = useState<string | null>(null);
  // Create failed this many times: each puts the cursor back in Branch name, enabled again.
  const [failures, setFailures] = useState(0);
  const nameBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (failures > 0) nameBox.current?.focus();
  }, [failures]);

  // This opening's answer: one cached from an earlier opening may be out of date.
  const loaded = offered.isFetchedAfterMount ? offered.data : undefined;
  const failed = offered.isFetchedAfterMount && offered.isError;
  const repositories = loaded?.repositories ?? [];
  const first: GitRepository | undefined = repositories[0];
  const repository = repositories.find((repo) => repo.id === edits.repository) ?? first;
  const name = edits.name ?? loaded?.suggested ?? "";
  const source = edits.source ?? repository?.default_branch ?? "";
  // Something differs from what the dialog offered: a click beside it doesn't close it then.
  const edited =
    repository !== first ||
    name !== (loaded?.suggested ?? "") ||
    source !== (repository?.default_branch ?? "");
  const ready = repository !== undefined;
  const canCreate = ready && name.trim() !== "" && source !== "" && !busy;

  const submit = () => {
    if (!repository || !canCreate) return;
    setError(null);
    create.mutate(
      { repository: repository.id, name: name.trim(), source },
      {
        onSuccess: (made) => {
          notify(madeText(made.name, made.repository), "success");
          if (made.warning) notify(made.warning, "warning");
          onClose();
        },
        onError: (failure) => {
          // A signed-out tab says so in its banner.
          setError(failure instanceof SignedOutError ? null : errorMessage(failure));
          setFailures((count) => count + 1);
        },
      },
    );
  };

  let body;
  if (failed) {
    body = !(offered.error instanceof SignedOutError) && (
      <MessageBar intent="error">
        <MessageBarBody>
          <MessageBarTitle>{LOAD_REPOSITORIES_ERROR}</MessageBarTitle>
          {errorMessage(offered.error)}
        </MessageBarBody>
      </MessageBar>
    );
  } else if (!loaded) {
    body = <Spinner size="tiny" labelPosition="after" label={LOADING_REPOSITORIES} />;
  } else if (!repository) {
    body = (
      <MessageBar intent="warning">
        <MessageBarBody>{loaded.message}</MessageBarBody>
      </MessageBar>
    );
  } else {
    body = (
      <>
        <Field label="Repository">
          <Select
            value={repository.id}
            disabled={busy}
            // Another repository: its own default branch, whatever the last one's was.
            onChange={(_, data) =>
              setEdits({ ...edits, repository: data.value, source: undefined })
            }
          >
            {repositories.map((repo) => (
              <option key={repo.id} value={repo.id}>
                {repo.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Branch name">
          <Input
            ref={nameBox}
            value={name}
            maxLength={MAX_NAME}
            disabled={busy}
            onChange={(_, data) => setEdits({ ...edits, name: data.value })}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
          />
        </Field>
        <Field label="Source branch">
          <Select
            value={source}
            disabled={busy}
            onChange={(_, data) => setEdits({ ...edits, source: data.value })}
          >
            {repository.branches.map((branch) => (
              <option key={branch} value={branch}>
                {branch}
              </option>
            ))}
          </Select>
        </Field>
        <span className={styles.help}>{BRANCH_HELP}</span>
        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </>
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(_, data) => {
        if (data.open || busy) return;
        if (data.type === "backdropClick" && edited) return;
        onClose();
      }}
    >
      <DialogSurface className={styles.surface} backdrop={{ className: styles.backdrop }}>
        <DialogBody>
          <DialogTitle>{branchTitle(item.id)}</DialogTitle>
          <DialogContent className={styles.content}>{body}</DialogContent>
          <DialogActions>
            {ready ? (
              <>
                <Button disabled={busy} onClick={onClose}>
                  Cancel
                </Button>
                <Button
                  appearance="primary"
                  icon={busy ? <Spinner size="extra-tiny" /> : undefined}
                  disabled={!canCreate}
                  onClick={submit}
                >
                  Create
                </Button>
              </>
            ) : (
              <Button onClick={onClose}>{loaded || failed ? "Close" : "Cancel"}</Button>
            )}
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
