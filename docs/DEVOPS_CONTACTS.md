# Tracker contacts

`config/devops_contacts.yml` stores per-customer **contacts** and **assignees** used in the work-item forms (both Azure DevOps and Jira). All management is done from **Settings → Trackers → Contacts** inside WorkTimer — you never need to edit the file by hand.

#### Data shape

Each customer entry contains:

- `contacts`: delivery contact names (free-form strings, offered in the *Contact person* field)
- `assignees`: people the tracker can assign work to — display names or emails, whatever your tracker accepts
- `default_assignee` (optional): pre-selected assignee — must be one of the values in `assignees`; removing that person from the assignees clears it

```yaml
customers:
  "Customer A":
    contacts:
      - "John Doe"
      - "Jane Smith"
    assignees:
      - "dev1@company.com"
      - "Dev Two"
    default_assignee: "dev1@company.com"

  "Customer B":
    contacts:
      - "Anne Example"
    assignees:
      - "ops@customerb.com"
    default_assignee: "ops@customerb.com"
```

#### Managing contacts

Open **Settings → Trackers** and scroll to the **Contacts** card. Pick a customer in the dropdown; the detail below shows three sections:

- **Contacts** — type a name and press the add button; click ✕ on a chip to remove
- **Assignees** — type a value and press the add button, **or press the cloud button** to fetch the tracker's members and tick the ones to import. On Azure DevOps it lists the people in every team of each of the customer's tracker projects (its main one and any more), however many teams and members they have, each person once; a project whose teams can't be read is left out, with a warning in the log
- **Default Assignee** — pick from the assignees dropdown and save; removing that person from the assignees leaves the customer without a default

Changes take effect immediately (no restart needed). Each change to a customer's lists rewrites only that customer's entry, in the file as it is then, so changes made in two tabs at once both stay.

- **Add customer** — button next to the dropdown; the name is free-form and does not need to match the database
- **Delete customer** — the 🗑 button at the top of the detail section
- **Reset to defaults** — the ↺ button next to the dropdown restores the file from the bundled template

**Renaming a customer** (*Data Input → Customers → Update*, or the new front end's customer form) takes its contacts, assignees and default assignee to the new name. When the new name already has an entry of its own, that entry stays, the old name's stays where it is, and your log says so.

#### In the new front end

With the new front end switched on (`WORKTIMER_NEXT_UI=1`, off on the hosted WorkTimer), **Settings › Work items → Contacts and assignees** edits the same file: pick a customer linked to a tracker, then add or remove (✕) its contacts and assignees, import assignees with **Fetch members** (the people already added are ticked and locked), and pick the **Default assignee**, saved as you choose it. Its card has no Add customer, Delete customer or Reset to defaults: those stay in the old Settings.

#### Troubleshooting

**Q: A customer is missing from the contacts panel**

- The list holds every customer linked to a tracker (*Data Input → Customers → Update*), plus any other customer already in the file — a customer's entry is written to the file on its first edit.
- A customer with no tracker, or a disabled one, shows only once it's in the file: add it with the **Add customer** button.

**Q: Assignee dropdown is empty when creating a work item**

- Select the customer under Settings → Trackers → Contacts and add at least one assignee — the cloud button imports them from the tracker in one go.

**Q: Changes don't appear after editing**

- Changes made in Settings are saved instantly. If you edited the YAML file directly, restart the application.
