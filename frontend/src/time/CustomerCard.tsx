/**
 * A customer's card (the mockup's variant B): a dot, the name and its total,
 * then its project rows. The dot is filled with the customer's colour, and a
 * customer without one has no dot and no gap for it (decision 29). The total
 * is its projects' hours, or with Bonus their bonus in the customer's own
 * currency: one currency per card, never a total across currencies. A customer
 * without projects shows its card with no rows.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { useId } from "react";
import type { components } from "../api/schema";
import { customerTotal, formatValue } from "./format";
import { ProjectRow } from "./ProjectRow";

export type TimeCustomer = components["schemas"]["TimeCustomer"];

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
    padding: "6px 16px",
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
    padding: "4px 0",
    listStyleType: "none",
  },
});

export interface CustomerCardProps {
  customer: TimeCustomer;
  showBonus: boolean;
}

export function CustomerCard({ customer, showBonus }: CustomerCardProps) {
  const styles = useStyles();
  const nameId = useId();
  const total = formatValue(customerTotal(customer.projects), showBonus, customer.currency);
  return (
    <section className={styles.card} aria-labelledby={nameId}>
      <div className={styles.header}>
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
      </div>
      {customer.projects.length > 0 && (
        <ul className={styles.rows}>
          {customer.projects.map((project) => (
            <ProjectRow
              key={project.id}
              project={project}
              showBonus={showBonus}
              currency={customer.currency}
            />
          ))}
        </ul>
      )}
    </section>
  );
}
