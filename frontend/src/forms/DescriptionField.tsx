/**
 * A work item's description (spec next-ui-build-8 D14, ticket 10; moved out
 * of the update drawer, spec next-ui-build-7 D13): one field for the update
 * drawer (WorkItemForm.tsx) and the add form.
 *
 * - **Write / Preview:** a tablist named "Description", Write (a plain text
 *   box the panel's width, monospace) and Preview (shell/Markdown.tsx, as Help
 *   draws its docs, raw HTML left out, the tracker's images through the app's
 *   proxy; loaded when first shown, so react-markdown stays out of the pages
 *   that never preview), the arrows moving between the two. It may be empty:
 *   "No description." then.
 * - **Images** (`images`; none for a tracker without attachments: no button,
 *   a paste is the browser's and says nothing): "Insert image" beside the tabs
 *   opens the browser's file picker (PNG, JPEG, GIF, WebP or BMP, several at
 *   once), and an image pasted into the Write box is taken too, unless the
 *   paste carries text (a spreadsheet's or a document's cells come with a
 *   picture of them: D21 Q19). Then the text is pasted, and a notice under the
 *   box says the picture was left out and Insert image adds one; it goes with
 *   the next paste, Insert image or a refusal, which show their own message
 *   or none. Each image goes to POST /api/work-item-images
 *   (uploadImage.ts, D9: the customer, the item or a new item's project, and
 *   `stage` for a Jira add), one at a time in the order asked, "Uploading the
 *   image…" with a spinner meanwhile, and its URL goes into the text as
 *   `![image](<url>)` at the cursor, on a line of its own (a break before it
 *   unless the cursor starts a line, one after it unless the cursor ends one;
 *   at the end of the text while Preview shows), the cursor after it. Typing
 *   goes on while it uploads: the image goes where the cursor is when it
 *   comes. `onUploadingChange` tells the form, whose save waits, so no image
 *   is left out of what it sends. A refusal shows the API's message under
 *   the box (413 over 10 MB, also said without sending; 415 not an image; 409
 *   the tracker's or the connection's); before a customer is chosen, Insert
 *   image and a pasted image say "Pick a customer first" and send nothing.
 */
import {
  Button,
  createFocusOutlineStyle,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import {
  lazy,
  Suspense,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { errorMessage } from "../api/client";
import { SignedOutError } from "../api/session";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { slate } from "../theme";
import { uploadImage, type ImageUpload } from "./uploadImage";

export const DESCRIPTION = "Description";
export const DESCRIPTION_PLACEHOLDER = "Markdown: ## for a heading, - for a list, **bold**";
export const NO_DESCRIPTION = "No description.";
export const INSERT_IMAGE = "Insert image";
/** The file picker's name (it is never shown: Insert image opens it). */
export const CHOOSE_IMAGE = "The image to insert";
export const UPLOADING_IMAGE = "Uploading the image…";
export const PICK_A_CUSTOMER = "Pick a customer first";
export const PICTURE_LEFT_OUT =
  "Pasted the text. The picture that came with it was left out: Insert image adds one.";

/** What the file picker offers: the types the upload takes (http_safety.IMAGE_TYPES). */
const IMAGE_TYPES = "image/png,image/jpeg,image/gif,image/webp,image/bmp";

/** The description's ground (the mockup's), a step below the drawer's slate-900. */
const PREVIEW_GROUND = "#0b1222";

/** The drawer's title is an h2 (Fluent's DrawerHeaderTitle): the preview's # is an h3. */
const TITLE_HEADING_LEVEL = 2;

/** Where the field's images go: D9's query, the customer null until one is chosen. */
export interface ImageTarget extends Omit<ImageUpload, "customerId"> {
  /** The customer's key; null before one is chosen ("Pick a customer first"). */
  customerId: number | null;
}

/** The Markdown renderer, loaded with the first Preview (the build's `markdown` chunk). */
const Markdown = lazy(() => import("../shell/Markdown").then((m) => ({ default: m.Markdown })));

type DescriptionTab = "write" | "preview";

const DESCRIPTION_TABS: readonly { tab: DescriptionTab; label: string }[] = [
  { tab: "write", label: "Write" },
  { tab: "preview", label: "Preview" },
];

/** What the field says about its images: "Pick a customer first", a refusal, or the notice. */
interface Message {
  intent: "info" | "warning" | "error";
  text: string;
}

/** The notice after a paste of text and a picture: the text pasted, the picture left out. */
const LEFT_OUT: Message = { intent: "info", text: PICTURE_LEFT_OUT };

/**
 * `text` with `![image](<url>)` in place of [start, end), on a line of its
 * own, and where the cursor goes: after it.
 */
function withImage(text: string, start: number, end: number, url: string) {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  const trail = after === "" || after.startsWith("\n") ? "" : "\n";
  const inserted = `${lead}![image](${url})${trail}`;
  return { next: before + inserted + after, at: before.length + inserted.length };
}

/** What a paste carries: its images, and whether it carries text too (the text is then pasted). */
function pasted(data: DataTransfer | null): { files: File[]; text: boolean } {
  if (!data) return { files: [], text: false };
  return {
    files: Array.from(data.files ?? []).filter((file) => file.type.startsWith("image/")),
    text: data.getData("text/plain") !== "",
  };
}

const useStyles = makeStyles({
  description: {
    display: "flex",
    flexDirection: "column",
    gap: "6px",
  },
  // "Description", then Insert image and the tabs together at the right: at a
  // phone's width they go under it as one.
  head: {
    display: "flex",
    alignItems: "center",
    flexWrap: "wrap",
    gap: "8px",
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  controls: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    marginLeft: "auto",
  },
  // The mockup's: as tall as the tabs beside it.
  insert: {
    height: "28px",
    minWidth: 0,
    padding: "0 10px",
    fontSize: "13px",
  },
  // Write / Preview: two tabs in one outlined box, the one shown light on dark
  // text (the mockup's, as the Board's view toggle).
  tabs: {
    display: "flex",
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: tokens.borderRadiusMedium,
    overflow: "hidden",
  },
  tab: {
    height: "28px",
    padding: "0 12px",
    border: "none",
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: "13px",
    fontWeight: tokens.fontWeightSemibold,
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  tabShown: {
    backgroundColor: slate[100],
    color: slate[900],
    cursor: "default",
    ":hover": { backgroundColor: slate[100], color: slate[900] },
  },
  // The Write box spans the panel, as Preview does: Fluent's Textarea is
  // inline at its default width unless stretched, and no Field stretches this one.
  textareaRoot: { width: "100%" },
  textarea: {
    height: "200px",
    lineHeight: "20px",
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: "13px",
  },
  textareaPhone: { height: "180px" },
  preview: {
    minHeight: "120px",
    padding: "10px 12px",
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: PREVIEW_GROUND,
  },
  none: { margin: 0, color: slate[400] },
  uploading: { alignSelf: "flex-start" },
});

export interface DescriptionFieldProps {
  /** The text, as Markdown. */
  value: string;
  /** Read-only (not connected, or the form is saving): Preview still shows. */
  disabled: boolean;
  onChange: (value: string) => void;
  /** Where images go; null for a tracker without attachments: no Insert image, paste or notice. */
  images: ImageTarget | null;
  /** Told true when an upload starts and false when the last one has ended. */
  onUploadingChange?: (uploading: boolean) => void;
}

/** The description: Write (a text box) and Preview, Insert image and paste. */
export function DescriptionField({
  value,
  disabled,
  onChange,
  images,
  onUploadingChange,
}: DescriptionFieldProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const id = useId();
  const [shown, setShown] = useState<DescriptionTab>("write");
  const tabRefs = useRef<Partial<Record<DescriptionTab, HTMLButtonElement | null>>>({});
  const tabId = (tab: DescriptionTab) => `${id}-${tab}`;
  const panelId = `${id}-panel`;
  const box = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  // The uploads asked for and not ended; they run one at a time, in order.
  const pending = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  // An upload ends after later renders: it takes the text and the callbacks as they are then.
  const text = useRef(value);
  const callbacks = useRef({ onChange, onUploadingChange });
  // Where the cursor goes once the text with an image is drawn.
  const caret = useRef<number | null>(null);

  useLayoutEffect(() => {
    callbacks.current = { onChange, onUploadingChange };
  });
  useLayoutEffect(() => {
    text.current = value;
    const at = caret.current;
    caret.current = null;
    if (at !== null && box.current && box.current.value === value) {
      box.current.setSelectionRange(at, at);
    }
  }, [value]);

  // The arrows move between the two tabs, as a tablist's do.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next: DescriptionTab = shown === "write" ? "preview" : "write";
    setShown(next);
    tabRefs.current[next]?.focus();
  };

  /**
   * The image's URL into the text at the cursor as it is now: after the image
   * before it when that is not drawn yet, the end while Preview shows.
   */
  const insert = (url: string) => {
    const now = text.current;
    const written = box.current;
    const [start, end] =
      caret.current !== null
        ? [caret.current, caret.current]
        : written
          ? [Math.min(written.selectionStart, now.length), Math.min(written.selectionEnd, now.length)]
          : [now.length, now.length];
    const { next, at } = withImage(now, start, end, url);
    text.current = next;
    caret.current = at;
    callbacks.current.onChange(next);
  };

  const started = () => {
    pending.current += 1;
    if (pending.current > 1) return;
    setUploading(true);
    callbacks.current.onUploadingChange?.(true);
  };

  const ended = () => {
    pending.current -= 1;
    if (pending.current > 0) return;
    setUploading(false);
    callbacks.current.onUploadingChange?.(false);
  };

  /** Uploads `files` after those asked before, each into the text as it comes. */
  const take = (files: readonly File[]) => {
    if (!images || files.length === 0) return;
    const { customerId, ...where } = images;
    if (customerId === null) {
      setMessage({ intent: "warning", text: PICK_A_CUSTOMER });
      return;
    }
    setMessage(null);
    const target: ImageUpload = { customerId, ...where };
    started();
    queue.current = queue.current.then(async () => {
      try {
        for (const file of files) insert(await uploadImage(file, target));
      } catch (failure) {
        // A signed-out tab says so in its banner.
        if (!(failure instanceof SignedOutError)) {
          setMessage({ intent: "error", text: errorMessage(failure) });
        }
      } finally {
        ended();
      }
    });
  };

  /** The paste's notice goes; a refusal or "Pick a customer first" stays. */
  const dropNotice = () => setMessage((shown) => (shown === LEFT_OUT ? null : shown));

  const choose = () => {
    if (images?.customerId === null) {
      setMessage({ intent: "warning", text: PICK_A_CUSTOMER });
      return;
    }
    dropNotice();
    picker.current?.click();
  };

  const onChosen = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    // Emptied, so choosing the same image again is a change too.
    event.target.value = "";
    take(files);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!images) return;
    const { files, text } = pasted(event.clipboardData);
    if (files.length === 0) {
      // Text alone: the browser pastes it.
      dropNotice();
      return;
    }
    if (text) {
      // A spreadsheet's or a document's cells with a picture of them: the
      // browser pastes the text, and the picture is said to be left out.
      setMessage(LEFT_OUT);
      return;
    }
    event.preventDefault();
    take(files);
  };

  return (
    <div className={styles.description}>
      <div className={styles.head}>
        <span className={styles.label}>{DESCRIPTION}</span>
        <div className={styles.controls}>
          {images && (
            <Button
              size="small"
              className={styles.insert}
              icon={<Icon name="image" size={16} />}
              disabled={disabled}
              onClick={choose}
            >
              {INSERT_IMAGE}
            </Button>
          )}
          <div
            role="tablist"
            aria-label={DESCRIPTION}
            className={styles.tabs}
            onKeyDown={onKeyDown}
          >
            {DESCRIPTION_TABS.map(({ tab, label }) => {
              const selected = tab === shown;
              return (
                <button
                  key={tab}
                  ref={(button) => {
                    tabRefs.current[tab] = button;
                  }}
                  type="button"
                  role="tab"
                  id={tabId(tab)}
                  aria-selected={selected}
                  aria-controls={panelId}
                  tabIndex={selected ? 0 : -1}
                  className={mergeClasses(styles.tab, selected && styles.tabShown)}
                  onClick={() => setShown(tab)}
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {images && (
        <input
          ref={picker}
          type="file"
          accept={IMAGE_TYPES}
          multiple
          hidden
          aria-label={CHOOSE_IMAGE}
          onChange={onChosen}
        />
      )}
      <div role="tabpanel" id={panelId} aria-labelledby={tabId(shown)}>
        {shown === "write" ? (
          <Textarea
            ref={box}
            aria-label={DESCRIPTION}
            value={value}
            placeholder={DESCRIPTION_PLACEHOLDER}
            resize="vertical"
            disabled={disabled}
            className={styles.textareaRoot}
            textarea={{ className: mergeClasses(styles.textarea, phone && styles.textareaPhone) }}
            onChange={(_, data) => onChange(data.value)}
            onPaste={onPaste}
          />
        ) : (
          <div className={styles.preview} data-preview="">
            {value.trim() === "" ? (
              <p className={styles.none}>{NO_DESCRIPTION}</p>
            ) : (
              <Suspense fallback={<Spinner size="tiny" label="Loading the preview…" />}>
                <Markdown under={TITLE_HEADING_LEVEL}>{value}</Markdown>
              </Suspense>
            )}
          </div>
        )}
      </div>
      {uploading && <Spinner size="tiny" label={UPLOADING_IMAGE} className={styles.uploading} />}
      {message && (
        <MessageBar intent={message.intent}>
          <MessageBarBody>{message.text}</MessageBarBody>
        </MessageBar>
      )}
    </div>
  );
}
