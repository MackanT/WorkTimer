/**
 * Settings › Data in build 5 (spec next-ui-build-5 D10, decision 53; the
 * mockup's "Build 5: a link"): one card saying that backups and the imports
 * move here in 6.10.0, with "Open the old Settings", which loads NiceGUI's
 * Settings on its Data tab, the mockup's arrow out of a box after its text.
 * Build 6 makes it the section itself.
 */
import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { useId } from "react";
import { Icon } from "../shell/icons";

/** NiceGUI's Settings, on its Data tab (src/pages/settings.py's `tab`). */
export const OLD_DATA_SETTINGS = "/settings?tab=data";

export const OPEN_OLD_SETTINGS = "Open the old Settings";

const useStyles = makeStyles({
  card: {
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: tokens.spacingVerticalM,
    padding: "16px 18px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: tokens.lineHeightBase400,
    fontWeight: tokens.fontWeightSemibold,
  },
  text: { margin: 0, color: tokens.colorNeutralForeground2 },
});

export function DataSection() {
  const styles = useStyles();
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className={styles.card}>
      <h3 id={headingId} className={styles.heading}>
        Backups and imports
      </h3>
      <p className={styles.text}>
        Backups, importing an account and importing time from Excel move here in the next
        release, 6.10.0. Until then they're in the old Settings.
      </p>
      {/* A NiceGUI page: a plain link, so the browser loads it. */}
      <Button
        as="a"
        href={OLD_DATA_SETTINGS}
        appearance="outline"
        icon={<Icon name="external" size={16} />}
        iconPosition="after"
      >
        {OPEN_OLD_SETTINGS}
      </Button>
    </section>
  );
}
