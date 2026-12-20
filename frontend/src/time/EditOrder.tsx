/**
 * Edit order's parts on the cards (spec next-ui-build-2, ticket 09; decision
 * 35, C11). The order being edited is the Time page's state until Save order
 * or Cancel; these draw its controls and say what was asked:
 *
 * - CardMoves, a card header's ← / →: the card one place back or on in the
 *   grid, each disabled at its end;
 * - ProjectMoves, a row's ↑ / ↓: the project one place up or down its card;
 * - SortByUse, a card's "Sort by use (60 days)": the hours of its projects
 *   over the last 60 days (GET /api/customers/{id}/usage), which the page
 *   sorts them by;
 * - SortableProjects, SortableRow and DragHandle: on desktop a row drags
 *   within its own card (@dnd-kit, pointer and keyboard), each card a list of
 *   its own, so never to another card. The pointer drags it from anywhere on
 *   the row; the keyboard picks it up at its grip (Space or Enter), moves it
 *   with ↑ / ↓ and drops it with Space or Enter (Escape puts it back).
 *
 * Every arrow works with the keyboard: after a move the arrow used keeps the
 * focus, or the other one when the item reached an end.
 *
 * Edit order is only ordering (C18): meanwhile the ⋮ menus of rows and cards,
 * "Add project" and the dashed "Add customer" card are disabled, each titled
 * NOT_WHILE_EDITING, and no box starts or stops a timer.
 */
import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type Announcements,
  type DraggableAttributes,
  type Modifier,
  type UniqueIdentifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { Button, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEventHandler,
  type PointerEventHandler,
  type ReactNode,
} from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { notify } from "../shell/notify";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
export type ProjectUsage = components["schemas"]["ProjectUsage"];

export const EDIT_ORDER = "Edit order";
export const SAVE_ORDER = "Save order";
export const CANCEL_ORDER = "Cancel";
export const ORDER_SAVED = "Order saved";
export const SORT_BY_USE = "Sort by use (60 days)";
export const SORTED_TEXT = "Sorted by use: Save order keeps it";
/** Why a menu or an add button is disabled in Edit order (C18). */
export const NOT_WHILE_EDITING = "Not while editing the order";

/** How to drag a row with the keyboard, read out when its grip has the focus. */
export const DRAG_INSTRUCTIONS =
  "To move the project, press Space or Enter, then the up and down arrows, and Space or " +
  "Enter again to drop it. Escape puts it back.";

/** One place back (−1: left, up) or on (+1: right, down). */
export type Step = -1 | 1;

/** What Edit order gives a card (CustomerCard's `edit`): its arrows, its rows' and its sort. */
export interface CardEdit {
  /** The first card: its ← is disabled. */
  first: boolean;
  /** The last card: its → is disabled. */
  last: boolean;
  onMove: (step: Step) => void;
  /** The project at `index` one place up or down. */
  onMoveProject: (index: number, step: Step) => void;
  /** A row dragged from `from` and dropped at `to`. */
  onDropProject: (from: number, to: number) => void;
  /** The card's projects sorted by their hours of the last 60 days. */
  onSort: (usage: ProjectUsage[]) => void;
  /** Desktop: the rows drag too (a phone has the arrows only). */
  drag: boolean;
  /** The order is being saved: nothing moves meanwhile. */
  busy: boolean;
}

/** What Edit order gives a project row (ProjectRow's `edit`). */
export interface RowEdit {
  /** The top row: its ↑ is disabled. */
  first: boolean;
  /** The bottom row: its ↓ is disabled. */
  last: boolean;
  onMove: (step: Step) => void;
  busy: boolean;
}

/** A dragging row's parts (SortableRow's): the row itself and its grip. */
export interface RowDrag {
  /** The row's element. */
  ref: (node: HTMLElement | null) => void;
  /** Where the drag has it: moved up or down while it, or another row, is dragged. */
  style: CSSProperties;
  /** The pointer's start: a row drags from anywhere on it. */
  onPointerDown?: PointerEventHandler;
  /** The grip's: the keyboard picks the row up there. */
  handle: DraggableAttributes & {
    ref: (node: HTMLElement | null) => void;
    onKeyDown?: KeyboardEventHandler;
  };
  dragging: boolean;
}

const useStyles = makeStyles({
  moves: { display: "flex", flexShrink: 0 },
  // Amber while it can move the item, as the NiceGUI page's arrows.
  arrow: {
    minWidth: "28px",
    maxWidth: "28px",
    paddingLeft: 0,
    paddingRight: 0,
    fontSize: tokens.fontSizeBase400,
    ":enabled": { color: tokens.colorBrandForeground1 },
    ":enabled:hover": { color: tokens.colorBrandForeground2 },
  },
  sort: {
    color: tokens.colorNeutralForeground3,
    fontWeight: tokens.fontWeightRegular,
  },
  grip: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    width: "20px",
    height: "28px",
    padding: 0,
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground3,
    cursor: "grab",
    ":hover": { color: tokens.colorNeutralForeground1 },
    ":focus-visible": {
      outline: `2px solid ${tokens.colorStrokeFocus2}`,
      outlineOffset: "1px",
    },
  },
  gripDragging: { cursor: "grabbing", color: tokens.colorNeutralForeground1 },
});

interface MovesProps {
  /** The item's name, for the arrows' names ("Move Acme left"). */
  name: string;
  first: boolean;
  last: boolean;
  disabled?: boolean;
  onMove: (step: Step) => void;
}

/** A card header's ← / →. */
export function CardMoves(props: MovesProps) {
  return <Moves {...props} glyphs={["←", "→"]} directions={["left", "right"]} />;
}

/** A project row's ↑ / ↓. */
export function ProjectMoves(props: MovesProps) {
  return <Moves {...props} glyphs={["↑", "↓"]} directions={["up", "down"]} />;
}

function Moves({
  name,
  first,
  last,
  disabled = false,
  onMove,
  glyphs,
  directions,
}: MovesProps & { glyphs: [string, string]; directions: [string, string] }) {
  const styles = useStyles();
  const back = useRef<HTMLButtonElement>(null);
  const on = useRef<HTMLButtonElement>(null);
  // The arrow just used: the item's element may have moved in the page, which drops the focus.
  const refocus = useRef<Step | null>(null);
  useLayoutEffect(() => {
    const step = refocus.current;
    if (step === null) return;
    refocus.current = null;
    const button = step < 0 ? (first ? on : back) : last ? back : on;
    button.current?.focus();
  });

  const move = (step: Step) => {
    refocus.current = step;
    onMove(step);
  };
  return (
    <div className={styles.moves}>
      <Button
        ref={back}
        appearance="subtle"
        size="small"
        className={styles.arrow}
        disabled={disabled || first}
        aria-label={`Move ${name} ${directions[0]}`}
        title={`Move ${directions[0]}`}
        onClick={() => move(-1)}
      >
        {glyphs[0]}
      </Button>
      <Button
        ref={on}
        appearance="subtle"
        size="small"
        className={styles.arrow}
        disabled={disabled || last}
        aria-label={`Move ${name} ${directions[1]}`}
        title={`Move ${directions[1]}`}
        onClick={() => move(1)}
      >
        {glyphs[1]}
      </Button>
    </div>
  );
}

export interface SortByUseProps {
  customer: TimeCustomer;
  disabled?: boolean;
  /** The hours of the customer's projects with time in the last 60 days. */
  onSort: (usage: ProjectUsage[]) => void;
}

/**
 * A card's "Sort by use (60 days)": asks for its projects' hours and hands
 * them to the page, which sorts the card's rows (most used first, those
 * without time keeping their order at the bottom); the order is saved with
 * Save order, as a notification says. A failure says so and sorts nothing.
 */
export function SortByUse({ customer, disabled = false, onSort }: SortByUseProps) {
  const styles = useStyles();
  const [asking, setAsking] = useState(false);

  const sort = async () => {
    setAsking(true);
    try {
      const usage = await api.get("/api/customers/{customer_id}/usage", {
        path: { customer_id: customer.id },
      });
      onSort(usage.projects);
      notify(SORTED_TEXT, "info");
    } catch (error) {
      // A signed-out tab says so in its banner.
      if (!(error instanceof SignedOutError)) notify(errorMessage(error), "error");
    } finally {
      setAsking(false);
    }
  };

  return (
    <Button
      appearance="subtle"
      size="small"
      className={styles.sort}
      disabled={disabled || asking || customer.projects.length < 2}
      onClick={() => void sort()}
    >
      {SORT_BY_USE}
    </Button>
  );
}

/** A dragged row moves up and down only, and stays inside its card's list. */
const withinTheList: Modifier = ({ transform, draggingNodeRect, containerNodeRect }) => {
  if (!draggingNodeRect || !containerNodeRect) return { ...transform, x: 0 };
  const top = containerNodeRect.top - draggingNodeRect.top;
  const bottom = containerNodeRect.bottom - draggingNodeRect.bottom;
  return { ...transform, x: 0, y: Math.min(Math.max(transform.y, top), bottom) };
};

export interface SortableProjectsProps {
  /** The card's projects in the order shown. */
  projects: TimeProject[];
  /** A row dragged from `from` and dropped at `to` (indexes into `projects`). */
  onDrop: (from: number, to: number) => void;
  /** The card's list of rows, each a SortableRow. */
  children: ReactNode;
}

/**
 * A card's rows as a list to drag in: one DndContext per card, so a row is
 * dropped only within its own card. The pointer starts a drag once it moved
 * a few pixels, so a click on the row's buttons stays a click. A screen
 * reader hears the project's name and place.
 */
export function SortableProjects({ projects, onDrop, children }: SortableProjectsProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = projects.map((project) => project.id);
  const index = (id: UniqueIdentifier) => ids.indexOf(Number(id));
  const name = (id: UniqueIdentifier) => projects[index(id)]?.name ?? String(id);
  const place = (id: UniqueIdentifier) => `position ${index(id) + 1} of ${ids.length}`;
  const announcements: Announcements = {
    onDragStart: ({ active }) => `Picked up ${name(active.id)}, at ${place(active.id)}.`,
    onDragOver: ({ active, over }) =>
      over
        ? `${name(active.id)} is at ${place(over.id)}.`
        : `${name(active.id)} is outside the list.`,
    onDragEnd: ({ active, over }) =>
      over
        ? `${name(active.id)} was dropped at ${place(over.id)}.`
        : `${name(active.id)} was put back.`,
    onDragCancel: ({ active }) => `${name(active.id)} was put back.`,
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      modifiers={[withinTheList]}
      accessibility={{ announcements, screenReaderInstructions: { draggable: DRAG_INSTRUCTIONS } }}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        const from = index(active.id);
        const to = index(over.id);
        if (from >= 0 && to >= 0) onDrop(from, to);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export interface SortableRowProps {
  /** The project's key. */
  id: number;
  /** The row, given its drag parts. */
  children: (drag: RowDrag) => ReactNode;
}

/** One row of SortableProjects: hands the row its element's and its grip's parts. */
export function SortableRow({ id, children }: SortableRowProps) {
  const sortable = useSortable({ id });
  const { onKeyDown, onPointerDown } = (sortable.listeners ?? {}) as {
    onKeyDown?: KeyboardEventHandler;
    onPointerDown?: PointerEventHandler;
  };
  const y = sortable.transform ? Math.round(sortable.transform.y) : 0;
  return (
    <>
      {children({
        ref: sortable.setNodeRef,
        style: {
          transform: y ? `translate3d(0, ${y}px, 0)` : undefined,
          transition: sortable.transition,
          position: "relative",
          zIndex: sortable.isDragging ? 1 : undefined,
        },
        onPointerDown,
        handle: { ...sortable.attributes, ref: sortable.setActivatorNodeRef, onKeyDown },
        dragging: sortable.isDragging,
      })}
    </>
  );
}

/** A dragging row's grip, where the keyboard picks it up: "Drag <project>". */
export function DragHandle({ name, drag }: { name: string; drag: RowDrag }) {
  const styles = useStyles();
  const { ref, ...handle } = drag.handle;
  return (
    <button
      type="button"
      ref={ref}
      {...handle}
      className={mergeClasses(styles.grip, drag.dragging && styles.gripDragging)}
      aria-label={`Drag ${name}`}
      title="Drag to move"
    >
      <svg width="12" height="16" viewBox="0 0 12 16" fill="currentColor" aria-hidden="true">
        {[2, 8, 14].map((cy) =>
          [3, 9].map((cx) => <circle key={`${cx}-${cy}`} cx={cx} cy={cy} r="1.5" />),
        )}
      </svg>
    </button>
  );
}
