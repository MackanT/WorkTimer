/**
 * The B rail (spec next-ui-build-1, decisions 9 and 24; the mockup's variant
 * B): the app's mark and name with a collapse button, the nav (nav.ts), and at
 * the bottom the owner's update badge above the running timers
 * (timers/RunningTimers.tsx; collapsed: a timer icon with their count).
 * Collapsed it shows icons only, each named by a tooltip. On a phone the same
 * rail is the menu drawer's content, with a close button instead, and the
 * running timers sit in the top bar.
 */
import {
  Button,
  createFocusOutlineStyle,
  makeStyles,
  Menu,
  MenuGroup,
  MenuGroupHeader,
  MenuItemLink,
  MenuList,
  MenuPopover,
  MenuTrigger,
  mergeClasses,
  tokens,
  Tooltip,
} from "@fluentui/react-components";
import { useState, type ReactElement } from "react";
import { NavLink } from "react-router";
import { AMBER, slate } from "../theme";
import { RunningTimers } from "../timers/RunningTimers";
import { Icon } from "./icons";
import { dataInputHref, NAV, type DataInputItem, type NavItem } from "./nav";
import { UpdateBadge } from "./UpdateBadge";

const RAIL_WIDTH = 248;
const RAIL_COLLAPSED_WIDTH = 64;

const useStyles = makeStyles({
  rail: {
    display: "flex",
    flexDirection: "column",
    flexShrink: 0,
    boxSizing: "border-box",
    width: `${RAIL_WIDTH}px`,
    height: "100%",
    overflowX: "hidden",
    overflowY: "auto",
    backgroundColor: tokens.colorNeutralBackground3,
    borderRight: `${tokens.strokeWidthThin} solid ${slate[800]}`,
  },
  collapsed: { width: `${RAIL_COLLAPSED_WIDTH}px` },
  drawer: { width: "100%", borderRight: "none" },

  top: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
    flexShrink: 0,
    height: "56px",
    padding: "0 8px 0 16px",
  },
  topCollapsed: { justifyContent: "center", padding: 0 },
  mark: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
    width: "28px",
    height: "28px",
    borderRadius: "6px",
    backgroundColor: AMBER,
    color: slate[900],
  },
  name: {
    flexGrow: 1,
    fontSize: tokens.fontSizeBase400,
    fontWeight: tokens.fontWeightSemibold,
    color: tokens.colorNeutralForeground1,
    whiteSpace: "nowrap",
  },
  toggle: { color: tokens.colorNeutralForeground2 },
  toggleCollapsed: { width: "44px", minWidth: "44px", maxWidth: "44px", height: "40px" },

  items: {
    display: "flex",
    flexDirection: "column",
    gap: "2px",
    flexShrink: 0,
    margin: 0,
    padding: "4px 8px",
    listStyleType: "none",
  },
  itemsCollapsed: { padding: "4px 10px" },
  item: {
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "12px",
    boxSizing: "border-box",
    width: "100%",
    height: "40px",
    padding: "0 12px",
    border: "none",
    borderRadius: tokens.borderRadiusMedium,
    backgroundColor: "transparent",
    color: tokens.colorNeutralForeground2,
    fontFamily: "inherit",
    fontSize: tokens.fontSizeBase300,
    fontWeight: tokens.fontWeightRegular,
    textAlign: "left",
    textDecorationLine: "none",
    cursor: "pointer",
    ":hover": {
      backgroundColor: tokens.colorSubtleBackgroundHover,
      color: tokens.colorNeutralForeground1,
    },
    ...createFocusOutlineStyle(),
  },
  itemCollapsed: { justifyContent: "center", padding: 0 },
  // The selected item (the page shown, or Data Input while its flyout is
  // open): a lighter slate and the amber bar at its left edge.
  selected: {
    backgroundColor: tokens.colorNeutralBackground1,
    color: tokens.colorNeutralForeground1,
    fontWeight: tokens.fontWeightSemibold,
    "::before": {
      content: '""',
      position: "absolute",
      left: 0,
      top: "10px",
      bottom: "10px",
      width: "3px",
      borderRadius: "2px",
      backgroundColor: AMBER,
    },
  },
  icon: { flexShrink: 0 },
  label: {
    flexGrow: 1,
    overflow: "hidden",
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
  },

  spacer: { flexGrow: 1 },
  bottom: {
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    flexShrink: 0,
    padding: "10px 8px 12px",
    borderTop: `${tokens.strokeWidthThin} solid ${slate[800]}`,
  },
  bottomCollapsed: { alignItems: "center", padding: "10px 0 12px" },
});

export interface RailProps {
  collapsed: boolean;
  /** The desktop rail (a collapse button, the timers' place) or the phone's drawer (a close button). */
  variant?: "rail" | "drawer";
  /** Collapse or expand (the rail). */
  onToggle?: () => void;
  /** Close the drawer, also after a client-side navigation in it. */
  onClose?: () => void;
}

export function Rail({ collapsed, variant = "rail", onToggle, onClose }: RailProps) {
  const styles = useStyles();
  const drawer = variant === "drawer";
  const iconsOnly = collapsed && !drawer;
  return (
    <nav
      aria-label="Main"
      className={mergeClasses(
        styles.rail,
        iconsOnly && styles.collapsed,
        drawer && styles.drawer,
      )}
    >
      <div className={mergeClasses(styles.top, iconsOnly && styles.topCollapsed)}>
        {!iconsOnly && (
          <>
            <span className={styles.mark}>
              <Icon name="clock" size={18} strokeWidth={2.25} />
            </span>
            <span className={styles.name}>WorkTimer</span>
          </>
        )}
        {drawer ? (
          <Button
            appearance="subtle"
            className={styles.toggle}
            icon={<Icon name="close" />}
            aria-label="Close menu"
            onClick={onClose}
          />
        ) : (
          <Tooltip
            content={collapsed ? "Expand menu" : "Collapse menu"}
            relationship="label"
            positioning="after"
          >
            <Button
              appearance="subtle"
              className={mergeClasses(styles.toggle, iconsOnly && styles.toggleCollapsed)}
              icon={<Icon name={collapsed ? "expand" : "collapse"} />}
              aria-expanded={!collapsed}
              onClick={onToggle}
            />
          </Tooltip>
        )}
      </div>

      <ul className={mergeClasses(styles.items, iconsOnly && styles.itemsCollapsed)}>
        {NAV.map((item) => (
          <li key={item.key}>
            <RailEntry item={item} iconsOnly={iconsOnly} onNavigate={onClose} />
          </li>
        ))}
      </ul>

      <div className={styles.spacer} />

      <div className={mergeClasses(styles.bottom, iconsOnly && styles.bottomCollapsed)}>
        <UpdateBadge collapsed={iconsOnly} />
        {/* On a phone the running timers sit in the top bar, not in the drawer. */}
        {!drawer && <RunningTimers place={iconsOnly ? "collapsed" : "rail"} />}
      </div>
    </nav>
  );
}

/** `element`, named by a tooltip while the rail shows icons only. */
function named(element: ReactElement, label: string, iconsOnly: boolean): ReactElement {
  if (!iconsOnly) return element;
  return (
    <Tooltip content={label} relationship="label" positioning="after">
      {element}
    </Tooltip>
  );
}

function RailEntry({
  item,
  iconsOnly,
  onNavigate,
}: {
  item: NavItem;
  iconsOnly: boolean;
  onNavigate?: () => void;
}) {
  const styles = useStyles();
  const { target } = item;
  const content = (
    <>
      <Icon name={item.icon} className={styles.icon} />
      {!iconsOnly && <span className={styles.label}>{item.label}</span>}
    </>
  );
  const itemClass = mergeClasses(styles.item, iconsOnly && styles.itemCollapsed);

  if (target.kind === "menu") {
    return <DataInputEntry item={item} items={target.items} iconsOnly={iconsOnly} />;
  }
  if (target.kind === "route") {
    // Client-side, inside /next: no page load.
    return named(
      <NavLink
        to={target.to}
        className={({ isActive }) => mergeClasses(itemClass, isActive && styles.selected)}
        onClick={onNavigate}
      >
        {content}
      </NavLink>,
      item.label,
      iconsOnly,
    );
  }
  // A NiceGUI page: a plain link, so the browser loads it (decision 21).
  return named(
    <a href={target.href} className={itemClass}>
      {content}
    </a>,
    item.label,
    iconsOnly,
  );
}

/** Data Input: a flyout whose items open NiceGUI's entity dialogs (spec B11). */
function DataInputEntry({
  item,
  items,
  iconsOnly,
}: {
  item: NavItem;
  items: readonly DataInputItem[];
  iconsOnly: boolean;
}) {
  const styles = useStyles();
  const [open, setOpen] = useState(false);
  const trigger = (
    <button
      type="button"
      className={mergeClasses(
        styles.item,
        iconsOnly && styles.itemCollapsed,
        open && styles.selected,
      )}
    >
      <Icon name={item.icon} className={styles.icon} />
      {!iconsOnly && (
        <>
          <span className={styles.label}>{item.label}</span>
          <Icon name="chevron" size={16} className={styles.icon} />
        </>
      )}
    </button>
  );
  return (
    <Menu
      open={open}
      onOpenChange={(_, data) => setOpen(data.open)}
      positioning={{ position: "after", align: "top", offset: 10 }}
    >
      <MenuTrigger disableButtonEnhancement>{named(trigger, item.label, iconsOnly)}</MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuGroup>
            <MenuGroupHeader>{item.label}</MenuGroupHeader>
            {items.map((entry) => (
              <MenuItemLink
                key={entry.entity}
                href={dataInputHref(entry.entity)}
                icon={<Icon name={entry.icon} size={18} />}
              >
                {entry.label}
              </MenuItemLink>
            ))}
          </MenuGroup>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
