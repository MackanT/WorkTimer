/**
 * Settings › Data › Import time from Excel (spec next-ui-build-6 D4, D5;
 * decision 55's Q8, Q9; the mockup): the paste box, its columns over a
 * preview, the row problems, the customers to tick, Import, and the earlier
 * imports (dataKeys.ts's EARLIER_IMPORTS_KEY) with their Undo; "How it works"
 * opens Help › Excel import. Ticket 08 builds it; until then the card has its
 * title and a line saying nothing else is there yet.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { useId } from "react";

const TITLE = "Import time from Excel";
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

export function ExcelImportCard() {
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
