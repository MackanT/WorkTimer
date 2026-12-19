/**
 * The ⋮ menus of the Time Tracker (spec next-ui-build-2 C10, decision 29): a
 * Fluent Menu behind a ⋮ MenuButton on each project row ("<project> menu")
 * and on each card's header ("<customer> menu"); no right-click. Their items
 * open forms through the page's FormHost.
 *
 * Decision 29's order, as each ticket adds its items — the project's: Add
 * time entry, Start from past time, Manage entries, a divider, Update
 * project, Disable project; the customer's: Update customer, Add project,
 * Disable customer. Ticket 02 has Update project and Add project.
 */
import {
  makeStyles,
  Menu,
  MenuButton,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  tokens,
} from "@fluentui/react-components";
import type { components } from "../api/schema";
import type { OpenForm } from "../forms/FormHost";
import { Icon } from "../shell/icons";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

export const UPDATE_PROJECT = "Update project";
export const ADD_PROJECT = "Add project";

const useStyles = makeStyles({
  button: {
    flexShrink: 0,
    minWidth: "28px",
    color: tokens.colorNeutralForeground2,
  },
});

/**
 * The ⋮ that opens a menu, named "<name> menu": an element, not a component of
 * its own, so MenuTrigger hands it its ref and handlers.
 */
function moreButton(name: string, size: number, className: string) {
  return (
    <MenuButton
      appearance="subtle"
      size="small"
      className={className}
      icon={<Icon name="more" size={size} strokeWidth={3} />}
      menuIcon={null}
      aria-label={`${name} menu`}
      title="More"
    />
  );
}

export interface ProjectMenuProps {
  customer: TimeCustomer;
  project: TimeProject;
  onOpenForm: OpenForm;
}

/** A project row's ⋮ menu. */
export function ProjectMenu({ customer, project, onOpenForm }: ProjectMenuProps) {
  const styles = useStyles();
  return (
    <Menu positioning={{ position: "below", align: "end" }}>
      <MenuTrigger disableButtonEnhancement>
        {moreButton(project.name, 16, styles.button)}
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<Icon name="edit" size={18} />}
            onClick={() => onOpenForm({ kind: "project", customer, project })}
          >
            {UPDATE_PROJECT}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}

export interface CustomerMenuProps {
  customer: TimeCustomer;
  onOpenForm: OpenForm;
}

/** A card header's ⋮ menu. */
export function CustomerMenu({ customer, onOpenForm }: CustomerMenuProps) {
  const styles = useStyles();
  return (
    <Menu positioning={{ position: "below", align: "end" }}>
      <MenuTrigger disableButtonEnhancement>
        {moreButton(customer.name, 18, styles.button)}
      </MenuTrigger>
      <MenuPopover>
        <MenuList>
          <MenuItem
            icon={<Icon name="plus" size={18} />}
            onClick={() => onOpenForm({ kind: "project", customer })}
          >
            {ADD_PROJECT}
          </MenuItem>
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
