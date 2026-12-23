/**
 * The owner's update badge (spec next-ui-build-1, decision 24): "vX.Y.Z
 * available" at the bottom of the rail, above the running timers, opening a
 * dialog with what's new since the running version, as the NiceGUI badge does.
 * Only the owner asks /api/update (the API answers everyone else
 * {available: false} anyway); the badge shows only when it says available.
 */
import {
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  DialogTrigger,
  makeStyles,
  tokens,
  Tooltip,
} from "@fluentui/react-components";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useState, type ReactNode } from "react";
import { api } from "../api/client";
import { Icon } from "./icons";

/** The server checks GitHub once a day: asking again within the hour is enough. */
const UPDATE_STALE_MS = 60 * 60 * 1000;
export const NO_CHANGELOG = "Could not load the changelog.";

const useStyles = makeStyles({
  badge: {
    width: "100%",
    minWidth: 0,
    justifyContent: "flex-start",
    color: tokens.colorBrandForeground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorBrandBackgroundPressed}`,
    ":hover": { color: tokens.colorBrandForeground1 },
    ":hover:active": { color: tokens.colorBrandForeground1 },
  },
  // Collapsed: the icon, with a dot in the accent at its top right.
  iconWrap: { position: "relative", display: "inline-flex" },
  iconOnly: {
    width: "44px",
    minWidth: "44px",
    maxWidth: "44px",
    height: "40px",
    color: tokens.colorBrandForeground1,
    ":hover": { color: tokens.colorBrandForeground1 },
    ":hover:active": { color: tokens.colorBrandForeground1 },
  },
  dot: {
    position: "absolute",
    top: "8px",
    right: "9px",
    width: "7px",
    height: "7px",
    borderRadius: tokens.borderRadiusCircular,
    backgroundColor: tokens.colorBrandBackground,
    pointerEvents: "none",
  },
  surface: { maxWidth: "min(720px, 92vw)" },
  content: { maxHeight: "60vh", overflowY: "auto" },
  heading: {
    margin: `${tokens.spacingVerticalL} 0 ${tokens.spacingVerticalS}`,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
    ":first-child": { marginTop: 0 },
  },
  list: {
    margin: `${tokens.spacingVerticalXS} 0`,
    paddingLeft: tokens.spacingHorizontalXL,
  },
  item: { margin: `${tokens.spacingVerticalXXS} 0` },
  code: {
    fontFamily: tokens.fontFamilyMonospace,
    fontSize: "0.92em",
    padding: "0 4px",
    borderRadius: tokens.borderRadiusSmall,
    backgroundColor: tokens.colorNeutralBackground3,
  },
});

export function UpdateBadge({ collapsed }: { collapsed: boolean }) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const me = useQuery({
    queryKey: ["me"],
    queryFn: ({ signal }) => api.get("/api/me", { signal }),
  });
  const update = useQuery({
    queryKey: ["update"],
    queryFn: ({ signal }) => api.get("/api/update", { signal }),
    enabled: me.data?.is_owner === true,
    staleTime: UPDATE_STALE_MS,
    retry: false, // no badge is fine: the NiceGUI badge stays quiet too
  });
  const latest = update.data?.available ? update.data.latest : null;
  if (!latest) return null;

  const label = `v${latest} available`;
  const button = collapsed ? (
    <span className={styles.iconWrap}>
      <Tooltip content={label} relationship="label" positioning="after">
        <Button
          appearance="subtle"
          className={styles.iconOnly}
          icon={<Icon name="upgrade" />}
          onClick={() => setOpen(true)}
        />
      </Tooltip>
      <span className={styles.dot} />
    </span>
  ) : (
    // A title, not a Tooltip with relationship="description": that one is
    // always rendered, and with it Chromium painted the whole page blank.
    <Button
      appearance="transparent"
      className={styles.badge}
      icon={<Icon name="upgrade" size={16} strokeWidth={2} />}
      title="Only you, the owner, see this: click for what's new"
      onClick={() => setOpen(true)}
    >
      {label}
    </Button>
  );

  return (
    <>
      {button}
      <Dialog open={open} onOpenChange={(_, data) => setOpen(data.open)}>
        <DialogSurface className={styles.surface}>
          <DialogBody>
            <DialogTitle>{`What's new in v${latest}`}</DialogTitle>
            <DialogContent className={styles.content}>
              <Markdown text={update.data?.whats_new || NO_CHANGELOG} />
            </DialogContent>
            <DialogActions>
              <DialogTrigger disableButtonEnhancement>
                <Button appearance="primary">Close</Button>
              </DialogTrigger>
            </DialogActions>
          </DialogBody>
        </DialogSurface>
      </Dialog>
    </>
  );
}

// ── The changelog's markdown ────────────────────────────────────────────────
// What docs/CHANGELOG.md uses: "### x.y.z (date)" headings, nested "- " lists,
// **bold**, *italics*, `code` and [links](https://...). Drawn as React elements,
// never as HTML.

type Block =
  | { kind: "heading"; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; items: ListItem[] };

interface ListItem {
  text: string;
  children: ListItem[];
}

function parseMarkdown(markdown: string): Block[] {
  const blocks: Block[] = [];
  let levels: { indent: number; items: ListItem[] }[] = []; // the open list, deepest last
  let paragraph: { kind: "paragraph"; text: string } | null = null;
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trimEnd();
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      paragraph = null;
      const indent = bullet[1].replace(/\t/g, "  ").length;
      if (!levels.length) {
        const items: ListItem[] = [];
        blocks.push({ kind: "list", items });
        levels = [{ indent, items }];
      }
      while (levels.length > 1 && indent < levels[levels.length - 1].indent) levels.pop();
      const top = levels[levels.length - 1];
      if (indent > top.indent && top.items.length) {
        levels.push({ indent, items: top.items[top.items.length - 1].children });
      }
      levels[levels.length - 1].items.push({ text: bullet[2], children: [] });
      continue;
    }
    if (levels.length && /^\s+\S/.test(line)) {
      const items = levels[levels.length - 1].items; // a list item's next line
      items[items.length - 1].text += ` ${line.trim()}`;
      continue;
    }
    levels = [];
    if (!line.trim()) {
      paragraph = null;
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      paragraph = null;
      blocks.push({ kind: "heading", text: heading[1] });
    } else if (paragraph) {
      paragraph.text += ` ${line.trim()}`;
    } else {
      paragraph = { kind: "paragraph", text: line.trim() };
      blocks.push(paragraph);
    }
  }
  return blocks;
}

const INLINE = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)\s]+\)|\*[^*\s][^*]*\*)/g;
const LINK = /^\[([^\]]+)\]\(([^)\s]+)\)$/;

function Inline({ text }: { text: string }) {
  const styles = useStyles();
  // split() with one capturing group: the marked-up parts are the odd ones.
  const parts = text.split(INLINE).map((part, index): ReactNode => {
    if (index % 2 === 0) return part;
    if (part.startsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("`")) {
      return (
        <code key={index} className={styles.code}>
          {part.slice(1, -1)}
        </code>
      );
    }
    const link = LINK.exec(part);
    if (link) {
      return /^https?:\/\//i.test(link[2]) ? (
        <a key={index} href={link[2]} target="_blank" rel="noreferrer">
          {link[1]}
        </a>
      ) : (
        link[1]
      );
    }
    return <em key={index}>{part.slice(1, -1)}</em>;
  });
  return <>{parts}</>;
}

function List({ items }: { items: ListItem[] }) {
  const styles = useStyles();
  return (
    <ul className={styles.list}>
      {items.map((item, index) => (
        <li key={index} className={styles.item}>
          <Inline text={item.text} />
          {item.children.length > 0 && <List items={item.children} />}
        </li>
      ))}
    </ul>
  );
}

function Markdown({ text }: { text: string }) {
  const styles = useStyles();
  return (
    <>
      {parseMarkdown(text).map((block, index) => (
        <Fragment key={index}>
          {block.kind === "heading" && (
            <h3 className={styles.heading}>
              <Inline text={block.text} />
            </h3>
          )}
          {block.kind === "paragraph" && (
            <p>
              <Inline text={block.text} />
            </p>
          )}
          {block.kind === "list" && <List items={block.items} />}
        </Fragment>
      ))}
    </>
  );
}
