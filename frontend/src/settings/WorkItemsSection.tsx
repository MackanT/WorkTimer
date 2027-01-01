/**
 * Settings › Work items (spec next-ui-build-8 D15; decision 57's Q1–Q3, Q15;
 * the mockup's "Build 8" section): the work-item settings NiceGUI keeps on
 * its Settings' Trackers tab, as cards under the title "Work items" and the
 * description "Form defaults, templates, contacts" SettingsPage.tsx shows,
 * one under another at every width, a phone's included:
 *
 * - **Form defaults** (FormDefaultsCard.tsx, ticket 16): what a new work item
 *   starts with, per tracker and type.
 * - **Description templates** (TemplatesCard.tsx, ticket 17): the text a new
 *   work item's description starts with, per level.
 * - **Contacts and assignees** (ContactsCard.tsx, ticket 18): the people the
 *   add form offers, per customer linked to a tracker, with Fetch members
 *   (FetchMembersDialog.tsx) and the default assignee.
 *
 * Each card is a file of its own, with its own test. Every save goes through
 * src/work_item_settings.py, as NiceGUI's cards' do, so both apps show the
 * same settings. The section, with its cards, is a chunk of its
 * own (SettingsPage.tsx's lazy()).
 */
import { makeStyles } from "@fluentui/react-components";
import { ContactsCard } from "./ContactsCard";
import { FormDefaultsCard } from "./FormDefaultsCard";
import { TemplatesCard } from "./TemplatesCard";

const useStyles = makeStyles({
  cards: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
    minWidth: 0,
  },
});

export function WorkItemsSection() {
  const styles = useStyles();
  return (
    <div className={styles.cards}>
      <FormDefaultsCard />
      <TemplatesCard />
      <ContactsCard />
    </div>
  );
}
