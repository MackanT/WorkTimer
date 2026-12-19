/**
 * The Time Tracker's one open form (spec next-ui-build-2 C9): FormHost holds
 * which form is open and the item it is for, and renders it (each form draws
 * its own FormDrawer). The page's menus and buttons open forms through the
 * `openForm` it hands its children; opening one closes any other, so one form
 * is open at a time. A form opened with `{ back: true }` from another gets a
 * back arrow that returns to the one it came from: Manage entries' Edit and
 * Add time entry ("Back to the entries").
 *
 * Manage entries lists the entries in the page's span and range, which the
 * page hands FormHost: what the cards show.
 *
 * Each opening is a new form: what was typed into the last one is gone.
 */
import { useCallback, useState, type ReactNode } from "react";
import type { components } from "../api/schema";
import type { DayRange } from "../time/format";
import { CustomerForm } from "./CustomerForm";
import { EntriesList } from "./EntriesList";
import { EntryForm } from "./EntryForm";
import { PastStartForm } from "./PastStartForm";
import { ProjectForm } from "./ProjectForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
type TimeEntry = components["schemas"]["TimeEntry"];
type ViewSpan = components["schemas"]["TimeView"]["span"];

/** The back arrow's name in a form opened from Manage entries. */
export const BACK_TO_ENTRIES = "Back to the entries";

/** A form and the item it is for. */
export type FormRequest =
  /** Add project (no project) or Update project, for one of the customer's. */
  | { kind: "project"; customer: TimeCustomer; project?: TimeProject }
  /** Add customer (no customer) or Update customer. */
  | { kind: "customer"; customer?: TimeCustomer }
  /** Add time entry, to one of the customer's projects; with an entry, Edit that one. */
  | { kind: "entry"; customer: TimeCustomer; project: TimeProject; entry?: TimeEntry }
  /** Start from past time, on one of the customer's projects. */
  | { kind: "pastStart"; customer: TimeCustomer; project: TimeProject }
  /** Manage entries: one of the customer's projects' finished entries in the page's range. */
  | { kind: "entries"; customer: TimeCustomer; project: TimeProject };

export interface OpenFormOptions {
  /** The form open now is where the new one's back arrow returns. */
  back?: boolean;
}

/** Opens a form in place of any other. */
export type OpenForm = (form: FormRequest, options?: OpenFormOptions) => void;

interface Open {
  form: FormRequest;
  /** Where its back arrow returns: the form it was opened from. */
  from?: FormRequest;
  /** Each opening's own, so a form opened again starts afresh. */
  key: number;
}

export interface FormHostProps {
  /** The page's span and its days (what the cards show): Manage entries' range. */
  span: ViewSpan;
  range: DayRange;
  /** The page, given the function that opens a form. */
  children: (openForm: OpenForm) => ReactNode;
}

export function FormHost({ span, range, children }: FormHostProps) {
  const [open, setOpen] = useState<Open | null>(null);

  const openForm = useCallback<OpenForm>((form, options = {}) => {
    setOpen((current) => ({
      form,
      from: options.back ? current?.form : undefined,
      key: (current?.key ?? 0) + 1,
    }));
  }, []);
  const close = useCallback(() => setOpen(null), []);

  let shown: ReactNode = null;
  if (open) {
    const { form, from } = open;
    const onBack = from && (() => openForm(from));
    const backLabel = from?.kind === "entries" ? BACK_TO_ENTRIES : undefined;
    switch (form.kind) {
      case "project":
        shown = (
          <ProjectForm
            key={open.key}
            customer={form.customer}
            project={form.project}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "customer":
        shown = (
          <CustomerForm
            key={open.key}
            customer={form.customer}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "entry":
        shown = (
          <EntryForm
            key={open.key}
            customer={form.customer}
            project={form.project}
            entry={form.entry}
            onClose={close}
            onBack={onBack}
            backLabel={backLabel}
          />
        );
        break;
      case "pastStart":
        shown = (
          <PastStartForm
            key={open.key}
            customer={form.customer}
            project={form.project}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "entries":
        shown = (
          <EntriesList
            key={open.key}
            customer={form.customer}
            project={form.project}
            span={span}
            range={range}
            onClose={close}
            onEdit={(entry) =>
              openForm({ kind: "entry", customer: form.customer, project: form.project, entry }, {
                back: true,
              })
            }
            onAdd={() =>
              openForm({ kind: "entry", customer: form.customer, project: form.project }, {
                back: true,
              })
            }
          />
        );
        break;
    }
  }

  return (
    <>
      {children(openForm)}
      {shown}
    </>
  );
}
