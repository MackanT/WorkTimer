/**
 * The drawer every form opens in (spec next-ui-build-2 C9, decision 30; the
 * mockup's Drawer mode): Fluent's OverlayDrawer from the right, 440 px wide
 * (480 px for the customer form and Manage entries, 640 px for a work item's
 * update drawer, spec next-ui-build-7 D13, and for the add work-item form,
 * AddWorkItemForm.tsx, spec next-ui-build-8 D11), full screen on a phone; the
 * page behind it dimmed lightly and not clickable.
 *
 * A header with the title, a sub-line with the customer's dot (none without a
 * colour) and ✕, and a back arrow when the form was opened from another; a
 * form can put a line above the title (`eyebrow`: a work item's priority,
 * id, type and customer, or the add form's "NEW WORK ITEM · <TYPE>" with the
 * customer's badge) and one under it (`actions`: its Open in
 * <tracker>). A body that scrolls; a footer with the form's buttons. A
 * question the form asks (a confirmation) shows in the footer in their
 * place, under a line in the accent, with its text and two buttons, so
 * nothing stacks.
 *
 * It opens with the cursor in the body's first field (decision 44), so a name
 * can be typed at once: Fluent's dialog puts it on the drawer's first control
 * (the back arrow or ✕), and the drawer moves it on from there. A first field
 * that is not there yet or still disabled (a form loading its item) gets it
 * once it can take it, unless the cursor has moved on meanwhile. A drawer
 * without a field keeps Fluent's. At phone width (decision 49, Q19) the focus
 * stays on the drawer's own back arrow or ✕, in no field, so a phone's
 * keyboard stays down until a field is tapped; the forms therefore leave
 * `autoFocus` to the drawer. (Not on the drawer's surface itself: focused
 * there, Fluent's focus manager marks the whole drawer aria-hidden.)
 *
 * ✕, Esc and a click beside the drawer close it at once while nothing
 * changed. With changes they ask "Discard your changes?" in the footer (Keep
 * editing / Discard), or the form's own words for it (`discard`: the update
 * and add work-item forms' "Discard unsaved changes?"); the back arrow asks
 * the same before it goes back. While the form saves (busy) the drawer stays
 * open.
 *
 * One question at a time (spec next-ui-build-8, ticket 28): while one shows
 * in the footer, the drawer's discard question or the form's own (a
 * `confirmation`, such as the tag drawer's or the add form's Cancel asking
 * "Discard unsaved changes?"), Esc answers it as its cancel button does (not
 * while it runs), and ✕, a click beside the drawer and the back arrow ask
 * nothing more, so one Keep editing always gets back to the form. A question
 * the form asks while the drawer's shows (from a button in its body) takes
 * its place.
 */
import {
  Button,
  DrawerBody,
  DrawerFooter,
  DrawerHeader,
  DrawerHeaderTitle,
  makeStyles,
  mergeClasses,
  OverlayDrawer,
  tokens,
} from "@fluentui/react-components";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { slate } from "../theme";

export const DISCARD_TITLE = "Discard your changes?";
export const KEEP_EDITING = "Keep editing";
export const DISCARD = "Discard";

/**
 * The drawer's width on a desktop, in px: 480 for the customer form and Manage
 * entries, 640 for a work item's update drawer.
 */
export type DrawerWidth = 440 | 480 | 640;

/** What closing with changes asks, in a form's own words. */
export interface DiscardWords {
  title: string;
  /** A line under the title. */
  text?: string;
}

/** A question in the footer, in place of the form's buttons. */
export interface Confirmation {
  title: string;
  /** What confirming does, under the title. */
  children?: ReactNode;
  confirmLabel: string;
  /** "Cancel" unless the question has a word of its own. */
  cancelLabel?: string;
  /** The confirm button is red (a delete, a discard); else the primary, in the accent. */
  danger?: boolean;
  /** Its action runs: both buttons wait. */
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

const useStyles = makeStyles({
  drawer: {
    maxWidth: "100vw",
    borderLeft: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    boxShadow: "-16px 0 40px rgba(0, 0, 0, 0.45)",
  },
  phone: { borderLeft: "none" },
  backdrop: { backgroundColor: "rgba(2, 6, 23, 0.35)" },
  header: {
    padding: "14px 12px 12px 20px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  headerBack: { paddingLeft: "8px" },
  headerRow: {
    display: "flex",
    alignItems: "flex-start",
    gap: "4px",
    width: "100%",
  },
  back: { transform: "rotate(180deg)" },
  titles: { flexGrow: 1, minWidth: 0 },
  // A form's line above the title, as tall as ✕ beside it, and its buttons under it.
  eyebrow: {
    minWidth: 0,
    minHeight: "32px",
    marginBottom: "4px",
    display: "flex",
    alignItems: "center",
  },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    gap: tokens.spacingHorizontalS,
    marginTop: "10px",
  },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeBase500,
    lineHeight: tokens.lineHeightBase500,
    fontWeight: tokens.fontWeightSemibold,
  },
  sub: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  dot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: "50%",
  },
  subText: {
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    padding: "16px 20px 20px",
  },
  footer: {
    display: "block",
    padding: "12px 20px",
    borderTop: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  asking: {
    borderTopColor: tokens.colorBrandBackgroundPressed,
    backgroundColor: slate[900],
  },
  buttons: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: tokens.spacingHorizontalS,
  },
  question: {
    display: "flex",
    flexDirection: "column",
    gap: "10px",
  },
  questionTitle: {
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  questionText: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
  },
  danger: {
    backgroundColor: tokens.colorPaletteRedBackground3,
    color: tokens.colorNeutralForegroundOnBrand,
    ":hover": {
      backgroundColor: tokens.colorPaletteRedForeground1,
      color: tokens.colorNeutralForegroundOnBrand,
    },
    ":hover:active": {
      backgroundColor: tokens.colorPaletteRedForeground1,
      color: tokens.colorNeutralForegroundOnBrand,
    },
  },
});

export interface FormDrawerProps {
  title: string;
  /** Under the title: the customer, or "Project – Customer". */
  sub?: string;
  /** The customer's colour: a dot before the sub-line, none without one. */
  dot?: string | null;
  /** A line above the title, beside ✕ (a work item's priority, id, type and customer). */
  eyebrow?: ReactNode;
  /** Under the title and its sub-line (a work item's Open in <tracker>). */
  actions?: ReactNode;
  /** Its width on a desktop (440 px unless said); a phone's is the screen's. */
  width?: DrawerWidth;
  /** Something changed: closing asks "Discard your changes?" first. */
  dirty: boolean;
  /** The question closing with changes asks, in the form's words ("Discard your changes?"). */
  discard?: DiscardWords;
  /** The form saves: the drawer does not close meanwhile. */
  busy?: boolean;
  /** Closes it: ✕, Esc, a click beside it, Discard. */
  onClose: () => void;
  /** Opened from another form: a back arrow returns there. */
  onBack?: () => void;
  /** The back arrow's name, "Back" unless said. */
  backLabel?: string;
  /** The footer's buttons. */
  footer: ReactNode;
  /** A question the form asks, shown in the footer in place of its buttons. */
  confirmation?: Confirmation | null;
  children: ReactNode;
}

type Leaving = "close" | "back";

/** A form field: what takes the cursor when the drawer opens. */
const FIELD = 'input:not([type="hidden"]), textarea, select';

/**
 * Puts the cursor in the first field of `body` when the drawer opens. A
 * parent's effects run after its children's, so this runs after the one in
 * Fluent's dialog that focuses the drawer's first control. A first field not
 * there yet, or disabled, gets the cursor once it can take it, for as long as
 * the cursor stays where the dialog put it.
 *
 * Opened at phone width (`phone`, as it was on opening), it leaves the focus
 * on the drawer's own first control, where the dialog put it: no field, so a
 * phone's keyboard stays down (decision 49, Q19).
 */
function useFirstFieldFocus(body: RefObject<HTMLElement | null>, phone: boolean) {
  useEffect(() => {
    const root = body.current;
    if (!root || phone) return;
    const doc = root.ownerDocument;
    const focusField = () => {
      const field = root.querySelector<HTMLElement>(FIELD);
      if (!field || field.matches(":disabled")) return false;
      field.focus();
      return true;
    };
    const placed = doc.activeElement;
    if (focusField()) return;
    const observer = new MutationObserver(() => {
      const active = doc.activeElement;
      const movedOn = active !== placed && active !== doc.body;
      if (movedOn || focusField()) observer.disconnect();
    });
    observer.observe(root, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled"],
    });
    return () => observer.disconnect();
  }, [body, phone]);
}

export function FormDrawer({
  title,
  sub,
  dot,
  eyebrow,
  actions,
  width = 440,
  dirty,
  discard: discardWords,
  busy = false,
  onClose,
  onBack,
  backLabel = "Back",
  footer,
  confirmation,
  children,
}: FormDrawerProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  // The layout on opening decides where the focus goes; a later resize moves nothing.
  const [openedOnPhone] = useState(phone);
  const body = useRef<HTMLDivElement>(null);
  useFirstFieldFocus(body, openedOnPhone);
  // Leaving with changes: the discard question waits for an answer.
  const [leaving, setLeaving] = useState<Leaving | null>(null);
  // One question at a time: one the form asks meanwhile takes the discard question's place.
  if (leaving && confirmation) setLeaving(null);

  const leave = (how: Leaving) => (how === "back" && onBack ? onBack() : onClose());

  const discard: Confirmation | null = leaving && {
    title: discardWords?.title ?? DISCARD_TITLE,
    children: discardWords?.text,
    cancelLabel: KEEP_EDITING,
    confirmLabel: DISCARD,
    danger: true,
    onCancel: () => setLeaving(null),
    onConfirm: () => {
      setLeaving(null);
      leave(leaving);
    },
  };
  const question = confirmation ?? discard ?? null;

  // ✕, Esc, a click beside it or the back arrow; while a question waits, none asks another.
  const request = (how: Leaving) => {
    if (busy || question) return;
    if (dirty) setLeaving(how);
    else leave(how);
  };

  return (
    <OverlayDrawer
      open
      position="end"
      size={phone ? "full" : "small"}
      className={mergeClasses(styles.drawer, phone && styles.phone)}
      style={{ width: phone ? "100vw" : `${width}px` }}
      backdrop={{ className: styles.backdrop }}
      onOpenChange={(_, data) => {
        if (data.open) return;
        // Esc answers the question in the footer as its cancel button does (Keep editing).
        if (question) {
          if (data.type === "escapeKeyDown" && !question.busy) question.onCancel();
          return;
        }
        request("close");
      }}
    >
      <DrawerHeader className={mergeClasses(styles.header, onBack && styles.headerBack)}>
        <div className={styles.headerRow}>
          {onBack && (
            <Button
              appearance="subtle"
              icon={<Icon name="chevron" className={styles.back} />}
              aria-label={backLabel}
              title={backLabel}
              disabled={busy}
              onClick={() => request("back")}
            />
          )}
          <div className={styles.titles}>
            {eyebrow && <div className={styles.eyebrow}>{eyebrow}</div>}
            <DrawerHeaderTitle heading={{ className: styles.title }}>{title}</DrawerHeaderTitle>
            {sub && (
              <div className={styles.sub}>
                {dot && (
                  <span
                    className={styles.dot}
                    style={{ backgroundColor: dot }}
                    aria-hidden="true"
                    data-dot=""
                  />
                )}
                <span className={styles.subText} title={sub}>
                  {sub}
                </span>
              </div>
            )}
            {actions && <div className={styles.actions}>{actions}</div>}
          </div>
          <Button
            appearance="subtle"
            icon={<Icon name="close" />}
            aria-label="Close"
            title="Close"
            disabled={busy}
            onClick={() => request("close")}
          />
        </div>
      </DrawerHeader>
      <DrawerBody ref={body} className={styles.body}>
        {children}
      </DrawerBody>
      <DrawerFooter className={mergeClasses(styles.footer, question ? styles.asking : undefined)}>
        {question ? (
          <Question key={question.title} confirmation={question} />
        ) : (
          <div className={styles.buttons}>{footer}</div>
        )}
      </DrawerFooter>
    </OverlayDrawer>
  );
}

/**
 * A confirmation in the footer: its title, its text and its two buttons; Cancel focused. Once
 * answered, the cursor goes back where it was when it asked (the field Esc was pressed in, or
 * ✕) while that is still there and nothing else took it, so Esc reaches the drawer again.
 */
function Question({ confirmation }: { confirmation: Confirmation }) {
  const styles = useStyles();
  const titleId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = cancel.current;
    if (!button) return;
    const doc = button.ownerDocument;
    const before = doc.activeElement;
    button.focus();
    return () => {
      const active = doc.activeElement;
      if (active && active !== doc.body) return;
      if (before instanceof HTMLElement && before !== doc.body && before.isConnected) {
        before.focus();
      }
    };
  }, []);
  const { busy = false } = confirmation;
  return (
    <div role="alertdialog" aria-labelledby={titleId} className={styles.question}>
      <div id={titleId} className={styles.questionTitle}>
        {confirmation.title}
      </div>
      {confirmation.children && (
        <div className={styles.questionText}>{confirmation.children}</div>
      )}
      <div className={styles.buttons}>
        <Button ref={cancel} disabled={busy} onClick={confirmation.onCancel}>
          {confirmation.cancelLabel ?? "Cancel"}
        </Button>
        <Button
          appearance="primary"
          className={mergeClasses(confirmation.danger && styles.danger)}
          disabled={busy}
          onClick={confirmation.onConfirm}
        >
          {confirmation.confirmLabel}
        </Button>
      </div>
    </div>
  );
}
