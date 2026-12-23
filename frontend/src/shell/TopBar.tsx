/**
 * The phone's top bar (spec next-ui-build-1, decision 25): below 700 px the
 * rail gives way to a menu button that opens it as a drawer, the app's mark
 * (the rail's own, spec next-ui-build-6 D6) and name, and the running timers:
 * a timer icon with their count that opens their list.
 */
import { Button, makeStyles, tokens } from "@fluentui/react-components";
import { slate } from "../theme";
import { RunningTimers } from "../timers/RunningTimers";
import { Icon } from "./icons";
import { AppMark } from "./Rail";

const useStyles = makeStyles({
  bar: {
    display: "flex",
    alignItems: "center",
    gap: tokens.spacingHorizontalS,
    flexShrink: 0,
    boxSizing: "border-box",
    height: "56px",
    padding: `0 ${tokens.spacingHorizontalS}`,
    backgroundColor: tokens.colorNeutralBackground3,
    borderBottom: `${tokens.strokeWidthThin} solid ${slate[800]}`,
  },
  menu: { color: tokens.colorNeutralForeground2 },
  name: {
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
    whiteSpace: "nowrap",
  },
  timers: {
    display: "flex",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: tokens.spacingHorizontalXS,
    flexGrow: 1,
    minWidth: 0,
  },
});

export function TopBar({ menuOpen, onMenu }: { menuOpen: boolean; onMenu: () => void }) {
  const styles = useStyles();
  return (
    <header className={styles.bar}>
      <Button
        appearance="subtle"
        className={styles.menu}
        icon={<Icon name="menu" />}
        aria-label="Open menu"
        aria-expanded={menuOpen}
        onClick={onMenu}
      />
      <AppMark small />
      <span className={styles.name}>WorkTimer</span>
      <div className={styles.timers}>
        <RunningTimers place="phone" />
      </div>
    </header>
  );
}
