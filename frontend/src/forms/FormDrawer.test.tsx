import { Button, Field, FluentProvider, Input } from "@fluentui/react-components";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../api/client";
import type { components } from "../api/schema";
import { PHONE_QUERY } from "../shell/nav";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { CustomerForm } from "./CustomerForm";
import {
  ADD_TITLE as TAG_ADD_TITLE,
  DISCARD_TITLE as TAG_DISCARD_TITLE,
  TagDrawer,
} from "../settings/TagDrawer";
import {
  DISCARD,
  FormDrawer,
  KEEP_EDITING,
  type Confirmation,
  type FormDrawerProps,
} from "./FormDrawer";
import { ProjectForm } from "./ProjectForm";

type Props = Partial<FormDrawerProps>;
type TimeCustomer = components["schemas"]["TimeCustomer"];

/** A drawer with a Save button in its footer; `onClose` unmounts it, as FormHost does. */
function Host({ onClose, children = <p>The form</p>, ...props }: Props) {
  const [open, setOpen] = useState(true);
  if (!open) return null;
  return (
    <FormDrawer
      title="Add project"
      sub="Acme"
      dirty={false}
      footer={<Button appearance="primary">Save</Button>}
      onClose={() => {
        onClose?.();
        setOpen(false);
      }}
      {...props}
    >
      {children}
    </FormDrawer>
  );
}

function renderDrawer(props: Props = {}) {
  const onClose = vi.fn();
  const result = render(
    <FluentProvider theme={theme}>
      <Host onClose={onClose} {...props} />
    </FluentProvider>,
  );
  return { onClose, rerender: result.rerender };
}

/** The drawer's own controls (Fluent's focus manager may mark it aria-hidden). */
function inside(drawer: HTMLElement) {
  return {
    button: (name: string) => within(drawer).getByRole("button", { name, hidden: true }),
    queryButton: (name: string) => within(drawer).queryByRole("button", { name, hidden: true }),
    question: () => within(drawer).queryByRole("alertdialog", { hidden: true }),
  };
}

/** The phone layout (below 700 px) for this test. */
function stubPhone(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === PHONE_QUERY && phone,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the form drawer", () => {
  it("shows its title, the customer with its dot, the form and the footer's buttons", async () => {
    renderDrawer({ dot: "#38bdf8" });

    const drawer = await findOverlay("Add project");
    expect(drawer).toHaveAttribute("aria-modal", "true");
    expect(within(drawer).getByRole("heading", { name: "Add project", hidden: true }))
      .toBeInTheDocument();
    expect(drawer).toHaveTextContent("Acme");
    expect(drawer.querySelector("[data-dot]")).toHaveStyle({ backgroundColor: "#38bdf8" });
    expect(within(drawer).getByText("The form")).toBeInTheDocument();
    expect(inside(drawer).button("Save")).toBeInTheDocument();
    expect(inside(drawer).queryButton("Back")).not.toBeInTheDocument();
  });

  it("has no dot for a customer without a colour", async () => {
    renderDrawer({ dot: null });

    const drawer = await findOverlay("Add project");
    expect(drawer.querySelector("[data-dot]")).toBeNull();
    expect(drawer).toHaveTextContent("Acme");
  });

  it("is 440 px wide, 480 px when asked, and the whole screen on a phone", async () => {
    stubPhone(false);
    const { rerender } = renderDrawer();
    expect((await findOverlay("Add project")).style.width).toBe("440px");

    rerender(
      <FluentProvider theme={theme}>
        <Host width={480} />
      </FluentProvider>,
    );
    expect((await findOverlay("Add project")).style.width).toBe("480px");
  });

  it("covers the whole screen at phone width", async () => {
    stubPhone(true);
    renderDrawer({ width: 480 });

    expect((await findOverlay("Add project")).style.width).toBe("100vw");
  });

  describe("closing without changes", () => {
    it("closes at once with ✕", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer();

      await user.click(inside(await findOverlay("Add project")).button("Close"));

      expect(onClose).toHaveBeenCalledOnce();
      expect(anyOverlay()).toBeNull();
    });

    it("closes at once with Esc", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer();
      inside(await findOverlay("Add project")).button("Close").focus();

      await user.keyboard("{Escape}");

      expect(onClose).toHaveBeenCalledOnce();
    });

    it("closes at once with a click beside it", async () => {
      const { onClose } = renderDrawer();
      await findOverlay("Add project");

      const backdrop = document.querySelector(".fui-OverlayDrawer__backdrop");
      expect(backdrop).not.toBeNull();
      fireEvent.click(backdrop!);

      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  describe("closing with changes", () => {
    it("asks Discard your changes? in the footer, in place of its buttons", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));

      expect(onClose).not.toHaveBeenCalled();
      const question = inside(drawer).question();
      expect(question).toHaveAccessibleName("Discard your changes?");
      expect(inside(drawer).queryButton("Save")).not.toBeInTheDocument();
      expect(within(question!).getByRole("button", { name: "Keep editing", hidden: true }))
        .toHaveFocus();
      expect(within(question!).getByRole("button", { name: "Discard", hidden: true }))
        .toBeInTheDocument();
    });

    it("keeps the form on Keep editing", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true });
      const drawer = await findOverlay("Add project");
      await user.click(inside(drawer).button("Close"));

      await user.click(inside(drawer).button("Keep editing"));

      expect(onClose).not.toHaveBeenCalled();
      expect(inside(drawer).question()).toBeNull();
      expect(inside(drawer).button("Save")).toBeInTheDocument();
      expect(within(drawer).getByText("The form")).toBeInTheDocument();
    });

    it("closes on Discard", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true });
      const drawer = await findOverlay("Add project");
      await user.click(inside(drawer).button("Close"));

      await user.click(inside(drawer).button("Discard"));

      expect(onClose).toHaveBeenCalledOnce();
      expect(anyOverlay()).toBeNull();
    });

    it("asks on Esc and on a click beside it too", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true });
      const drawer = await findOverlay("Add project");
      inside(drawer).button("Close").focus();

      await user.keyboard("{Escape}");
      expect(inside(drawer).question()).toHaveAccessibleName("Discard your changes?");
      await user.click(inside(drawer).button("Keep editing"));

      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);
      expect(inside(drawer).question()).toHaveAccessibleName("Discard your changes?");
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  it("stays open while the form saves", async () => {
    const user = userEvent.setup();
    const { onClose } = renderDrawer({ busy: true });
    const drawer = await findOverlay("Add project");

    expect(inside(drawer).button("Close")).toBeDisabled();
    act(() => inside(drawer).button("Save").focus());
    await user.keyboard("{Escape}");
    fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);

    expect(onClose).not.toHaveBeenCalled();
    expect(anyOverlay()).not.toBeNull();
  });

  describe("the confirmation slot", () => {
    function confirmation(over: Partial<Confirmation> = {}): Confirmation {
      return {
        title: "Change the hourly rate of Acme?",
        children: "Re-prices 26 entries.",
        confirmLabel: "Change rate",
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
        ...over,
      };
    }

    it("shows the form's question in the footer, in place of its buttons", async () => {
      const user = userEvent.setup();
      const asked = confirmation();
      renderDrawer({ confirmation: asked });
      const drawer = await findOverlay("Add project");

      const question = inside(drawer).question()!;
      expect(question).toHaveAccessibleName("Change the hourly rate of Acme?");
      expect(question).toHaveTextContent("Re-prices 26 entries.");
      expect(inside(drawer).queryButton("Save")).not.toBeInTheDocument();

      await user.click(within(question).getByRole("button", { name: "Change rate", hidden: true }));
      expect(asked.onConfirm).toHaveBeenCalledOnce();
      await user.click(within(question).getByRole("button", { name: "Cancel", hidden: true }));
      expect(asked.onCancel).toHaveBeenCalledOnce();
    });

    it("has buttons of its own words, which wait while it runs, Esc too", async () => {
      const user = userEvent.setup();
      const asked = confirmation({ cancelLabel: "Back", confirmLabel: "Remove", busy: true });
      const { onClose } = renderDrawer({ confirmation: asked });
      const question = inside(await findOverlay("Add project")).question()!;

      expect(within(question).getByRole("button", { name: "Back", hidden: true })).toBeDisabled();
      expect(within(question).getByRole("button", { name: "Remove", hidden: true }))
        .toBeDisabled();
      await waitFor(() => expect(question.closest("[role=dialog]")).toContainElement(
        document.activeElement as HTMLElement,
      ));
      await user.keyboard("{Escape}");
      expect(asked.onCancel).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("is answered by Esc as its cancel button, not closing the drawer", async () => {
      const user = userEvent.setup();
      const asked = confirmation();
      const { onClose } = renderDrawer({ confirmation: asked });
      const drawer = await findOverlay("Add project");
      await waitFor(() => expect(drawer).toContainElement(document.activeElement as HTMLElement));

      await user.keyboard("{Escape}");

      expect(asked.onCancel).toHaveBeenCalledOnce();
      expect(asked.onConfirm).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("stays on ✕, a click beside it and the back arrow, asking nothing more", async () => {
      const user = userEvent.setup();
      const asked = confirmation();
      const onBack = vi.fn();
      const { onClose } = renderDrawer({ dirty: true, confirmation: asked, onBack });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));
      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);
      await user.click(inside(drawer).button("Back"));

      expect(within(drawer).getAllByRole("alertdialog", { hidden: true })).toHaveLength(1);
      expect(inside(drawer).question()).toHaveAccessibleName("Change the hourly rate of Acme?");
      expect(asked.onCancel).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(onBack).not.toHaveBeenCalled();
    });

    it("asks nothing more on ✕ or a click beside it without changes either, and stays open", async () => {
      const user = userEvent.setup();
      const asked = confirmation();
      const { onClose } = renderDrawer({ confirmation: asked });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));
      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);

      expect(inside(drawer).question()).toHaveAccessibleName("Change the hourly rate of Acme?");
      expect(onClose).not.toHaveBeenCalled();
      expect(asked.onCancel).not.toHaveBeenCalled();
    });
  });

  describe("one question at a time", () => {
    const WORDS = {
      title: "Discard unsaved changes?",
      text: "The new work item hasn’t been added yet.",
    };

    /**
     * A changed form as the tag drawer and the add form are: its Cancel asks "Discard unsaved
     * changes?" in the footer (its own confirmation), the words the drawer asks in on ✕, Esc and
     * a click beside it; a button in its body asks a question of `bodyTitle`.
     */
    function Asking({
      onClose,
      onBack,
      bodyTitle = "Change the hourly rate of Acme?",
    }: {
      onClose: () => void;
      onBack?: () => void;
      bodyTitle?: string;
    }) {
      const [asking, setAsking] = useState<string | null>(null);
      const [open, setOpen] = useState(true);
      if (!open) return null;
      const close = () => {
        onClose();
        setOpen(false);
      };
      const question: Confirmation | null = asking
        ? {
            title: asking,
            children: asking === WORDS.title ? WORDS.text : undefined,
            cancelLabel: KEEP_EDITING,
            confirmLabel: DISCARD,
            danger: true,
            onCancel: () => setAsking(null),
            onConfirm: close,
          }
        : null;
      return (
        <FormDrawer
          title="Add a tag"
          dirty
          discard={WORDS}
          onClose={close}
          onBack={onBack}
          confirmation={question}
          footer={
            <>
              <Button onClick={() => setAsking(WORDS.title)}>Cancel</Button>
              <Button appearance="primary">Save</Button>
            </>
          }
        >
          <Field label="Name">
            <Input defaultValue="Spike" />
          </Field>
          <Button onClick={() => setAsking(bodyTitle)}>Ask</Button>
        </FormDrawer>
      );
    }

    function renderAsking(bodyTitle?: string) {
      const onClose = vi.fn();
      const onBack = vi.fn();
      render(
        <FluentProvider theme={theme}>
          <Asking onClose={onClose} onBack={onBack} bodyTitle={bodyTitle} />
        </FluentProvider>,
      );
      return { onClose, onBack };
    }

    /** The questions the footer shows: one at most. */
    function questions(drawer: HTMLElement) {
      return within(drawer).queryAllByRole("alertdialog", { hidden: true });
    }

    /** The form is back: no question, its own buttons in the footer. */
    function expectTheForm(drawer: HTMLElement) {
      expect(inside(drawer).question()).toBeNull();
      expect(inside(drawer).button("Cancel")).toBeInTheDocument();
      expect(inside(drawer).button("Save")).toBeInTheDocument();
      expect(within(drawer).getByRole("textbox", { name: "Name", hidden: true })).toHaveValue(
        "Spike",
      );
    }

    it("Esc during the form's own question is its Keep editing: the form back, nothing asked", async () => {
      const user = userEvent.setup();
      const { onClose } = renderAsking();
      const drawer = await findOverlay("Add a tag");

      await user.click(inside(drawer).button("Cancel"));
      expect(inside(drawer).question()).toHaveAccessibleName(WORDS.title);
      expect(inside(drawer).button(KEEP_EDITING)).toHaveFocus();
      await user.keyboard("{Escape}");

      expectTheForm(drawer);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("✕, a click beside it and the back arrow ask nothing more: one Keep editing gets back", async () => {
      const user = userEvent.setup();
      const { onClose, onBack } = renderAsking();
      const drawer = await findOverlay("Add a tag");
      await user.click(inside(drawer).button("Cancel"));

      await user.click(inside(drawer).button("Close"));
      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);
      await user.click(inside(drawer).button("Back"));
      expect(questions(drawer)).toHaveLength(1);
      expect(inside(drawer).question()).toHaveTextContent(WORDS.text);

      await user.click(inside(drawer).button(KEEP_EDITING));

      expectTheForm(drawer);
      expect(onClose).not.toHaveBeenCalled();
      expect(onBack).not.toHaveBeenCalled();
    });

    it("Esc during the drawer's own question is its Keep editing, the cursor back in its field", async () => {
      const user = userEvent.setup();
      const { onClose } = renderAsking();
      const drawer = await findOverlay("Add a tag");
      const name = within(drawer).getByRole("textbox", { name: "Name", hidden: true });
      await waitFor(() => expect(name).toHaveFocus());

      await user.keyboard("{Escape}");
      expect(inside(drawer).question()).toHaveAccessibleName(WORDS.title);
      expect(inside(drawer).button(KEEP_EDITING)).toHaveFocus();
      await user.keyboard("{Escape}");

      expectTheForm(drawer);
      expect(name).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
      // Esc reaches the drawer again: it asks again, and Discard leaves.
      await user.keyboard("{Escape}");
      expect(inside(drawer).question()).toHaveAccessibleName(WORDS.title);
      await user.click(inside(drawer).button(DISCARD));
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("a question the form asks while the drawer's shows takes its place", async () => {
      const user = userEvent.setup();
      const { onClose } = renderAsking();
      const drawer = await findOverlay("Add a tag");
      await user.click(inside(drawer).button("Close"));
      expect(inside(drawer).question()).toHaveAccessibleName(WORDS.title);

      await user.click(inside(drawer).button("Ask"));
      expect(questions(drawer)).toHaveLength(1);
      expect(inside(drawer).question()).toHaveAccessibleName("Change the hourly rate of Acme?");
      await user.click(inside(drawer).button(KEEP_EDITING));

      expectTheForm(drawer);
      expect(onClose).not.toHaveBeenCalled();
    });

    it("holds for the tag drawer's Cancel: Esc is back to the form at once", async () => {
      const user = userEvent.setup();
      const onClose = vi.fn();
      render(
        <FluentProvider theme={theme}>
          <QueryClientProvider client={createQueryClient()}>
            <TagDrawer tags={[]} beforeSave={async () => {}} onSaved={() => {}} onClose={onClose} />
          </QueryClientProvider>
        </FluentProvider>,
      );
      const drawer = await findOverlay(TAG_ADD_TITLE);
      const name = within(drawer).getByRole("textbox", { name: /^Name/, hidden: true });
      await user.type(name, "Spike");

      await user.click(inside(drawer).button("Cancel"));
      expect(inside(drawer).question()).toHaveAccessibleName(TAG_DISCARD_TITLE);
      await user.keyboard("{Escape}");
      expect(inside(drawer).question()).toBeNull();
      expect(name).toHaveValue("Spike");

      await user.click(inside(drawer).button("Cancel"));
      await user.click(inside(drawer).button("Close"));
      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);
      expect(questions(drawer)).toHaveLength(1);
      await user.click(inside(drawer).button(KEEP_EDITING));
      expect(inside(drawer).question()).toBeNull();
      expect(inside(drawer).button("Save")).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    });
  });

  describe("a form's own header lines", () => {
    /** Whether `a` comes before `b` in the page. */
    function before(a: Node, b: Node): boolean {
      return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    }

    it("has its eyebrow above the title and its actions under the title and sub-line", async () => {
      const user = userEvent.setup();
      const open = vi.fn();
      renderDrawer({
        eyebrow: <span>#103 · User Story</span>,
        actions: <Button onClick={open}>Open in Demo</Button>,
      });
      const drawer = await findOverlay("Add project");

      const header = drawer.querySelector(".fui-DrawerHeader") as HTMLElement;
      const eyebrow = within(header).getByText("#103 · User Story");
      const title = within(header).getByRole("heading", { name: "Add project", hidden: true });
      const sub = within(header).getByText("Acme");
      const action = inside(header).button("Open in Demo");
      expect(before(eyebrow, title)).toBe(true);
      expect(before(title, sub)).toBe(true);
      expect(before(sub, action)).toBe(true);
      // Beside ✕, which comes last.
      expect(before(action, inside(header).button("Close"))).toBe(true);
      // The drawer's name stays its title.
      expect(drawer).toHaveAccessibleName("Add project");

      await user.click(action);
      expect(open).toHaveBeenCalledOnce();
    });

    it("has neither without them: the title and the sub-line alone", async () => {
      renderDrawer();
      const drawer = await findOverlay("Add project");

      const header = drawer.querySelector(".fui-DrawerHeader") as HTMLElement;
      expect(header).toHaveTextContent(/^Add projectAcme$/);
      expect(within(header).getAllByRole("button", { hidden: true })).toHaveLength(1);
    });
  });

  describe("the form's own discard question", () => {
    const words = {
      title: "Discard unsaved changes?",
      text: "Your changes to this work item aren’t saved.",
    };

    it("asks it in the footer on ✕, with its line, Keep editing keeping the form", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true, discard: words });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));

      const question = inside(drawer).question()!;
      expect(question).toHaveAccessibleName("Discard unsaved changes?");
      expect(question).toHaveTextContent("Your changes to this work item aren’t saved.");
      expect(question).not.toHaveTextContent("Discard your changes?");
      expect(within(question).getByRole("button", { name: "Keep editing", hidden: true }))
        .toHaveFocus();
      await user.click(within(question).getByRole("button", { name: "Keep editing", hidden: true }));
      expect(onClose).not.toHaveBeenCalled();
      expect(inside(drawer).button("Save")).toBeInTheDocument();
    });

    it("asks it on Esc, a click beside it and the back arrow too, and Discard leaves", async () => {
      const user = userEvent.setup();
      const onBack = vi.fn();
      const { onClose } = renderDrawer({ dirty: true, discard: words, onBack });
      const drawer = await findOverlay("Add project");
      inside(drawer).button("Close").focus();

      await user.keyboard("{Escape}");
      expect(inside(drawer).question()).toHaveAccessibleName("Discard unsaved changes?");
      await user.click(inside(drawer).button("Keep editing"));
      fireEvent.click(document.querySelector(".fui-OverlayDrawer__backdrop")!);
      expect(inside(drawer).question()).toHaveAccessibleName("Discard unsaved changes?");
      await user.click(inside(drawer).button("Keep editing"));
      await user.click(inside(drawer).button("Back"));
      expect(inside(drawer).question()).toHaveAccessibleName("Discard unsaved changes?");
      expect(onBack).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();

      await user.click(inside(drawer).button("Discard"));
      expect(onBack).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("asks only its title when it has no line", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ dirty: true, discard: { title: "Leave the import?" } });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));

      const question = inside(drawer).question()!;
      expect(question).toHaveAccessibleName("Leave the import?");
      expect(question).toHaveTextContent(/^Leave the import\?Keep editingDiscard$/);
      await user.click(within(question).getByRole("button", { name: "Discard", hidden: true }));
      expect(onClose).toHaveBeenCalledOnce();
      expect(anyOverlay()).toBeNull();
    });

    it("is never asked without changes", async () => {
      const user = userEvent.setup();
      const { onClose } = renderDrawer({ discard: words });

      await user.click(inside(await findOverlay("Add project")).button("Close"));

      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  describe("the cursor", () => {
    /** Two fields, the first one disabled while `loading`. */
    function Fields({ loading = false }: { loading?: boolean }) {
      return (
        <>
          <Field label="Name">
            <Input disabled={loading} />
          </Field>
          <Field label="Note">
            <Input />
          </Field>
        </>
      );
    }

    function renderFields(loading: boolean) {
      const result = render(
        <FluentProvider theme={theme}>
          <Host onBack={() => {}}>
            <Fields loading={loading} />
          </Host>
        </FluentProvider>,
      );
      const reload = (stillLoading: boolean) =>
        result.rerender(
          <FluentProvider theme={theme}>
            <Host onBack={() => {}}>
              <Fields loading={stillLoading} />
            </Host>
          </FluentProvider>,
        );
      return { reload };
    }

    function field(drawer: HTMLElement, name: string) {
      return within(drawer).getByRole("textbox", { name, hidden: true });
    }

    /**
     * The focus is where Fluent's dialog put it, in no field: its first control in
     * a browser (e2e checks ✕), the drawer itself in jsdom, which has no layout.
     */
    function expectOffTheFields(drawer: HTMLElement) {
      const active = document.activeElement as HTMLElement | null;
      expect(active).not.toBeNull();
      expect(drawer.contains(active)).toBe(true);
      expect(active!.matches("input, textarea, select")).toBe(false);
    }

    /** A moment for anything that would move the focus (an effect, the observer). */
    const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

    it("is in the first field when the drawer opens, not on its back arrow or ✕", async () => {
      stubPhone(false);
      renderFields(false);
      const drawer = await findOverlay("Add project");

      await waitFor(() => expect(field(drawer, "Name")).toHaveFocus());
      expect(inside(drawer).button("Back")).not.toHaveFocus();
      expect(inside(drawer).button("Close")).not.toHaveFocus();
    });

    it("stays in the drawer at phone width, in no field, so the keyboard stays down", async () => {
      stubPhone(true);
      renderFields(false);
      const drawer = await findOverlay("Add project");

      await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
      await settle();
      expectOffTheFields(drawer);
      expect(field(drawer, "Name")).not.toHaveFocus();
    });

    it("stays off the fields at phone width when a first field still disabled is enabled", async () => {
      stubPhone(true);
      const { reload } = renderFields(true);
      const drawer = await findOverlay("Add project");
      await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));

      reload(false);

      expect(field(drawer, "Name")).toBeEnabled();
      await settle();
      expectOffTheFields(drawer);
    });

    it("goes to a first field still disabled once it is enabled", async () => {
      const { reload } = renderFields(true);
      const drawer = await findOverlay("Add project");
      expect(field(drawer, "Name")).toBeDisabled();
      expect(field(drawer, "Name")).not.toHaveFocus();
      expect(field(drawer, "Note")).not.toHaveFocus(); // the first field, not the first enabled

      reload(false);

      await waitFor(() => expect(field(drawer, "Name")).toHaveFocus());
    });

    it("stays where it was moved to meanwhile", async () => {
      const user = userEvent.setup();
      const { reload } = renderFields(true);
      const drawer = await findOverlay("Add project");
      await user.click(field(drawer, "Note"));

      reload(false);

      expect(field(drawer, "Name")).toBeEnabled();
      expect(field(drawer, "Note")).toHaveFocus();
    });

    it("stays inside a drawer without a field", async () => {
      renderDrawer();
      const drawer = await findOverlay("Add project");

      await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    });

    describe("in the forms", () => {
      const ACME: TimeCustomer = {
        id: 1,
        name: "Acme",
        currency: "SEK",
        color: "#38bdf8",
        projects: [{ id: 11, name: "Build", hours: 0, bonus: 0, running: false }],
      };

      function json(body: unknown): Response {
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
        });
      }

      /** What the two forms read on opening; Acme's details wait for `details` when given. */
      function stubApi(details?: Promise<void>) {
        vi.stubGlobal(
          "fetch",
          vi.fn<typeof fetch>(async (input) => {
            const path = new URL(String(input), "http://localhost").pathname;
            if (path === "/api/projects") {
              return json({
                projects: [
                  { id: 11, customer_id: 1, name: "Build", enabled: true, work_item_id: null },
                ],
              });
            }
            if (path === "/api/me") {
              return json({
                is_owner: true,
                long_timer_hours: 0,
                timezone: "Europe/Stockholm",
                user_key: 1,
              });
            }
            if (path === "/api/customers") {
              return json({ customers: [{ id: 1, name: "Acme", enabled: true }] });
            }
            if (path === "/api/trackers") return json({ trackers: [] });
            if (path === "/api/customers/1") {
              await details;
              return json({
                id: 1,
                name: "Acme",
                enabled: true,
                color: "#38bdf8",
                expected_work_pct: null,
                currency: "SEK",
                tracker: null,
                tracker_project: null,
                extra_tracker_projects: [],
                rates: [{ valid_from: "2025-01-01", valid_to: null, wage: 1000 }],
              });
            }
            return new Response(JSON.stringify({ detail: "Not found" }), { status: 404 });
          }),
        );
      }

      function renderForm(form: ReactNode) {
        render(
          <FluentProvider theme={theme}>
            <QueryClientProvider client={createQueryClient()}>{form}</QueryClientProvider>
          </FluentProvider>,
        );
      }

      const name = (drawer: HTMLElement) => field(drawer, "Name");

      it("opening Add project focuses Name", async () => {
        stubApi();
        renderForm(<ProjectForm customer={ACME} onClose={() => {}} />);
        const drawer = await findOverlay("Add project");

        await waitFor(() => expect(name(drawer)).toHaveFocus());
      });

      it("opening Update project focuses Name", async () => {
        stubApi();
        renderForm(<ProjectForm customer={ACME} project={ACME.projects[0]} onClose={() => {}} />);
        const drawer = await findOverlay("Update project");

        await waitFor(() => expect(name(drawer)).toHaveFocus());
        expect(name(drawer)).toHaveValue("Build");
      });

      it("opening Add customer focuses Name", async () => {
        stubApi();
        renderForm(<CustomerForm onClose={() => {}} />);
        const drawer = await findOverlay("Add customer");

        await waitFor(() => expect(name(drawer)).toHaveFocus());
      });

      it("opening Add customer at phone width focuses no field", async () => {
        stubPhone(true);
        stubApi();
        renderForm(<CustomerForm onClose={() => {}} />);
        const drawer = await findOverlay("Add customer");

        await waitFor(() => expect(name(drawer)).toBeEnabled());
        await settle();
        expectOffTheFields(drawer);
      });

      it("opening Update customer at phone width focuses no field once the customer has loaded", async () => {
        stubPhone(true);
        stubApi();
        renderForm(<CustomerForm customer={ACME} onClose={() => {}} />);
        const drawer = await findOverlay("Update customer");

        await waitFor(() => expect(name(drawer)).toHaveValue("Acme"));
        await settle();
        expectOffTheFields(drawer);
      });

      it("opening Update customer focuses Name once the customer has loaded", async () => {
        let loaded: () => void = () => {};
        stubApi(new Promise<void>((resolve) => (loaded = resolve)));
        renderForm(<CustomerForm customer={ACME} onClose={() => {}} />);
        const drawer = await findOverlay("Update customer");
        expect(name(drawer)).toBeDisabled();

        act(() => loaded());

        await waitFor(() => expect(name(drawer)).toHaveFocus());
        expect(name(drawer)).toHaveValue("Acme");
      });
    });
  });

  describe("the back arrow", () => {
    it("shows only for a form opened from another, and goes back", async () => {
      const user = userEvent.setup();
      const onBack = vi.fn();
      const { onClose } = renderDrawer({ onBack, backLabel: "Back to the entries" });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Back to the entries"));

      expect(onBack).toHaveBeenCalledOnce();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("asks first with changes", async () => {
      const user = userEvent.setup();
      const onBack = vi.fn();
      renderDrawer({ onBack, dirty: true });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Back"));
      expect(onBack).not.toHaveBeenCalled();
      await user.click(inside(drawer).button("Discard"));

      expect(onBack).toHaveBeenCalledOnce();
    });
  });
});
