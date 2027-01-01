/**
 * The app's one open form (spec next-ui-build-2 C9): FormHost holds which form
 * is open and the item it is for, and renders it (each form draws its own
 * FormDrawer). The shell holds it around every page (spec next-ui-build-4
 * D10, build 3's C8), so any page, and the shell's token warning, can open a
 * form: a FormOpener inside it hands its children `openForm`, through a
 * context (the lint rule forbids exporting a hook from a `.tsx`).
 *
 * Opening one form closes any other, so one form is open at a time. A form
 * opened with `{ back: true }` from another gets a back arrow that returns to
 * the one it came from, whose own back arrow then returns further: Manage
 * entries' Edit and Add time entry ("Back to the entries"), and the customer
 * form's Trackers drawer (spec next-ui-build-3, ticket 06; decision 39; C11):
 * its list and tracker form ("Back to Add customer" / "Back to Update
 * customer", "Back to Trackers").
 *
 * `back` can also name the form to return to, in place of the one open now:
 * the customer form hands itself over that way with what was typed into it
 * (`kept`), so its back arrow shows its unsaved edits again. A tracker saved
 * or deleted in a form opened from it changes what is kept: one added there
 * comes back picked for the customer (not saved) only when the form had no
 * tracker picked (decision 49, Q20; else the picked one, its projects and
 * whether the form has unsaved edits stay as they were), a renamed one stays
 * picked under its new name, and a deleted one is no longer picked. Closing a
 * form while the customer form behind it has unsaved edits asks first
 * ("Discard your changes?", decision 30), as closing the customer form would.
 *
 * Manage entries lists the entries in the page's span and range, which the
 * Time Tracker hands its FormOpener: what the cards show. The page's toolbar
 * opens forms through it too, before the cards have loaded: the Bonus drawer
 * (spec next-ui-build-3, ticket 09; decision 42; C11), opened by the "10 %"
 * button beside the Bonus switch.
 *
 * The Reports page opens the Export drawer there (spec next-ui-build-4 D11,
 * ticket 07): its toolbar's Export, with the range the page shows and its
 * customers, which the drawer starts from.
 *
 * The Board opens a work item's update drawer there (spec next-ui-build-7
 * D13, ticket 17): a card's title, a child, a Done-popup row and a tree row,
 * with the item's customer and id (ids repeat across customers). It opens the
 * add form there too (spec next-ui-build-8 D11, ticket 11), with any of a
 * customer, its tracker project, a type and a parent preset: without a
 * customer, Customer starts empty and required.
 *
 * The open form goes, as it went with the page that held the host before:
 * when the tab is signed out (the banner says why), and when another page is
 * shown (the shell's `page`, e.g. the browser's Back). A form can open again
 * after either. A page that refreshes keeps the open form and what was typed
 * into it: the host is not the page's.
 *
 * Each opening is a new form: what was typed into the last one is gone, but
 * for the customer form's edits kept across a back.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import type { components } from "../api/schema";
import { useSignedOut } from "../api/session";
import type { ReportRange } from "../reports/format";
import type { DayRange } from "../time/format";
import { AddWorkItemForm } from "./AddWorkItemForm";
import { BonusForm } from "./BonusForm";
import { CustomerForm, type CustomerDraft } from "./CustomerForm";
import { EntriesList } from "./EntriesList";
import { EntryForm } from "./EntryForm";
import { ExportForm } from "./ExportForm";
import { PastStartForm } from "./PastStartForm";
import { ProjectForm } from "./ProjectForm";
import { TrackerForm, type TrackerChange } from "./TrackerForm";
import { TrackersList } from "./TrackersList";
import { WorkItemForm } from "./WorkItemForm";

type TimeCustomer = components["schemas"]["TimeCustomer"];
type TimeProject = components["schemas"]["TimeProject"];
type TimeEntry = components["schemas"]["TimeEntry"];
type Tracker = components["schemas"]["Tracker"];
type ViewSpan = components["schemas"]["TimeView"]["span"];

/** The back arrow's name in a form opened from Manage entries. */
export const BACK_TO_ENTRIES = "Back to the entries";
/** The back arrow's name in a form opened from the customer form. */
export const BACK_TO_ADD_CUSTOMER = "Back to Add customer";
export const BACK_TO_UPDATE_CUSTOMER = "Back to Update customer";
/** The back arrow's name in a tracker form opened from the Trackers list. */
export const BACK_TO_TRACKERS = "Back to Trackers";

/** A form and the item it is for. */
export type FormRequest =
  /** Add project (no project) or Update project, for one of the customer's. */
  | { kind: "project"; customer: TimeCustomer; project?: TimeProject }
  /**
   * Add customer (no customer) or Update customer; with `kept`, what was
   * typed into it before it opened another form.
   */
  | { kind: "customer"; customer?: TimeCustomer; kept?: CustomerDraft }
  /** Add time entry, to one of the customer's projects; with an entry, Edit that one. */
  | { kind: "entry"; customer: TimeCustomer; project: TimeProject; entry?: TimeEntry }
  /** Start from past time, on one of the customer's projects. */
  | { kind: "pastStart"; customer: TimeCustomer; project: TimeProject }
  /** Manage entries: one of the customer's projects' finished entries in the page's range. */
  | { kind: "entries"; customer: TimeCustomer; project: TimeProject }
  /** The Trackers list. */
  | { kind: "trackers" }
  /** Add tracker (no tracker) or Update tracker. */
  | { kind: "tracker"; tracker?: Tracker }
  /** The Bonus drawer: the current bonus, its history and Change bonus. */
  | { kind: "bonus" }
  /**
   * The Export drawer, from the Reports page: the range it shows (none before
   * its first report) and its customers (none: all), which the drawer starts from.
   */
  | { kind: "export"; range?: ReportRange; customers?: number[] }
  /** A work item's update drawer, from the Board: its customer's key and its id there. */
  | { kind: "workItem"; customerId: number; id: number }
  /**
   * The add form, from the Board: the customer's key (none: Customer starts
   * empty and required), one of its tracker projects, the type and the parent
   * (an item's id in the customer's tracker) preset.
   */
  | { kind: "addWorkItem"; customerId?: number; project?: string; type?: string; parent?: number };

export interface OpenFormOptions {
  /**
   * The form open now is where the new one's back arrow returns. A form in
   * place of `true` takes the open one's place there: the customer form as
   * it stands, with what was typed into it.
   */
  back?: boolean | FormRequest;
}

/** Opens a form in place of any other. */
export type OpenForm = (form: FormRequest, options?: OpenFormOptions) => void;

interface Open {
  form: FormRequest;
  /** Where its back arrow returns: the form it was opened from, with its own way back. */
  from?: Open;
  /** Each opening's own, so a form opened again starts afresh. */
  key: number;
}

/** The back arrow's name in a form opened from `from` ("Back" unless said). */
function backLabelFor(from: FormRequest | undefined): string | undefined {
  switch (from?.kind) {
    case "entries":
      return BACK_TO_ENTRIES;
    case "customer":
      return from.customer ? BACK_TO_UPDATE_CUSTOMER : BACK_TO_ADD_CUSTOMER;
    case "trackers":
      return BACK_TO_TRACKERS;
    default:
      return undefined;
  }
}

/** The forms behind `open`, nearest first: where its back arrows lead. */
function behind(open: Open): Open[] {
  const forms: Open[] = [];
  for (let from = open.from; from; from = from.from) forms.push(from);
  return forms;
}

/** The customer form, as kept, has a tracker picked (its own or one chosen). */
function hasTracker(kept: CustomerDraft | undefined): boolean {
  return (kept?.tracker ?? null) !== null;
}

/** What the customer form keeps after a tracker change made in a form opened from it. */
function keptAfter(kept: CustomerDraft | undefined, change: TrackerChange): CustomerDraft {
  const draft = kept ?? { edits: {}, dirty: false, tracker: null };
  // The tracker chosen in the form; without one the customer's own is picked.
  const chosen = draft.edits.tracker;
  const pick = (tracker: string | null): CustomerDraft => ({
    ...draft,
    tracker,
    edits: { ...draft.edits, tracker: { tracker, project: "", extras: [] } },
  });
  switch (change.kind) {
    case "added":
      // Added from the customer form: picked for it, not saved yet, only when it
      // had none (Q20); a picked one stays with its projects, the edits as they were.
      if (hasTracker(draft)) return draft;
      return { ...pick(change.name), dirty: true };
    case "updated": {
      // Renamed: still picked, its projects as they were.
      if (draft.tracker !== change.from) return draft;
      const renamed = { ...draft, tracker: change.name };
      if (!chosen) return renamed;
      return { ...renamed, edits: { ...draft.edits, tracker: { ...chosen, tracker: change.name } } };
    }
    case "deleted":
      // Picked no more; the customer's own is taken off it by the server.
      if (draft.tracker !== change.name) return draft;
      return chosen ? pick(null) : { ...draft, tracker: null };
  }
}

/** The forms back from `open` with what a customer form among them keeps changed. */
function withChange(open: Open, change: TrackerChange): Open {
  const form: FormRequest =
    open.form.kind === "customer"
      ? { ...open.form, kept: keptAfter(open.form.kept, change) }
      : open.form;
  return { ...open, form, from: open.from && withChange(open.from, change) };
}

/** The page's span and its days (what the Time Tracker's cards show): Manage entries' range. */
interface PageRange {
  span: ViewSpan;
  range: DayRange;
}

/** What a FormOpener reaches of the FormHost around it. */
interface Host {
  openForm: OpenForm;
  /** The page's span and days while it shows them; null once it no longer does. */
  setPageRange: (range: PageRange | null) => void;
}

const HostContext = createContext<Host | null>(null);

export interface FormHostProps {
  /** The page shown (its path): when another is shown, the open form goes. */
  page?: string;
  /** The shell and its page: a FormOpener anywhere inside opens forms here. */
  children: ReactNode;
}

export function FormHost({ page, children }: FormHostProps) {
  const [open, setOpen] = useState<Open | null>(null);
  // The span and days of the page shown, from its FormOpener: Manage entries' range.
  const [pageRange, setPageRange] = useState<PageRange | null>(null);

  // Signed out, or another page shown: the open form goes, as it went with its page.
  const signedOut = useSignedOut();
  const [seen, setSeen] = useState({ page, signedOut });
  if (seen.page !== page || seen.signedOut !== signedOut) {
    setSeen({ page, signedOut });
    setOpen(null);
  }

  const openForm = useCallback<OpenForm>((form, options = {}) => {
    setOpen((current) => {
      const { back } = options;
      let from: Open | undefined;
      if (back && current) from = back === true ? current : { ...current, form: back };
      return { form, from, key: (current?.key ?? 0) + 1 };
    });
  }, []);
  const close = useCallback(() => setOpen(null), []);
  // Back to the form the open one came from, with its own way back.
  const goBack = useCallback(
    () => setOpen((current) => (current?.from ? { ...current.from, key: current.key + 1 } : null)),
    [],
  );
  // A tracker saved or deleted: back, with what the customer form keeps changed; else closed.
  const trackerDone = useCallback(
    (change: TrackerChange) =>
      setOpen((current) =>
        current?.from ? { ...withChange(current.from, change), key: current.key + 1 } : null,
      ),
    [],
  );

  let shown: ReactNode = null;
  if (open) {
    const { form, from } = open;
    const onBack = from && goBack;
    const backLabel = backLabelFor(from?.form);
    const forms = behind(open);
    // A customer form behind this one with no tracker picked: a tracker added here is
    // picked for it (Q20).
    const picksForCustomer = forms.some(
      (other) => other.form.kind === "customer" && !hasTracker(other.form.kept),
    );
    // Its unsaved edits: closing asks first.
    const closeAsks = forms.some(
      (other) => other.form.kind === "customer" && (other.form.kept?.dirty ?? false),
    );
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
            kept={form.kept}
            onClose={close}
            onBack={onBack}
            onOpenTrackers={(kept, how) =>
              openForm(how === "add" ? { kind: "tracker" } : { kind: "trackers" }, {
                back: { ...form, kept },
              })
            }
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
        // Opened from a card: the page has its span and days then.
        if (!pageRange) break;
        shown = (
          <EntriesList
            key={open.key}
            customer={form.customer}
            project={form.project}
            span={pageRange.span}
            range={pageRange.range}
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
      case "trackers":
        shown = (
          <TrackersList
            key={open.key}
            onClose={close}
            onBack={onBack}
            backLabel={backLabel}
            closeAsks={closeAsks}
            onOpen={(tracker) => openForm({ kind: "tracker", tracker }, { back: true })}
            onAdd={() => openForm({ kind: "tracker" }, { back: true })}
          />
        );
        break;
      case "tracker":
        shown = (
          <TrackerForm
            key={open.key}
            tracker={form.tracker}
            onClose={close}
            onBack={onBack}
            backLabel={backLabel}
            closeAsks={closeAsks}
            picksForCustomer={picksForCustomer}
            onDone={trackerDone}
          />
        );
        break;
      case "bonus":
        shown = <BonusForm key={open.key} onClose={close} />;
        break;
      case "export":
        shown = (
          <ExportForm
            key={open.key}
            range={form.range}
            customers={form.customers}
            onClose={close}
          />
        );
        break;
      case "workItem":
        shown = (
          <WorkItemForm
            key={open.key}
            item={{ customerId: form.customerId, id: form.id }}
            onClose={close}
          />
        );
        break;
      case "addWorkItem":
        shown = (
          <AddWorkItemForm
            key={open.key}
            customerId={form.customerId}
            project={form.project}
            type={form.type}
            parent={form.parent}
            onClose={close}
          />
        );
        break;
    }
  }

  const host = useMemo<Host>(() => ({ openForm, setPageRange }), [openForm]);
  return (
    <HostContext value={host}>
      {children}
      {shown}
    </HostContext>
  );
}

export interface FormOpenerProps {
  /**
   * The page's span and its days (what the Time Tracker's cards show), for
   * Manage entries while this is drawn. None before the cards have loaded,
   * when no card can open it, and on a page without them.
   */
  span?: ViewSpan;
  range?: DayRange;
  /** Given the function that opens a form in the FormHost around it. */
  children: (openForm: OpenForm) => ReactNode;
}

/** Opens forms in the FormHost around it (the shell's): its children get `openForm`. */
export function FormOpener({ span, range, children }: FormOpenerProps) {
  const host = useContext(HostContext);
  const setRange = host?.setPageRange;
  const start = range?.start;
  const end = range?.end;
  useEffect(() => {
    if (!setRange || !span || !start || !end) return;
    setRange({ span, range: { start, end } });
    return () => setRange(null);
  }, [setRange, span, start, end]);
  if (!host) throw new Error("A FormOpener needs a FormHost around it");
  return children(host.openForm);
}
