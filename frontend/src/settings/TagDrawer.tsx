/**
 * The tag drawer of Settings › Tags (spec next-ui-build-8 D16; decision 57's
 * Q15, Q18; ticket 19; the mockup's tag drawer, Settings.dc.html 215–235 and
 * 418–436), Add tag and a tag's edit in one, in the forms' FormDrawer (440 px,
 * the whole screen on a phone), titled "Add a tag" or "Edit <name>":
 *
 * - **Name**, required and unique, case aside, among the user's tags (the
 *   section's list): another tag's name says "A tag named 'x' already
 *   exists.", as the server's refusal does, and one holding ";" says "A tag
 *   can't contain ;" (Azure DevOps separates its tags with it). Spaces
 *   around it count as nothing; 255 characters at most (models.TagName).
 * - **Icon**, the fixed set of shell/tagIcons.ts, in its order, each a button
 *   with its line icon, named by its label ("Clipboard" for assignment). A
 *   tag saved with a name outside the set (one typed in NiceGUI's
 *   "Custom...") shows as the plain tag with none of the set pressed, and
 *   keeps that name until another icon is picked; a tag with none shows as
 *   the plain tag (Tag pressed) and keeps none.
 * - **Colour**: the customer form's eight swatches and a custom colour (its
 *   colour group, copied: a tag always has a colour, so no None), named
 *   after the label as the customer form does ("Colour · Sky", or the
 *   colour's code). A new tag starts with the flag in Sky (the mockup's).
 * - **On a work item**: the live preview, the add form's tag chip with this
 *   icon in this colour and the name ("Tag name" until one is typed).
 *
 * Save is enabled once the name is valid and something changed (spaces
 * around the name are no change). Adding posts the tag (POST
 * /api/settings/tags) after the others; an edit puts it in its place (PUT,
 * `original` being its name when the drawer opened, a rename included), with
 * only what was changed: an icon or colour left out keeps the tag's own,
 * so one the server stores that the app can't send (a colour not #rrggbb, an
 * icon of NiceGUI's) stays, and so does another tab's change to it. Each
 * answers the tags as they are after it, which `onSaved` gets; the toast
 * says "Tag <name> saved", or "Renamed <old> to <new>". Before it is sent,
 * `beforeSave` stops a read of the tags on its way (the section's), so that
 * read can never put back the tags from before the save. A refusal (another
 * tab took the name meanwhile, an unreadable settings file) keeps the drawer
 * open with the server's message.
 *
 * While nothing is changed, Cancel, ✕, Esc and a click beside it close the
 * drawer; with changes they ask "Discard unsaved changes?" ("The tag isn't
 * saved.", Keep editing / Discard; spec D21 Q22), and while a save runs it
 * stays open.
 *
 * TagIconName and TagColourChip draw a tag's icon and colour for the tags'
 * list (TagsSection.tsx), from the helpers here.
 */
import {
  Button,
  Field,
  Input,
  makeStyles,
  mergeClasses,
  MessageBar,
  MessageBarBody,
  tokens,
} from "@fluentui/react-components";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { DISCARD, FormDrawer, KEEP_EDITING, type Confirmation } from "../forms/FormDrawer";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { knownTagIcon, PLAIN_TAG_ICON, TAG_ICONS, tagIcon } from "../shell/tagIcons";
import { slate } from "../theme";

export type Tag = components["schemas"]["Tag"];

export const ADD_TITLE = "Add a tag";
export const NAME_PLACEHOLDER = "For example Customer request";
export const HOLDS_SEPARATOR = "A tag can't contain ;";
export const PREVIEW_LABEL = "On a work item";
export const PREVIEW_PLACEHOLDER = "Tag name";
export const DISCARD_TITLE = "Discard unsaved changes?";
export const DISCARD_TEXT = "The tag isn't saved.";

/** A new tag starts with these (the mockup's): the flag, in Sky. */
export const NEW_ICON = "flag";
export const NEW_COLOUR = "#38bdf8";

/** The longest name a tag takes (models.MAX_FIELD_CHARS). */
const MAX_NAME_CHARS = 255;

/** The eight colours to pick from: the customer form's (CustomerForm.tsx), copied. */
const SWATCHES: readonly { color: string; name: string }[] = [
  { color: "#38bdf8", name: "Sky" },
  { color: "#a78bfa", name: "Violet" },
  { color: "#2dd4bf", name: "Teal" },
  { color: "#fb7185", name: "Rose" },
  { color: "#a3e635", name: "Lime" },
  { color: "#fbbf24", name: "Amber" },
  { color: "#fb923c", name: "Orange" },
  { color: "#e879f9", name: "Orchid" },
];

/** The custom colour picker starts here while the colour is not one it can show. */
const CUSTOM_START = "#fbbf24";

const HEX = /^#[0-9a-f]{6}$/i;

/** A name another tag has, case aside: the server's refusal, word for word. */
function takenText(name: string): string {
  return `A tag named '${name}' already exists.`;
}

/** The note under the icons for a tag whose icon is outside the set. */
function unknownIconText(icon: string): string {
  return `Its icon, ${icon}, shows as the plain tag here and is kept until you pick another.`;
}

/** The toast once saved. */
function savedText(original: string | undefined, name: string): string {
  return original !== undefined && original !== name
    ? `Renamed ${original} to ${name}`
    : `Tag ${name} saved`;
}

/** What a tag's icon is called: its label in the set, the stored name outside it, else Tag. */
function iconText(icon: string | null | undefined): string {
  if (!icon) return knownTagIcon(PLAIN_TAG_ICON)?.label ?? PLAIN_TAG_ICON;
  return knownTagIcon(icon)?.label ?? icon;
}

/** What a tag's colour is called: its swatch's name, else the colour as stored. */
function colourText(color: string): string {
  return SWATCHES.find((swatch) => swatch.color === color.toLowerCase())?.name ?? color;
}

/** The colour to draw a tag in: its own when it is a colour code, else slate. */
function shownColour(color: string): string {
  return HEX.test(color) ? color : slate[400];
}

/** Slate-900 on a light colour, white on a dark one, so a chip's text stays readable. */
function inkOn(color: string): string {
  const hex = shownColour(color).slice(1);
  const [r, g, b] = [0, 2, 4].map((at) => {
    const channel = parseInt(hex.slice(at, at + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18 ? slate[900] : "#ffffff";
}

/** What the drawer holds. */
interface Values {
  name: string;
  /** The icon's Material name; null for none (the plain tag). */
  icon: string | null;
  color: string;
}

type Save =
  | { kind: "add"; body: components["schemas"]["AddTag"] }
  | { kind: "edit"; body: components["schemas"]["EditTag"] };

const useStyles = makeStyles({
  form: {
    display: "flex",
    flexDirection: "column",
    gap: "18px",
  },
  group: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  label: { fontWeight: tokens.fontWeightSemibold },
  labelName: {
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground3,
  },
  icons: {
    display: "flex",
    flexWrap: "wrap",
    gap: "8px",
  },
  iconButton: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    boxSizing: "border-box",
    width: "44px",
    height: "44px",
    padding: 0,
    border: `${tokens.strokeWidthThin} solid ${slate[600]}`,
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground1,
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ":disabled": {
      color: tokens.colorNeutralForegroundDisabled,
      cursor: "not-allowed",
      ":hover": { backgroundColor: "transparent" },
    },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
    },
  },
  // Picked: the accent round it and its icon, on a lighter ground (the mockup's).
  iconPicked: {
    borderTopColor: tokens.colorBrandStroke1,
    borderRightColor: tokens.colorBrandStroke1,
    borderBottomColor: tokens.colorBrandStroke1,
    borderLeftColor: tokens.colorBrandStroke1,
    backgroundColor: tokens.colorSubtleBackgroundSelected,
    color: tokens.colorBrandForeground1,
  },
  note: {
    margin: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  // The colour group: the customer form's, copied.
  swatches: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "8px",
  },
  swatch: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    width: "30px",
    height: "30px",
    padding: 0,
    borderRadius: "50%",
    border: "2px solid transparent",
    boxShadow: `inset 0 0 0 2px ${tokens.colorNeutralBackground1}`,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground3,
    cursor: "pointer",
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "2px",
    },
  },
  picked: {
    borderTopColor: tokens.colorNeutralForeground1,
    borderRightColor: tokens.colorNeutralForeground1,
    borderBottomColor: tokens.colorNeutralForeground1,
    borderLeftColor: tokens.colorNeutralForeground1,
  },
  plain: { boxShadow: `inset 0 0 0 1px ${tokens.colorNeutralStroke1}` },
  customInput: {
    position: "absolute",
    inset: 0,
    width: "100%",
    height: "100%",
    margin: 0,
    padding: 0,
    border: "none",
    opacity: 0,
    cursor: "pointer",
  },
  // The preview: the add form's pressed tag chip.
  previewLabel: {
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.04em",
    textTransform: "uppercase",
    color: tokens.colorNeutralForeground3,
  },
  chip: {
    alignSelf: "flex-start",
    display: "inline-flex",
    alignItems: "center",
    gap: "6px",
    maxWidth: "100%",
    height: "28px",
    boxSizing: "border-box",
    padding: "0 10px",
    border: `${tokens.strokeWidthThin} solid`,
    borderRadius: "14px",
    backgroundColor: "rgba(148, 163, 184, 0.18)",
    color: tokens.colorNeutralForeground1,
    fontSize: "13px",
    fontWeight: tokens.fontWeightSemibold,
  },
  chipIcon: { display: "inline-flex", flexShrink: 0 },
  chipText: {
    minWidth: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },
  placeholder: {
    fontWeight: tokens.fontWeightRegular,
    color: tokens.colorNeutralForeground3,
  },
  // The tags' list (TagsSection.tsx): a tag's icon with its name, and its colour's chip.
  iconName: {
    display: "inline-flex",
    alignItems: "center",
    gap: "8px",
    color: slate[300],
  },
  iconGlyph: { flexShrink: 0 },
  colourChip: {
    display: "inline-flex",
    alignItems: "center",
    height: "22px",
    padding: "0 10px",
    borderRadius: "11px",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    whiteSpace: "nowrap",
  },
});

export interface TagDrawerProps {
  /** The tag to edit; none to add one. */
  tag?: Tag;
  /** The user's tags as the section shows them: the names a new one may not take. */
  tags: readonly Tag[];
  /**
   * A save starts: a read of the tags on its way is stopped (its answer would put back the tags
   * from before the save). The save is sent once it resolves.
   */
  beforeSave: () => Promise<unknown>;
  /** Saved: the tags as the server answers them after it. */
  onSaved: (tags: Tag[]) => void;
  /** Closes it: after a save, Cancel, ✕, Esc, a click beside it, Discard. */
  onClose: () => void;
}

export function TagDrawer({ tag, tags, beforeSave, onSaved, onClose }: TagDrawerProps) {
  const styles = useStyles();
  const formId = useId();
  const iconLabelId = useId();
  const colourLabelId = useId();
  const previewId = useId();
  const [start] = useState<Values>(() =>
    tag
      ? { name: tag.name, icon: tag.icon, color: tag.color }
      : { name: "", icon: NEW_ICON, color: NEW_COLOUR },
  );
  const [values, setValues] = useState<Values>(start);
  const [error, setError] = useState<string | null>(null);
  // Cancel with changes: "Discard unsaved changes?" waits for an answer.
  const [asking, setAsking] = useState(false);
  const edit = (changes: Partial<Values>) => setValues((now) => ({ ...now, ...changes }));

  const save = useMutation({
    mutationFn: (request: Save) =>
      request.kind === "add"
        ? api.post("/api/settings/tags", { body: request.body })
        : api.put("/api/settings/tags", { body: request.body }),
    onMutate: () => beforeSave(),
    onSuccess: (answer, request) => {
      notify(savedText(tag?.name, request.body.name), "success");
      onSaved(answer);
      onClose();
    },
    // A signed-out tab says so in its banner.
    onError: (failure) =>
      setError(failure instanceof SignedOutError ? null : errorMessage(failure)),
  });
  const busy = save.isPending;

  const name = values.name.trim();
  const iconChanged = values.icon !== start.icon;
  const colourChanged = values.color.toLowerCase() !== start.color.toLowerCase();
  const changed = name !== start.name || iconChanged || colourChanged;
  const dirty = values.name !== start.name || iconChanged || colourChanged;
  const folded = name.toLowerCase();
  const taken =
    name !== "" &&
    tags.some((other) => other.name !== tag?.name && other.name.toLowerCase() === folded);
  const problem = name.includes(";") ? HOLDS_SEPARATOR : taken ? takenText(name) : null;
  const canSave = name !== "" && problem === null && changed && !busy;

  const submit = () => {
    if (!canSave) return;
    setError(null);
    if (!tag) {
      save.mutate({ kind: "add", body: { name, icon: values.icon, color: values.color } });
      return;
    }
    // Only what was changed: left out (null), the tag keeps its own.
    save.mutate({
      kind: "edit",
      body: {
        original: tag.name,
        name,
        icon: iconChanged ? values.icon : null,
        color: colourChanged ? values.color : null,
      },
    });
  };

  // Cancel asks as ✕, Esc and a click beside it do (FormDrawer's), in the same words.
  const cancel = () => (dirty ? setAsking(true) : onClose());
  const confirmation: Confirmation | null = asking
    ? {
        title: DISCARD_TITLE,
        children: DISCARD_TEXT,
        cancelLabel: KEEP_EDITING,
        confirmLabel: DISCARD,
        danger: true,
        onCancel: () => setAsking(false),
        onConfirm: onClose,
      }
    : null;

  // A name outside the set: shown as the plain tag, none of the set pressed, kept until a pick.
  const known = knownTagIcon(values.icon);
  const pressed = known?.name ?? (values.icon ? undefined : PLAIN_TAG_ICON);
  const swatch = SWATCHES.find((one) => one.color === values.color.toLowerCase());
  const custom = !swatch;
  const colour = shownColour(values.color);

  return (
    <FormDrawer
      title={tag ? `Edit ${tag.name}` : ADD_TITLE}
      width={440}
      dirty={dirty}
      discard={{ title: DISCARD_TITLE, text: DISCARD_TEXT }}
      busy={busy}
      onClose={onClose}
      confirmation={confirmation}
      footer={
        <>
          <Button disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          <Button appearance="primary" type="submit" form={formId} disabled={!canSave}>
            Save
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <Field
          label="Name"
          required
          validationState={problem ? "error" : "none"}
          validationMessage={problem}
        >
          <Input
            value={values.name}
            placeholder={NAME_PLACEHOLDER}
            maxLength={MAX_NAME_CHARS}
            disabled={busy}
            onChange={(_, data) => edit({ name: data.value })}
          />
        </Field>

        <div role="group" aria-labelledby={iconLabelId} className={styles.group}>
          <span className={styles.label}>
            <span id={iconLabelId}>Icon</span>{" "}
            <span className={styles.labelName}>· {iconText(values.icon)}</span>
          </span>
          <div className={styles.icons}>
            {TAG_ICONS.map((option) => (
              <button
                key={option.name}
                type="button"
                className={mergeClasses(
                  styles.iconButton,
                  pressed === option.name && styles.iconPicked,
                )}
                aria-label={option.label}
                aria-pressed={pressed === option.name}
                title={option.label}
                disabled={busy}
                onClick={() => {
                  if (pressed !== option.name) edit({ icon: option.name });
                }}
              >
                <Icon name={option.icon} size={20} />
              </button>
            ))}
          </div>
          {values.icon && !known && <p className={styles.note}>{unknownIconText(values.icon)}</p>}
        </div>

        <div role="group" aria-labelledby={colourLabelId} className={styles.group}>
          <span className={styles.label}>
            <span id={colourLabelId}>Colour</span>{" "}
            <span className={styles.labelName}>· {colourText(values.color)}</span>
          </span>
          <div className={styles.swatches}>
            {SWATCHES.map((one) => (
              <button
                key={one.color}
                type="button"
                className={mergeClasses(styles.swatch, swatch === one && styles.picked)}
                style={{ backgroundColor: one.color }}
                aria-label={one.name}
                aria-pressed={swatch === one}
                title={one.name}
                disabled={busy}
                onClick={() => edit({ color: one.color })}
              />
            ))}
            <label
              className={mergeClasses(styles.swatch, styles.plain, custom && styles.picked)}
              style={custom ? { backgroundColor: colour } : undefined}
              title="Custom colour"
            >
              {!custom && <Icon name="plus" size={16} strokeWidth={2} />}
              <input
                type="color"
                className={styles.customInput}
                aria-label="Custom colour"
                value={HEX.test(values.color) ? values.color.toLowerCase() : CUSTOM_START}
                disabled={busy}
                onChange={(event) => edit({ color: event.target.value.toLowerCase() })}
              />
            </label>
          </div>
        </div>

        <div role="group" aria-labelledby={previewId} className={styles.group}>
          <span id={previewId} className={styles.previewLabel}>
            {PREVIEW_LABEL}
          </span>
          <span className={styles.chip} style={{ borderColor: colour }} data-preview="">
            <span className={styles.chipIcon} style={{ color: colour }} data-tag-colour="">
              <Icon name={tagIcon(values.icon)} size={16} />
            </span>
            <span className={mergeClasses(styles.chipText, name === "" && styles.placeholder)}>
              {name || PREVIEW_PLACEHOLDER}
            </span>
          </span>
        </div>

        {error && (
          <MessageBar intent="error">
            <MessageBarBody>{error}</MessageBarBody>
          </MessageBar>
        )}
      </form>
    </FormDrawer>
  );
}

/**
 * A tag's icon and what it is called, as the tags' list shows them (the set's
 * label; a name outside it as stored, drawn as the plain tag; none: Tag).
 */
export function TagIconName({ icon }: { icon: string | null }) {
  const styles = useStyles();
  return (
    <span className={styles.iconName}>
      <Icon name={tagIcon(icon)} size={18} className={styles.iconGlyph} />
      {iconText(icon)}
    </span>
  );
}

/** A tag's colour as the tags' list shows it: a chip in it, named by its swatch or its code. */
export function TagColourChip({ color }: { color: string }) {
  const styles = useStyles();
  return (
    <span
      className={styles.colourChip}
      style={{ backgroundColor: shownColour(color), color: inkOn(color) }}
      data-tag-colour=""
    >
      {colourText(color)}
    </span>
  );
}
