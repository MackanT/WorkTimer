/**
 * The tags' icons (spec next-ui-build-8 D16). A tag is saved with a Material
 * icon name (devops_tags.yml's `icon`, as NiceGUI's settings and add dialog
 * show it with Quasar's icon font), and the new app draws that name with its
 * own line icon (shell/icons.tsx):
 *
 * - **The fixed set** (TAG_ICONS), in the order the Tags drawer offers them:
 *   bug_report, star, assignment, edit, new_releases, task_alt, person, flag,
 *   code, trending_up, auto_awesome and label, each with a label for the
 *   drawer that says what it shows ("Clipboard" for assignment). The shipped
 *   tags' icons (config/devops_tags.yml.template: Bug, Feature, Estimate,
 *   Change Request and New) are among them.
 * - **Any other name** (one typed in NiceGUI's "Custom...", or none) shows as
 *   the plain tag, `label` (PLAIN_TAG_ICON): tagIcon gives its icon, and
 *   knownTagIcon tells it is not one of the set, so the drawer can keep the
 *   stored name until another icon is picked.
 *
 * The names are matched exactly, as NiceGUI matches its presets.
 */
import type { IconName } from "./icons";

/** One icon a tag can take. */
export interface TagIcon {
  /** Its Material name, the one the tag is saved under. */
  name: string;
  /** The app's line icon for it. */
  icon: IconName;
  /** What the drawer calls it. */
  label: string;
}

/** The Material name every name outside the set shows as: the plain tag. */
export const PLAIN_TAG_ICON = "label";

const PLAIN: TagIcon = { name: PLAIN_TAG_ICON, icon: "tag", label: "Tag" };

/** The fixed set, in the order the Tags drawer offers them (spec D16). */
export const TAG_ICONS: readonly TagIcon[] = [
  { name: "bug_report", icon: "bug", label: "Bug" },
  { name: "star", icon: "star", label: "Star" },
  { name: "assignment", icon: "assignment", label: "Clipboard" },
  { name: "edit", icon: "edit", label: "Pencil" },
  { name: "new_releases", icon: "newReleases", label: "Badge" },
  { name: "task_alt", icon: "task", label: "Tick" },
  { name: "person", icon: "person", label: "Person" },
  { name: "flag", icon: "flag", label: "Flag" },
  { name: "code", icon: "code", label: "Code" },
  { name: "trending_up", icon: "trendingUp", label: "Trending up" },
  { name: "auto_awesome", icon: "autoAwesome", label: "Sparkles" },
  PLAIN,
];

const BY_NAME: ReadonlyMap<string, TagIcon> = new Map(
  TAG_ICONS.map((each) => [each.name, each]),
);

/** The set's icon saved under `name`, or undefined when the name is not one of the set. */
export function knownTagIcon(name: string | null | undefined): TagIcon | undefined {
  return name == null ? undefined : BY_NAME.get(name);
}

/** The line icon a tag saved with `name` shows: its own, else the plain tag's. */
export function tagIcon(name: string | null | undefined): IconName {
  return (knownTagIcon(name) ?? PLAIN).icon;
}
