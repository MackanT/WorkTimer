/**
 * Settings › Work items › Description templates (spec next-ui-build-8 D15,
 * D2, D10; decision 57's Q1, Q15; ticket 17; the mockup's "Build 8" card):
 * the text a new work item's description starts with, per level, as
 * NiceGUI's "Description templates" card keeps them. Both save through
 * src/work_item_settings.py, one level at a time, read fresh, so each app
 * shows what the other saved and two tabs saving different levels both keep
 * theirs. The add form reads them each time it opens (GET
 * /api/work-items/new), so nothing here has to tell it.
 *
 * The card is a region its h3 title names from the first render on, while
 * GET /api/settings/work-items/templates loads and when it cannot be had.
 *
 * - **Level** (the API's levels in its order: the connected projects'
 *   types, every tracker type's levels, then any other level with a template
 *   of the user's; the first at first, as NiceGUI's card). A level with an
 *   edit not saved says "(not saved)" after its name.
 * - **Template**, a monospace text box (no CodeMirror), the level's text as
 *   stored ("No template: a new item's description starts empty" where it
 *   has none), and under it the placeholders it fills in. Edits are kept per
 *   level while another level is shown, until saved or reset (or the page is
 *   left).
 * - **Save template** (PUT …/templates) makes the shown text that level's
 *   template, and that level's alone: another level's edit stays an edit.
 *   The toast says "<level> template saved. New work items use it.".
 *   Disabled while the text is the stored one (every character counts:
 *   it is Markdown).
 * - **Reset to the shipped one** asks first ("Reset the <level>
 *   template?"), then (POST …/templates/reset) drops the user's own, so the
 *   one WorkTimer ships applies (none for a level that ships none), and the
 *   level's edit goes. Disabled while the level shows the shipped text.
 *
 * A refusal (the user's file cannot be read) is an error toast for a save,
 * the edit kept, and a message in the dialog for a reset. The fields are
 * disabled while a save runs.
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
  makeStyles,
  MessageBar,
  MessageBarBody,
  Select,
  Spinner,
  Textarea,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";

type Templates = components["schemas"]["DescriptionTemplates"];
type Template = components["schemas"]["DescriptionTemplate"];

/** GET /api/settings/work-items/templates's query. */
const TEMPLATES_KEY = ["settings", "work-items", "templates"] as const;

export const TITLE = "Description templates";
export const INTRO = "The text a new work item's description starts with, per level.";
export const LEVEL = "Level";
export const TEMPLATE = "Template";
export const PLACEHOLDER = "No template: a new item's description starts empty";
export const HELP =
  "Fills in: {{today}}, {{source}} and {{contact}} (the add form keeps the line in step when " +
  "you change Source or Contact person). Applies to work items you add from now on.";
export const SAVE = "Save template";
export const RESET = "Reset to the shipped one";
/** After a level's name in Level's list while it has an edit not saved. */
export const NOT_SAVED = " (not saved)";
export const RESET_TEXT = "It goes back to the one WorkTimer ships with.";
export const RESET_CONFIRM = "Reset";
export const RESETTING = "Resetting…";
export const CANCEL = "Cancel";

/** The toast once a save is done: "Feature template saved. New work items use it.". */
function savedText(level: string): string {
  return `${level} template saved. New work items use it.`;
}

/** The reset's confirmation: "Reset the Feature template?". */
function resetTitle(level: string): string {
  return `Reset the ${level} template?`;
}

/** The toast once a reset is done: "Feature template reset.". */
function resetText(level: string): string {
  return `${level} template reset.`;
}

/** The templates with that level's as the API answered it. */
function withLevel(templates: Templates, answer: Template): Templates {
  return {
    ...templates,
    levels: templates.levels.map((one) => (one.level === answer.level ? answer : one)),
  };
}

/** Takes the API's answer for its level into the card's query. */
function takeAnswer(queryClient: QueryClient, answer: Template): void {
  queryClient.setQueryData<Templates>(TEMPLATES_KEY, (old) =>
    old ? withLevel(old, answer) : old,
  );
}

/** A failed save's toast; a signed-out tab's banner says it instead. */
function failed(error: unknown): void {
  if (error instanceof SignedOutError) return;
  notify(errorMessage(error), "error");
}

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "14px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  head: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
  spinner: { justifyContent: "flex-start" },
  // The mockup's 320 px; the card's whole width on a phone.
  level: { minWidth: 0, maxWidth: "320px" },
  control: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
  },
  // The box spans the card: Fluent's Textarea is inline at its default width unless stretched.
  textareaRoot: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
  },
  textarea: {
    height: "170px",
    lineHeight: "20px",
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: "13px",
  },
  help: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  footer: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "10px",
  },
  // The dialog: small and centred, inside the screen on a phone.
  surface: { maxWidth: "min(440px, calc(100vw - 32px))" },
  content: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalM,
  },
  dialogText: { margin: 0, color: tokens.colorNeutralForeground2 },
  danger: {
    backgroundColor: tokens.colorStatusDangerBackground3,
    color: tokens.colorNeutralForegroundStaticInverted,
    border: `${tokens.strokeWidthThin} solid transparent`,
    ":hover": {
      backgroundColor: tokens.colorStatusDangerBackground3Hover,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":hover:active": {
      backgroundColor: tokens.colorStatusDangerBackground3Pressed,
      color: tokens.colorNeutralForegroundStaticInverted,
    },
    ":disabled": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
    ":disabled:hover": {
      backgroundColor: tokens.colorNeutralBackgroundDisabled,
      color: tokens.colorNeutralForegroundDisabled,
    },
  },
});

export function TemplatesCard() {
  const styles = useStyles();
  const headingId = useId();
  const templates = useQuery({
    queryKey: TEMPLATES_KEY,
    queryFn: ({ signal }) => api.get("/api/settings/work-items/templates", { signal }),
  });

  let body;
  if (templates.isPending) {
    body = <Spinner size="small" label="Loading…" className={styles.spinner} />;
  } else if (!templates.data) {
    // A signed-out tab's banner says it instead.
    body =
      templates.error instanceof SignedOutError ? null : (
        <MessageBar intent="error">
          <MessageBarBody>{errorMessage(templates.error)}</MessageBarBody>
        </MessageBar>
      );
  } else {
    body = <TemplatesForm levels={templates.data.levels} />;
  }

  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <div className={styles.head}>
        <h3 id={headingId} className={styles.heading}>
          {TITLE}
        </h3>
        <p className={styles.text}>{INTRO}</p>
      </div>
      {body}
    </section>
  );
}

/** Level, the text box and its help, Save template and Reset to the shipped one. */
function TemplatesForm({ levels }: { levels: Template[] }) {
  const styles = useStyles();
  const queryClient = useQueryClient();
  const [levelName, setLevelName] = useState(levels[0]?.level ?? "");
  // The edits not saved, by level: kept while another level shows.
  // A Map: a level is any name ("constructor" included), never an object's key.
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [resetting, setResetting] = useState<string | null>(null);

  const editDraft = (level: string, text: string) =>
    setDrafts((old) => new Map(old).set(level, text));
  const dropDraft = (level: string) =>
    setDrafts((old) => {
      const rest = new Map(old);
      rest.delete(level);
      return rest;
    });
  const textOf = (one: Template) => drafts.get(one.level) ?? one.text;
  const isChanged = (one: Template) => textOf(one) !== one.text;

  const save = useMutation({
    mutationFn: (body: { level: string; text: string }) =>
      api.put("/api/settings/work-items/templates", { body }),
    // An answer on its way from before the save must not show the old text after it.
    onMutate: () => queryClient.cancelQueries({ queryKey: TEMPLATES_KEY }),
    onSuccess: (answer, { level }) => {
      takeAnswer(queryClient, answer);
      dropDraft(level);
      notify(savedText(level), "success");
    },
    onError: failed,
  });
  const busy = save.isPending;

  // One gone meanwhile (a refetch): the first level.
  const template = levels.find((one) => one.level === levelName) ?? levels[0];
  if (!template) return null;
  const text = textOf(template);
  const changed = isChanged(template);
  // The shipped text, shown and stored: a reset would change nothing.
  const shipped = template.shipped && !changed;

  const onSave = () => {
    if (!changed || busy) return;
    save.mutate({ level: template.level, text });
  };

  return (
    <>
      <Field className={styles.level} label={{ children: LEVEL, weight: "semibold" }}>
        <Select
          className={styles.control}
          value={template.level}
          disabled={busy}
          onChange={(_, data) => setLevelName(data.value)}
        >
          {levels.map((one) => (
            <option key={one.level} value={one.level}>
              {isChanged(one) ? `${one.level}${NOT_SAVED}` : one.level}
            </option>
          ))}
        </Select>
      </Field>
      <Field hint={{ children: HELP, className: styles.help }}>
        <Textarea
          aria-label={TEMPLATE}
          value={text}
          placeholder={PLACEHOLDER}
          resize="vertical"
          disabled={busy}
          className={styles.textareaRoot}
          textarea={{ className: styles.textarea, spellCheck: false }}
          onChange={(_, data) => editDraft(template.level, data.value)}
        />
      </Field>
      <div className={styles.footer}>
        <Button appearance="primary" disabled={!changed || busy} onClick={onSave}>
          {SAVE}
        </Button>
        <Button disabled={shipped || busy} onClick={() => setResetting(template.level)}>
          {RESET}
        </Button>
      </div>
      {resetting !== null && (
        <ResetDialog
          level={resetting}
          onReset={() => dropDraft(resetting)}
          onClose={() => setResetting(null)}
        />
      )}
    </>
  );
}

interface ResetDialogProps {
  level: string;
  /** The level is reset: its edit goes. */
  onReset: () => void;
  /** The dialog closes: after the reset, or on Cancel. */
  onClose: () => void;
}

/** Reset's confirmation, in the mockup's words: Cancel and Reset. */
function ResetDialog({ level, onReset, onClose }: ResetDialogProps) {
  const styles = useStyles();
  const textId = useId();
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const reset = useMutation({
    mutationFn: () => api.post("/api/settings/work-items/templates/reset", { body: { level } }),
    onMutate: () => queryClient.cancelQueries({ queryKey: TEMPLATES_KEY }),
    onSuccess: (answer) => {
      takeAnswer(queryClient, answer);
      onReset();
      notify(resetText(level), "success");
      onClose();
    },
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (failure instanceof SignedOutError) return;
      setError(errorMessage(failure));
    },
  });
  const busy = reset.isPending;

  return (
    // Not on a click outside it; Escape is Cancel, except while it resets.
    <Dialog
      modalType="alert"
      open
      onOpenChange={(_, data) => {
        if (!data.open && !busy) onClose();
      }}
    >
      <DialogSurface className={styles.surface} aria-describedby={textId}>
        <DialogBody>
          <DialogTitle>{resetTitle(level)}</DialogTitle>
          <DialogContent className={styles.content}>
            <p id={textId} className={styles.dialogText}>
              {RESET_TEXT}
            </p>
            {error && (
              <MessageBar intent="error">
                <MessageBarBody>{error}</MessageBarBody>
              </MessageBar>
            )}
          </DialogContent>
          <DialogActions>
            <Button disabled={busy} onClick={onClose}>
              {CANCEL}
            </Button>
            <Button
              className={styles.danger}
              disabled={busy}
              onClick={() => {
                setError(null);
                reset.mutate();
              }}
            >
              {busy ? RESETTING : RESET_CONFIRM}
            </Button>
          </DialogActions>
        </DialogBody>
      </DialogSurface>
    </Dialog>
  );
}
