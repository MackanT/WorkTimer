/**
 * One work item on the Board (spec next-ui-build-7 D10; decision 56's Q17;
 * the mockup, Main.dc.html 173–212), as GET /api/board/items gives it. An
 * article named by its id and title ("#103 Show the order summary…"), with
 * its customer's colour down its left edge:
 *
 * - on the combined board, a first line with the customer's dot, its board's
 *   label and its type ("Demo Webshop · Webshop · User Story");
 * - the priority dot (an image named "Priority: High", 1 Critical … 4 Low;
 *   none without a priority), the id, and "✓ Done" in a split column's Done
 *   half; at the end its ＋ and the ⋮ menu, "More for #<id>", on every width:
 *   - ＋, "Add <type> under #<id>" (spec next-ui-build-8 D12, ticket 13): the
 *     add form for a new item on the level below the card's (`child_level`'s
 *     type, "Add Task under #103"), the card its parent, in its customer's
 *     tracker project (`onAdd`). None on the lowest level, and none without
 *     `onAdd` (Columns.tsx gives it only to the cards of a connected
 *     tracker; the dragged copy has none);
 *   - MOVE TO (a group named "Move to"): the board's columns other than its
 *     own, then its Done column where there is one (`moves`, useMove's
 *     moveTargets), each calling `onMove`;
 *   - "Open in Azure DevOps / Jira / Demo": a link to GET
 *     /api/work-items/{customer_id}/{item_id}/open (spec D8, which answers
 *     303 to the item's page) in a new tab, so no popup is blocked;
 *   - "Add <type>" ("Add Task"), where the card has its ＋: the same add,
 *     always in the menu, for touch;
 * - the title, a button that opens the item (`onOpen`: the update drawer,
 *   ticket 17);
 * - the parent line, "<type> #<id> – <title>";
 * - the assignee, or "Unassigned";
 * - the children line, "3 Tasks" (one: "1 Task"), its open children: a button
 *   (aria-expanded) that unfolds them, each child a row that opens it.
 *
 * An item is its customer's + its id everywhere (spec D2 d): `onOpen` gets
 * both, as ids repeat across customers.
 *
 * **Dragging** (spec D11; Columns.tsx gives `drag` to the cards of a
 * connected tracker): the card itself drags, with a mouse or a pen once it
 * moved a few pixels, on touch after a long-press, and from the keyboard: it
 * takes the focus, and Space or Enter on it picks it up (on its title, its
 * menu or a child they keep their own meaning). While dragged it stays faded
 * where it sits. `refocus` gives the focus back to a card a keyboard move or
 * Move to… took it from (the card is drawn anew in its new column, or back in
 * its old one): after a keyboard move the card (its ⋮ button where it does
 * not drag), after Move to… its ⋮ button, and only when the focus was lost,
 * never taken from where the user put it.
 */
import type { DraggableSyntheticListeners } from "@dnd-kit/core";
import {
  Button,
  createFocusOutlineStyle,
  makeStyles,
  Menu,
  MenuButton,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuItemLink,
  MenuList,
  MenuPopover,
  MenuTrigger,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { buildUrl } from "../api/client";
import type { components } from "../api/schema";
import { Icon } from "../shell/icons";
import { slate } from "../theme";
import { PRIORITIES, TRACKER_NAMES } from "./labels";
import type { WorkItemRef } from "./types";
import type { BoardTab } from "./useBoard";
import type { MoveTarget } from "./useMove";

export type BoardCard = components["schemas"]["BoardCard"];
/** A tracker's kind, as GET /api/board's tabs give it. */
export type TrackerKind = NonNullable<BoardTab["kind"]>;

/**
 * A new item's presets, as the add form takes them (FormHost's addWorkItem
 * request): the customer's key (none: Customer starts empty), one of its
 * tracker projects (none: its main one), the type and the parent (an item's
 * id in the customer's tracker).
 */
export interface NewItem {
  customerId?: number;
  project?: string;
  type?: string;
  parent?: number;
}

export const UNASSIGNED = "Unassigned";
export const DONE_HALF = "✓ Done";
/** The ⋮ menu's group of the columns a card can move to (drawn as MOVE TO). */
export const MOVE_TO = "Move to";

/** D8's route that answers 303 to the item's page in its tracker. */
const OPEN_ROUTE = "/api/work-items/{customer_id}/{item_id}/open";

/** The mockup's "✓ Done" chip: Tailwind's green-400 at 16 % behind green-300. */
const DONE_HALF_GROUND = "rgba(74, 222, 128, 0.16)";
const DONE_HALF_TEXT = "#86efac";

/** The mockup's paths for the parent and the assignee lines. */
const PARENT_PATH = "M7 4v9a4 4 0 0 0 4 4h7M15 14l3 3l-3 3";
const USER_PATH = "M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8M4 21a8 8 0 0 1 16 0";

/** "#103": how the card, its menu and its children name an item. */
function idText(id: number): string {
  return `#${id}`;
}

/** "Open in Azure DevOps" (Jira, Demo); "Open in its tracker" when the customer has none any more. */
function openInText(kind: TrackerKind | null): string {
  return `Open in ${kind === null ? "its tracker" : TRACKER_NAMES[kind]}`;
}

/** The ⋮ menu's add: "Add Task". */
function addText(type: string): string {
  return `Add ${type}`;
}

/** The ＋'s name: "Add Task under #103". */
function addUnderText(type: string, id: number): string {
  return `${addText(type)} under ${idText(id)}`;
}

/** The children line: "3 Tasks", "1 Task" (the level's name and its type). */
function childrenText(card: BoardCard): string {
  const count = card.children.length;
  const level = card.child_level;
  if (level === null) return `${count} ${count === 1 ? "child" : "children"}`;
  return `${count} ${count === 1 ? level.type : level.name}`;
}

/** A card's parts for dragging it (Columns.tsx's, from @dnd-kit's useDraggable). */
export interface CardDrag {
  /** The card's element: it drags, and the keyboard picks it up there. */
  ref: (node: HTMLElement | null) => void;
  /** The sensors' listeners: the pointer's, the touch's and the keyboard's. */
  listeners: DraggableSyntheticListeners;
  /** The id of the instructions for dragging it, read out with the card. */
  describedBy: string;
  /** It is being dragged: faded where it sits. */
  dragging: boolean;
}

const useStyles = makeStyles({
  card: {
    position: "relative",
    display: "flex",
    flexDirection: "column",
    gap: "6px",
    padding: "10px 10px 10px 12px",
    // The left edge is the customer's colour, inline (the card's own style).
    border: `${tokens.strokeWidthThin} solid ${slate[700]}`,
    borderRadius: "6px",
    backgroundColor: slate[800],
    minWidth: 0,
    ":hover": {
      border: `${tokens.strokeWidthThin} solid ${slate[500]}`,
      boxShadow: "0 4px 14px rgba(0, 0, 0, 0.35)",
    },
  },
  // It drags from anywhere on it: no double-tap zoom or callout on touch.
  draggable: {
    cursor: "grab",
    touchAction: "manipulation",
    WebkitTouchCallout: "none",
    ...createFocusOutlineStyle(),
  },
  dragging: { opacity: 0.45 },
  moveTo: {
    color: slate[400],
    fontSize: tokens.fontSizeBase100,
    fontWeight: tokens.fontWeightSemibold,
    letterSpacing: "0.06em",
    textTransform: "uppercase",
  },
  line: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minWidth: 0,
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: slate[400],
  },
  clip: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  dot: {
    flexShrink: 0,
    width: "8px",
    height: "8px",
    borderRadius: "50%",
  },
  head: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minHeight: "20px",
  },
  priority: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  id: {
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    color: slate[400],
    fontVariantNumeric: "tabular-nums",
  },
  doneHalf: {
    height: "18px",
    padding: "0 7px",
    borderRadius: "9px",
    backgroundColor: DONE_HALF_GROUND,
    color: DONE_HALF_TEXT,
    fontSize: tokens.fontSizeBase100,
    fontWeight: tokens.fontWeightSemibold,
    lineHeight: "18px",
    whiteSpace: "nowrap",
  },
  spacer: { flexGrow: 1 },
  more: {
    flexShrink: 0,
    minWidth: "28px",
    width: "28px",
    height: "28px",
    margin: "-4px -4px -4px 0",
    color: slate[300],
  },
  // The ＋ beside it, as small.
  add: {
    flexShrink: 0,
    minWidth: "28px",
    width: "28px",
    height: "28px",
    margin: "-4px 0",
    color: slate[300],
  },
  title: {
    padding: 0,
    border: "none",
    backgroundColor: "transparent",
    color: slate[100],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightSemibold,
    lineHeight: tokens.lineHeightBase300,
    textAlign: "left",
    overflowWrap: "anywhere",
    cursor: "pointer",
    borderRadius: tokens.borderRadiusSmall,
    ":hover": { textDecorationLine: "underline", textUnderlineOffset: "2px" },
    ...createFocusOutlineStyle(),
  },
  assignee: { color: slate[300] },
  icon: { flexShrink: 0 },
  kidsToggle: {
    alignSelf: "flex-start",
    height: "26px",
    display: "flex",
    alignItems: "center",
    gap: "4px",
    padding: "0 6px 0 2px",
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: slate[300],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase200,
    fontWeight: tokens.fontWeightSemibold,
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ...createFocusOutlineStyle(),
  },
  chevronOpen: { transform: "rotate(90deg)" },
  kids: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    margin: 0,
    marginLeft: "8px",
    padding: 0,
    paddingLeft: "6px",
    borderLeft: `2px solid ${slate[700]}`,
    listStyleType: "none",
  },
  kid: {
    width: "100%",
    display: "flex",
    alignItems: "center",
    gap: "6px",
    minHeight: "28px",
    padding: "3px 6px",
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: slate[100],
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase200,
    lineHeight: "16px",
    textAlign: "left",
    cursor: "pointer",
    ":hover": { backgroundColor: tokens.colorSubtleBackgroundHover },
    ...createFocusOutlineStyle(),
  },
  kidId: { flexShrink: 0, color: slate[400] },
  kidTitle: { flexGrow: 1, minWidth: 0, overflowWrap: "anywhere" },
  kidState: {
    flexShrink: 0,
    padding: "0 6px",
    borderRadius: "8px",
    backgroundColor: slate[700],
    color: slate[300],
    fontSize: tokens.fontSizeBase100,
  },
});

/** A small line icon of the mockup's (decorative). */
function LineIcon({ path, className }: { path: string; className?: string }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      <path d={path} />
    </svg>
  );
}

export interface CardProps {
  card: BoardCard;
  /** On the combined board: the customer's dot, board label and type on a first line. */
  combined: boolean;
  /** The customer's colour (#rrggbb): its left edge and dot; null without one. */
  color: string | null;
  /** The customer's tracker: "Open in <tracker>". */
  kind: TrackerKind | null;
  /** Open an item: this card's, or one of its children's. */
  onOpen: (item: WorkItemRef) => void;
  /** The ⋮ menu's Move to…: where the card can go; none, no MOVE TO group. */
  moves: MoveTarget[];
  /** Move the card (Move to…). */
  onMove: (to: MoveTarget) => void;
  /**
   * Open the add form for an item under this card (its ＋ and the ⋮ menu's
   * Add <type>); none, neither shows (a tracker not connected, the dragged copy).
   */
  onAdd?: (item: NewItem) => void;
  /** Its parts for dragging it; none where it does not drag (a tracker not connected). */
  drag?: CardDrag;
  /**
   * Take the focus back when it was lost: a keyboard move ("card": the card, or
   * its ⋮ button where it does not drag) or Move to… ("menu": its ⋮ button)
   * moved this card.
   */
  refocus?: "card" | "menu";
}

/** One work item on the board. */
export function Card({
  card,
  combined,
  color,
  kind,
  onOpen,
  moves,
  onMove,
  onAdd,
  drag,
  refocus,
}: CardProps) {
  const styles = useStyles();
  const idId = useId();
  const titleId = useId();
  const kidsId = useId();
  const [kidsOpen, setKidsOpen] = useState(false);
  const priority = card.priority === null ? null : PRIORITIES[card.priority];
  const open = (id: number) => onOpen({ customerId: card.customer_id, id });
  const href = buildUrl(OPEN_ROUTE, { customer_id: card.customer_id, item_id: card.id });
  // An item on the level below, the card its parent: none on the lowest level.
  const addType = onAdd === undefined ? null : (card.child_level?.type ?? null);
  const add = () => {
    if (addType === null) return;
    onAdd?.({
      customerId: card.customer_id,
      project: card.project ?? undefined,
      type: addType,
      parent: card.id,
    });
  };

  const article = useRef<HTMLElement | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  const dragRef = drag?.ref;
  const setArticle = useCallback(
    (node: HTMLElement | null) => {
      article.current = node;
      dragRef?.(node);
    },
    [dragRef],
  );
  const draggable = drag !== undefined;
  useEffect(() => {
    if (refocus === undefined) return;
    const focused = document.activeElement;
    if (focused !== null && focused !== document.body) return;
    (refocus === "card" && draggable ? article.current : more.current)?.focus();
  }, [refocus, draggable]);

  return (
    <article
      ref={setArticle}
      aria-labelledby={`${idId} ${titleId}`}
      aria-describedby={drag?.describedBy}
      tabIndex={draggable ? 0 : undefined}
      {...drag?.listeners}
      className={mergeClasses(
        styles.card,
        draggable && styles.draggable,
        drag?.dragging && styles.dragging,
      )}
      style={{ borderLeft: `3px solid ${color ?? slate[600]}` }}
    >
      {combined && (
        <div className={styles.line}>
          {color && <span data-dot="" className={styles.dot} style={{ backgroundColor: color }} />}
          <span className={styles.clip}>
            {card.board} · {card.type}
          </span>
        </div>
      )}
      <div className={styles.head}>
        {card.priority !== null && (
          <span
            role="img"
            aria-label={`Priority: ${priority?.name ?? card.priority}`}
            title={`Priority: ${priority?.name ?? card.priority}`}
            className={styles.priority}
            style={{ backgroundColor: priority?.color ?? slate[500] }}
          />
        )}
        <span id={idId} className={styles.id}>
          {idText(card.id)}
        </span>
        {card.done_half && <span className={styles.doneHalf}>{DONE_HALF}</span>}
        <span className={styles.spacer} />
        {addType !== null && (
          <Button
            appearance="subtle"
            size="small"
            className={styles.add}
            icon={<Icon name="plus" size={18} strokeWidth={2} />}
            aria-label={addUnderText(addType, card.id)}
            title={addUnderText(addType, card.id)}
            onClick={add}
          />
        )}
        <Menu positioning={{ position: "below", align: "end" }}>
          <MenuTrigger disableButtonEnhancement>
            <MenuButton
              ref={more}
              appearance="subtle"
              size="small"
              className={styles.more}
              icon={<Icon name="more" size={18} strokeWidth={3} />}
              menuIcon={null}
              aria-label={`More for ${idText(card.id)}`}
              title="More"
            />
          </MenuTrigger>
          <MenuPopover>
            <MenuList hasIcons>
              {moves.length > 0 && (
                <>
                  <MenuGroup>
                    <MenuGroupHeader className={styles.moveTo}>{MOVE_TO}</MenuGroupHeader>
                    {moves.map((to) => (
                      <MenuItem key={to.column} onClick={() => onMove(to)}>
                        {to.column}
                      </MenuItem>
                    ))}
                  </MenuGroup>
                  <MenuDivider />
                </>
              )}
              <MenuItemLink
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                icon={<Icon name="external" size={18} />}
              >
                {openInText(kind)}
              </MenuItemLink>
              {addType !== null && (
                <MenuItem icon={<Icon name="plus" size={18} strokeWidth={2} />} onClick={add}>
                  {addText(addType)}
                </MenuItem>
              )}
            </MenuList>
          </MenuPopover>
        </Menu>
      </div>
      <button type="button" id={titleId} className={styles.title} onClick={() => open(card.id)}>
        {card.title}
      </button>
      {card.parent && (
        <div className={styles.line}>
          <LineIcon path={PARENT_PATH} className={styles.icon} />
          <span className={styles.clip}>
            {card.parent.type} {idText(card.parent.id)} – {card.parent.title}
          </span>
        </div>
      )}
      <div className={mergeClasses(styles.line, card.assignee !== null && styles.assignee)}>
        <LineIcon path={USER_PATH} className={styles.icon} />
        <span className={styles.clip}>{card.assignee ?? UNASSIGNED}</span>
      </div>
      {card.children.length > 0 && (
        <>
          <button
            type="button"
            className={styles.kidsToggle}
            aria-expanded={kidsOpen}
            aria-controls={kidsOpen ? kidsId : undefined}
            onClick={() => setKidsOpen((shown) => !shown)}
          >
            <Icon
              name="chevron"
              size={16}
              strokeWidth={2}
              className={kidsOpen ? styles.chevronOpen : undefined}
            />
            {childrenText(card)}
          </button>
          {kidsOpen && (
            <ul id={kidsId} className={styles.kids}>
              {card.children.map((kid) => (
                <li key={kid.id}>
                  <button type="button" className={styles.kid} onClick={() => open(kid.id)}>
                    <span className={styles.kidId}>{idText(kid.id)}</span>
                    <span className={styles.kidTitle}>{kid.title}</span>
                    <span className={styles.kidState}>{kid.state}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </article>
  );
}
