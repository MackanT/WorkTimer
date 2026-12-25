/**
 * The update drawer's comments (spec next-ui-build-7 D13, ticket 18;
 * inventory D11; the mockup, Main.dc.html 345–368), under the description in
 * forms/WorkItemForm.tsx, as a region named by its "Comments" heading.
 *
 * - **The thread:** GET /api/work-items/{customer_id}/{item_id}/comments
 *   (boardKeys' commentsKey), asked when the drawer opens: the section is
 *   there from the start and shows once the item has loaded (`shown`). Each
 *   opening waits for its own answer, as the drawer does for the item:
 *   "Loading comments…" until then, then the comments newest first, "No
 *   comments yet.", or "Could not load comments: <why>" (a tracker that is not
 *   connected, or could not be read, answers 409 with its message). Each
 *   comment reads "<author> · <time>": the tracker's name for its author
 *   ("Unknown" when it names nobody, as NiceGUI's dialog says), and when it
 *   was written as the API gives it, in the user's zone, "22 Dec 2026, 10:14"
 *   (read as text, as the Board's banner and the backups read theirs, never
 *   as a Date in the browser's zone). Its text is Markdown, drawn by
 *   shell/Markdown.tsx without raw HTML, loaded lazily as the description's
 *   preview loads it (react-markdown stays out of the entry bundle).
 * - **Posting:** "Add a comment" (placeholder "Add a comment…") and Send,
 *   which POSTs it at once (spaces around it dropped), apart from Update.
 *   Send is disabled while the box
 *   is empty (spaces only count as empty) or a comment is being posted. Posted:
 *   "Comment added", the box emptied and the tracker's answer at the top of
 *   the thread (the thread loads again instead when it had not loaded).
 *   Refused (409, or a 422): "Failed to add comment: <why>", the text kept. A
 *   signed-out tab says so in its banner, not here.
 * - **The text being typed** is the drawer's (`draft`): one typed but not sent
 *   counts as an unsaved change for its guard (WorkItemForm.tsx), and Update
 *   never sends it. An Update saved while one is typed leaves the drawer open
 *   with it (ticket 26; D17's Q33), and the drawer's `note`, "Comment not sent
 *   yet", shows under the box, which describes it (aria-describedby) and
 *   takes the focus, until the comment is sent or emptied.
 * - **Not connected:** the box and Send are disabled; the thread shows what
 *   its request answers.
 */
import { Button, makeStyles, Spinner, Textarea, tokens } from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useId, type Ref } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { commentsKey } from "../board/boardKeys";
import type { WorkItemRef } from "../board/types";
import { notify } from "../shell/notify";
import { AMBER, slate } from "../theme";

type WorkItemComment = components["schemas"]["WorkItemComment"];

export const COMMENTS = "Comments";
export const ADD_COMMENT = "Add a comment";
export const ADD_COMMENT_PLACEHOLDER = "Add a comment…";
export const SEND = "Send";
export const POSTED_APART = "A comment is posted at once, apart from Update.";
export const LOADING_COMMENTS = "Loading comments…";
export const NO_COMMENTS = "No comments yet.";
export const LOAD_COMMENTS_ERROR = "Could not load comments";
export const COMMENT_ADDED = "Comment added";
export const ADD_COMMENT_ERROR = "Failed to add comment";
/** A comment whose tracker names no author (NiceGUI's word for it). */
export const UNKNOWN_AUTHOR = "Unknown";

/** GET and POST …/comments. */
const COMMENTS_ROUTE = "/api/work-items/{customer_id}/{item_id}/comments";

/** The section's heading is an h3, under the drawer's h2 title: a comment's # is an h4. */
const HEADING_LEVEL = 3;

/** A comment's ground (the mockup's), as the description's preview has it. */
const COMMENT_GROUND = "#0b1222";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * When a comment was written, from the API's ISO time in the user's zone, as
 * the mockup shows it: "22 Dec 2026, 10:14".
 */
function commentTime(iso: string): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  if (!parts) return iso;
  const [, year, month, day, hour, minute] = parts;
  return `${Number(day)} ${MONTHS[Number(month) - 1]} ${year}, ${hour}:${minute}`;
}

/** "<author> · <time>": the time left out when the tracker gave none. */
function commentLine(comment: WorkItemComment): string {
  const author = comment.author ?? UNKNOWN_AUTHOR;
  return comment.created === null ? author : `${author} · ${commentTime(comment.created)}`;
}

/** The Markdown renderer, loaded with the first comment shown (the build's `markdown` chunk). */
const Markdown = lazy(() => import("../shell/Markdown").then((m) => ({ default: m.Markdown })));

const useStyles = makeStyles({
  section: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  heading: {
    margin: 0,
    fontSize: "15px",
    lineHeight: "22px",
    fontWeight: tokens.fontWeightSemibold,
  },
  // The box and Send on one line, Send at its foot.
  add: {
    display: "flex",
    alignItems: "flex-end",
    gap: "8px",
  },
  box: {
    flexGrow: 1,
    minWidth: 0,
  },
  boxText: { height: "56px" },
  // The comment Update kept, said to be unsent: in the status amber, as the token warning has it.
  unsent: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: AMBER,
  },
  note: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  state: { margin: 0, color: slate[400] },
  failed: { margin: 0, color: tokens.colorPaletteRedForeground1 },
  thread: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    margin: 0,
    padding: 0,
    listStyleType: "none",
  },
  comment: {
    minWidth: 0,
    padding: "10px 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: "6px",
    backgroundColor: COMMENT_GROUND,
  },
  who: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  text: {
    marginTop: "4px",
    // The last paragraph (or list) leaves no room under it inside the box.
    "& > :last-child": { marginBottom: 0 },
  },
});

/** The mockup's paper plane, drawn as shell/icons.tsx draws its icons. */
function SendIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 12l16-8l-6 16l-3-6z" />
    </svg>
  );
}

export interface WorkItemCommentsProps {
  /** The item: its customer and its id there. */
  item: WorkItemRef;
  /** The item has loaded: the section shows (its thread is asked for from the start). */
  shown: boolean;
  /** Its tracker is connected: else the box and Send are disabled. */
  connected: boolean;
  /** The comment being typed, which the drawer's guard counts. */
  draft: string;
  onDraftChange: (draft: string) => void;
  /**
   * A note under the box, which describes it: "Comment not sent yet" once an
   * Update left the drawer open with the comment typed; null for none.
   */
  note?: string | null;
  /** The box, which the drawer focuses when an Update leaves it open with the comment. */
  boxRef?: Ref<HTMLTextAreaElement>;
}

export function WorkItemComments({
  item,
  shown,
  connected,
  draft,
  onDraftChange,
  note = null,
  boxRef,
}: WorkItemCommentsProps) {
  const styles = useStyles();
  const headingId = useId();
  const noteId = useId();
  const queryClient = useQueryClient();
  const path = { customer_id: item.customerId, item_id: item.id };
  const thread = useQuery({
    queryKey: commentsKey(item),
    queryFn: ({ signal }) => api.get(COMMENTS_ROUTE, { path, signal }),
  });
  const post = useMutation({
    mutationFn: (text: string) => api.post(COMMENTS_ROUTE, { path, body: { text } }),
  });
  const posting = post.isPending;
  const empty = draft.trim() === "";

  if (!shown) return null;

  const send = () => {
    if (empty || posting || !connected) return;
    post.mutate(draft.trim(), {
      onSuccess: (comment) => {
        const key = commentsKey(item);
        if (queryClient.getQueryState(key)?.status === "success") {
          queryClient.setQueryData<WorkItemComment[]>(key, (before) => [
            comment,
            ...(before ?? []),
          ]);
        } else {
          void queryClient.invalidateQueries({ queryKey: key });
        }
        onDraftChange("");
        notify(COMMENT_ADDED, "success");
      },
      // A signed-out tab says so in its banner.
      onError: (failure) => {
        if (failure instanceof SignedOutError) return;
        notify(`${ADD_COMMENT_ERROR}: ${errorMessage(failure)}`, "error");
      },
    });
  };

  let body;
  if (!thread.isFetchedAfterMount) {
    body = <Spinner size="tiny" labelPosition="after" label={LOADING_COMMENTS} />;
  } else if (thread.isError) {
    body = (
      <p className={styles.failed}>
        {LOAD_COMMENTS_ERROR}: {errorMessage(thread.error)}
      </p>
    );
  } else if (!thread.data || thread.data.length === 0) {
    body = <p className={styles.state}>{NO_COMMENTS}</p>;
  } else {
    body = (
      <Suspense fallback={<Spinner size="tiny" labelPosition="after" label={LOADING_COMMENTS} />}>
        <ul className={styles.thread}>
          {/* Keyed from the oldest, so a comment posted at the top leaves the others be. */}
          {thread.data.map((comment, index, all) => (
            <li key={`${comment.created ?? ""}|${all.length - index}`} className={styles.comment}>
              <div className={styles.who}>{commentLine(comment)}</div>
              <Markdown under={HEADING_LEVEL} className={styles.text}>
                {comment.text}
              </Markdown>
            </li>
          ))}
        </ul>
      </Suspense>
    );
  }

  return (
    <section className={styles.section} aria-labelledby={headingId}>
      <h3 id={headingId} className={styles.heading}>
        {COMMENTS}
      </h3>
      <div className={styles.add}>
        <Textarea
          ref={boxRef}
          aria-label={ADD_COMMENT}
          aria-describedby={note ? noteId : undefined}
          placeholder={ADD_COMMENT_PLACEHOLDER}
          value={draft}
          resize="vertical"
          disabled={!connected}
          readOnly={posting}
          className={styles.box}
          textarea={{ className: styles.boxText }}
          onChange={(_, data) => onDraftChange(data.value)}
        />
        <Button
          icon={posting ? <Spinner size="extra-tiny" /> : <SendIcon />}
          disabled={!connected || empty || posting}
          onClick={send}
        >
          {SEND}
        </Button>
      </div>
      {note && (
        <span id={noteId} className={styles.unsent}>
          {note}
        </span>
      )}
      <span className={styles.note}>{POSTED_APART}</span>
      {body}
    </section>
  );
}
