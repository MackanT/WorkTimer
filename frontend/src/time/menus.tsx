/**
 * The ⋮ menus of the Time Tracker (spec next-ui-build-2 C10, decision 29): a
 * Fluent Menu behind a ⋮ MenuButton on each project row ("<project> menu")
 * and on each card's header ("<customer> menu"); no right-click. Their items
 * open forms through the page's FormHost, and Disable its confirmation, a
 * small dialog of the menu's own (DisableDialog, decision 30), drawn in red.
 *
 * Decision 29's order, as each ticket adds its items — the project's: Add
 * time entry, Start from past time, Manage entries, a divider, Update
 * project, Disable project; the customer's: Update customer, Add project,
 * Disable customer. Ticket 02 has Update project and Add project, ticket 03
 * Disable project and Disable customer, ticket 04 Update customer, ticket 06
 * Add time entry and the divider, ticket 07 Start from past time, ticket 08
 * Manage entries.
 *
 * In Edit order (C18) both are disabled: the ⋮ stays where it is, focusable,
 * titled "Not while editing the order", and opens nothing.
 *
 * Build 3 (spec next-ui-build-3, ticket 04; decision 43): the customer's gets
 * "Enable a project (N)" after Add project when the customer has N disabled
 * projects (GET /api/time's `disabled_projects`). It unfolds them inside the
 * menu, on a phone too, without closing it; a click on one enables it at once
 * (POST /api/projects/{id}/enable, with a request id: C2), no question asked,
 * closes the menu and notifies "<name> enabled again", and the cards load
 * again with it. A failure says so in a notification.
 */
import {
  makeStyles,
  Menu,
  MenuButton,
  MenuDivider,
  MenuItem,
  menuItemClassNames,
  MenuList,
  MenuPopover,
  MenuTrigger,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorMessage } from "../api/client";
import type { components } from "../api/schema";
import { SignedOutError } from "../api/session";
import { DisableDialog } from "../forms/DisableDialog";
import type { OpenForm } from "../forms/FormHost";
import { Icon } from "../shell/icons";
import { notify } from "../shell/notify";
import { useRequestId } from "../timers/useTimers";
import { NOT_WHILE_EDITING } from "./EditOrder";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

export const ADD_TIME_ENTRY = "Add time entry";
export const START_FROM_PAST_TIME = "Start from past time";
export const MANAGE_ENTRIES = "Manage entries";
export const UPDATE_PROJECT = "Update project";
export const ADD_PROJECT = "Add project";
export const UPDATE_CUSTOMER = "Update customer";
export const DISABLE_PROJECT = "Disable project";
export const DISABLE_CUSTOMER = "Disable customer";

/** The customer menu's item that unfolds its `count` disabled projects. */
function enableAProjectText(count: number): string {
  return `Enable a project (${count})`;
}

const DANGER = tokens.colorPaletteRedForeground1;

const useStyles = makeStyles({
  button: {
    flexShrink: 0,
    minWidth: "28px",
    color: tokens.colorNeutralForeground2,
  },
  danger: {
    color: DANGER,
    ":hover": { color: DANGER, [`& .${menuItemClassNames.icon}`]: { color: DANGER } },
    ":hover:active": { color: DANGER, [`& .${menuItemClassNames.icon}`]: { color: DANGER } },
    [`& .${menuItemClassNames.icon}`]: { color: DANGER },
  },
  // A disabled project, unfolded under "Enable a project": indented.
  unfolded: { paddingLeft: "36px" },
  chevron: { transform: "rotate(90deg)" },
  chevronUp: { transform: "rotate(-90deg)" },
});

/**
 * Enables one of the customer's disabled projects again, `mutate(projectId)`,
 * with a request id (C2): a retry of the same project after a network error
 * sends the lost request's. The callbacks are the mutation's own, so they run
 * after the menu has closed; afterwards the cards and the customer's projects
 * load again. (Add project's list does the same in ProjectForm.tsx.)
 */
function useEnableProject(customerId: number) {
  const queryClient = useQueryClient();
  const requestId = useRequestId();
  return useMutation({
    mutationFn: (projectId: number) =>
      api.post("/api/projects/{project_id}/enable", {
        path: { project_id: projectId },
        body: requestId.stamp(`POST /api/projects/${projectId}/enable`, {}),
      }),
    onSuccess: (project) => notify(`${project.name} enabled again`, "success"),
    onError: (failure) => {
      // A signed-out tab says so in its banner.
      if (!(failure instanceof SignedOutError)) notify(errorMessage(failure), "error");
    },
    onSettled: (_, error) => {
      requestId.settle(error);
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: ["time"] }),
        queryClient.invalidateQueries({ queryKey: ["customer-projects", customerId] }),
      ]);
    },
  });
}

/**
 * The ⋮ that opens a menu, named "<name> menu": an element, not a component of
 * its own, so MenuTrigger hands it its ref and handlers. Disabled (Edit order)
 * it keeps the focus it can take, and its title says why.
 */
function moreButton(name: string, size: number, className: string, disabled = false) {
  return (
    <MenuButton
      appearance="subtle"
      size="small"
      className={className}
      icon={<Icon name="more" size={size} strokeWidth={3} />}
      menuIcon={null}
      aria-label={`${name} menu`}
      title={disabled ? NOT_WHILE_EDITING : "More"}
      disabledFocusable={disabled}
    />
  );
}

export interface ProjectMenuProps {
  customer: TimeCustomer;
  project: TimeProject;
  onOpenForm: OpenForm;
  /** Edit order: the ⋮ opens nothing (C18). */
  disabled?: boolean;
}

/** A project row's ⋮ menu. */
export function ProjectMenu({ customer, project, onOpenForm, disabled }: ProjectMenuProps) {
  const styles = useStyles();
  const [disabling, setDisabling] = useState(false);
  if (disabled) return moreButton(project.name, 16, styles.button, true);
  return (
    <>
      <Menu positioning={{ position: "below", align: "end" }}>
        <MenuTrigger disableButtonEnhancement>
          {moreButton(project.name, 16, styles.button)}
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem
              icon={<Icon name="addCircle" size={18} />}
              onClick={() => onOpenForm({ kind: "entry", customer, project })}
            >
              {ADD_TIME_ENTRY}
            </MenuItem>
            <MenuItem
              icon={<Icon name="history" size={18} />}
              onClick={() => onOpenForm({ kind: "pastStart", customer, project })}
            >
              {START_FROM_PAST_TIME}
            </MenuItem>
            <MenuItem
              icon={<Icon name="notes" size={18} />}
              onClick={() => onOpenForm({ kind: "entries", customer, project })}
            >
              {MANAGE_ENTRIES}
            </MenuItem>
            <MenuDivider />
            <MenuItem
              icon={<Icon name="edit" size={18} />}
              onClick={() => onOpenForm({ kind: "project", customer, project })}
            >
              {UPDATE_PROJECT}
            </MenuItem>
            <MenuItem
              className={styles.danger}
              icon={<Icon name="block" size={18} />}
              onClick={() => setDisabling(true)}
            >
              {DISABLE_PROJECT}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
      {disabling && (
        <DisableDialog
          target={{ kind: "project", customer, project }}
          onClose={() => setDisabling(false)}
        />
      )}
    </>
  );
}

export interface CustomerMenuProps {
  customer: TimeCustomer;
  onOpenForm: OpenForm;
  /** Edit order: the ⋮ opens nothing (C18). */
  disabled?: boolean;
}

/** A card header's ⋮ menu. */
export function CustomerMenu({ customer, onOpenForm, disabled }: CustomerMenuProps) {
  const styles = useStyles();
  const [disabling, setDisabling] = useState(false);
  // "Enable a project" unfolded; folded again whenever the menu closes.
  const [unfolded, setUnfolded] = useState(false);
  const enable = useEnableProject(customer.id);
  const off = customer.disabled_projects ?? [];
  if (disabled) return moreButton(customer.name, 18, styles.button, true);
  return (
    <>
      <Menu
        positioning={{ position: "below", align: "end" }}
        onOpenChange={(_, data) => {
          if (!data.open) setUnfolded(false);
        }}
      >
        <MenuTrigger disableButtonEnhancement>
          {moreButton(customer.name, 18, styles.button)}
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem
              icon={<Icon name="edit" size={18} />}
              onClick={() => onOpenForm({ kind: "customer", customer })}
            >
              {UPDATE_CUSTOMER}
            </MenuItem>
            <MenuItem
              icon={<Icon name="plus" size={18} />}
              onClick={() => onOpenForm({ kind: "project", customer })}
            >
              {ADD_PROJECT}
            </MenuItem>
            {off.length > 0 && (
              <MenuItem
                icon={<Icon name="history" size={18} />}
                secondaryContent={
                  <Icon
                    name="chevron"
                    size={16}
                    className={mergeClasses(styles.chevron, unfolded && styles.chevronUp)}
                  />
                }
                aria-expanded={unfolded}
                persistOnClick
                onClick={() => setUnfolded((open) => !open)}
              >
                {enableAProjectText(off.length)}
              </MenuItem>
            )}
            {unfolded &&
              off.map((project) => (
                <MenuItem
                  key={project.id}
                  className={styles.unfolded}
                  icon={<Icon name="plus" size={16} />}
                  aria-label={`Enable ${project.name}`}
                  onClick={() => enable.mutate(project.id)}
                >
                  {project.name}
                </MenuItem>
              ))}
            <MenuItem
              className={styles.danger}
              icon={<Icon name="block" size={18} />}
              onClick={() => setDisabling(true)}
            >
              {DISABLE_CUSTOMER}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
      {disabling && (
        <DisableDialog
          target={{ kind: "customer", customer }}
          onClose={() => setDisabling(false)}
        />
      )}
    </>
  );
}
