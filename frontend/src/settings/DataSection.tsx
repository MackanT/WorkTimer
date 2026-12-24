/**
 * Settings › Data (spec next-ui-build-6 D5; decisions 53 to 55; the mockup's
 * "Build 6: the section"): three cards under the title "Data" and the
 * description "Backups and imports" SettingsPage.tsx shows, in the mockup's
 * order, one under another at every width, a phone's included:
 *
 * - **Backups** (BackupsCard.tsx): Back up now, the backups with a download
 *   and Restore each, and the Restore dialog;
 * - **Import an account** (ImportCard.tsx): a backup, an older WorkTimer's
 *   database or a 5.x zip, its preview, and the import;
 * - **Import time from Excel** (ExcelImportCard.tsx): the paste import and
 *   its earlier imports, each with an Undo.
 *
 * Each card is its own file, with its own test and e2e spec; they share their
 * lists' query keys through dataKeys.ts, so one card refreshes another's list
 * without importing it. The section, with its cards, is a chunk of its own
 * (SettingsPage.tsx's lazy()).
 */
import { makeStyles } from "@fluentui/react-components";
import { BackupsCard } from "./BackupsCard";
import { ExcelImportCard } from "./ExcelImportCard";
import { ImportCard } from "./ImportCard";

const useStyles = makeStyles({
  cards: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
    minWidth: 0,
  },
});

export function DataSection() {
  const styles = useStyles();
  return (
    <div className={styles.cards}>
      <BackupsCard />
      <ImportCard />
      <ExcelImportCard />
    </div>
  );
}
