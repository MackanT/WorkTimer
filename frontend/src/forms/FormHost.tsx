/**
 * The Time Tracker's one open form (spec next-ui-build-2 C9): FormHost holds
 * which form is open and the item it is for, and renders it (each form draws
 * its own FormDrawer). The page's menus and buttons open forms through the
 * `openForm` it hands its children; opening one closes any other, so one form
 * is open at a time. A form opened with `{ back: true }` from another gets a
 * back arrow that returns to the one it came from.
 *
 * Each opening is a new form: what was typed into the last one is gone.
 */
import { useCallback, useState, type ReactNode } from "react";
import type { components } from "../api/schema";
import { CustomerForm } from "./CustomerForm";
import { EntryForm } from "./EntryForm";
import { PastStartForm } from "./PastStartForm";
import { ProjectForm } from "./ProjectForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];

/** A form and the item it is for. */
export type FormRequest =
  /** Add project (no project) or Update project, for one of the customer's. */
  | { kind: "project"; customer: TimeCustomer; project?: TimeProject }
  /** Add customer (no customer) or Update customer. */
  | { kind: "customer"; customer?: TimeCustomer }
  /** Add time entry, to one of the customer's projects. */
  | { kind: "entry"; customer: TimeCustomer; project: TimeProject }
  /** Start from past time, on one of the customer's projects. */
  | { kind: "pastStart"; customer: TimeCustomer; project: TimeProject };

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
  /** The page, given the function that opens a form. */
  children: (openForm: OpenForm) => ReactNode;
}

export function FormHost({ children }: FormHostProps) {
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
    const { from } = open;
    const onBack = from && (() => openForm(from));
    switch (open.form.kind) {
      case "project":
        shown = (
          <ProjectForm
            key={open.key}
            customer={open.form.customer}
            project={open.form.project}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "customer":
        shown = (
          <CustomerForm
            key={open.key}
            customer={open.form.customer}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "entry":
        shown = (
          <EntryForm
            key={open.key}
            customer={open.form.customer}
            project={open.form.project}
            onClose={close}
            onBack={onBack}
          />
        );
        break;
      case "pastStart":
        shown = (
          <PastStartForm
            key={open.key}
            customer={open.form.customer}
            project={open.form.project}
            onClose={close}
            onBack={onBack}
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
