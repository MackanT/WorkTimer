/**
 * Settings › Data › Import an account (spec next-ui-build-6 D3, D5; decisions
 * 53's Q12 and 55's Q6, Q7; the mockup): Choose a file…, the file's preview
 * against the account now, "Replace everything in this account", Cancel and
 * Import, then the per-customer before/after table; an import into an account
 * with data refreshes the backups (dataKeys.ts's BACKUPS_KEY). Ticket 07
 * builds it; until then the card has its title and a line saying nothing
 * else is there yet.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { useId } from "react";

const TITLE = "Import an account";
const NOT_YET = "Nothing else is here yet.";

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    gap: "12px",
    minWidth: 0,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "24px",
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground3 },
});

export function ImportCard() {
  const styles = useStyles();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h3 id={headingId} className={styles.heading}>
        {TITLE}
      </h3>
      <p className={styles.text}>{NOT_YET}</p>
    </section>
  );
}
