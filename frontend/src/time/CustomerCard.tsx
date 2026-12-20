/**
 * A customer's card (the mockup's variant B): a dot, the name, its total and
 * its ⋮ menu, then its project rows and "Add project". The dot is filled with
 * the customer's colour, and a customer without one has no dot and no gap for
 * it (decision 29). The total is its projects' hours, or with Bonus their
 * bonus in the customer's own currency: one currency per card, never a total
 * across currencies. A customer without projects shows its card with no rows:
 * "No projects yet" over its "Add project" (spec next-ui-build-2, ticket 02),
 * which every card has at its bottom and which opens the project form, as the
 * menu's Add project does.
 *
 * In Edit order (ticket 09, decision 35; `edit`) the header gets ← / → before
 * the name, each row ↑ / ↓, and the bottom "Sort by use (60 days)" beside Add
 * project; on desktop the rows also drag, within this card only
 * (EditOrder.tsx). A card without projects moves like the rest. Its ⋮ menu,
 * its rows' and Add project are disabled meanwhile, titled "Not while editing
 * the order" (C18).
 */
import { Button, makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useId } from "react";
import type { components } from "../api/schema";
import type { OpenForm } from "../forms/FormHost";
import { Icon } from "../shell/icons";
import {
  CardMoves,
  NOT_WHILE_EDITING,
  SortableProjects,
  SortableRow,
  SortByUse,
  type CardEdit,
  type Step,
} from "./EditOrder";
import { customerTotal, formatValue } from "./format";
import { ADD_PROJECT, CustomerMenu } from "./menus";
import { ProjectRow } from "./ProjectRow";

export const NO_PROJECTS_TEXT = "No projects yet";

export type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

const useStyles = makeStyles({
  card: {
    minWidth: 0,
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  header: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    minHeight: "46px",
    padding: "6px 6px 6px 16px",
    borderBottom: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
  },
  dot: {
    flexShrink: 0,
    width: "10px",
    height: "10px",
    borderRadius: "50%",
  },
  name: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  total: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    fontWeight: tokens.fontWeightSemibold,
    fontVariantNumeric: "tabular-nums",
  },
  rows: {
    margin: 0,
    padding: "4px 0 0",
    listStyleType: "none",
  },
  bottom: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    padding: "2px 6px 4px",
  },
  buttons: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: "2px 4px",
  },
  // Edit order: the arrows sit at the header's start, so its padding there is the arrows' own.
  editHeader: { paddingLeft: "4px" },
  none: {
    padding: "8px 10px 2px",
    fontSize: tokens.fontSizeBase200,
    lineHeight: tokens.lineHeightBase200,
    color: tokens.colorNeutralForeground3,
  },
  add: {
    color: tokens.colorNeutralForeground3,
    fontWeight: tokens.fontWeightRegular,
  },
});

export interface CustomerCardProps {
  customer: TimeCustomer;
  showBonus: boolean;
  /** Opens a form (the page's FormHost): the menus and "Add project" use it. */
  onOpenForm: OpenForm;
  /** Edit order: the card's arrows, its rows' and its sort. */
  edit?: CardEdit;
}

export function CustomerCard({ customer, showBonus, onOpenForm, edit }: CustomerCardProps) {
  const styles = useStyles();
  const nameId = useId();
  const total = formatValue(customerTotal(customer.projects), showBonus, customer.currency);
  const { projects } = customer;

  const row = (project: TimeProject, index: number) => {
    const props = {
      customer,
      project,
      showBonus,
      onOpenForm,
      edit: edit && {
        first: index === 0,
        last: index === projects.length - 1,
        onMove: (step: Step) => edit.onMoveProject(index, step),
        busy: edit.busy,
      },
    };
    if (!edit?.drag) return <ProjectRow key={project.id} {...props} />;
    return (
      <SortableRow key={project.id} id={project.id}>
        {(drag) => <ProjectRow {...props} drag={drag} />}
      </SortableRow>
    );
  };
  const rows = <ul className={styles.rows}>{projects.map(row)}</ul>;

  return (
    <section className={styles.card} aria-labelledby={nameId}>
      <div className={mergeClasses(styles.header, edit && styles.editHeader)}>
        {edit && (
          <CardMoves
            name={customer.name}
            first={edit.first}
            last={edit.last}
            disabled={edit.busy}
            onMove={edit.onMove}
          />
        )}
        {customer.color && (
          <span
            className={styles.dot}
            style={{ backgroundColor: customer.color }}
            aria-hidden="true"
            data-dot=""
          />
        )}
        <h2 id={nameId} className={styles.name} title={customer.name}>
          {customer.name}
        </h2>
        <span className={styles.total}>{total}</span>
        <CustomerMenu customer={customer} onOpenForm={onOpenForm} disabled={edit !== undefined} />
      </div>
      {projects.length > 0 &&
        (edit?.drag ? (
          <SortableProjects projects={projects} onDrop={edit.onDropProject}>
            {rows}
          </SortableProjects>
        ) : (
          rows
        ))}
      <div className={styles.bottom}>
        {projects.length === 0 && <div className={styles.none}>{NO_PROJECTS_TEXT}</div>}
        <div className={styles.buttons}>
          <Button
            appearance="subtle"
            size="small"
            className={styles.add}
            icon={<Icon name="plus" size={16} />}
            disabledFocusable={edit !== undefined}
            title={edit ? NOT_WHILE_EDITING : undefined}
            onClick={() => onOpenForm({ kind: "project", customer })}
          >
            {ADD_PROJECT}
          </Button>
          {edit && <SortByUse customer={customer} disabled={edit.busy} onSort={edit.onSort} />}
        </div>
      </div>
    </section>
  );
}
