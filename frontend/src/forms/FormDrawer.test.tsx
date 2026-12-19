import { Button, FluentProvider } from "@fluentui/react-components";
import { act, fireEvent, render, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "../shell/nav";
import { anyOverlay, findOverlay } from "../test/overlays";
import { theme } from "../theme";
import { FormDrawer, type Confirmation, type FormDrawerProps } from "./FormDrawer";

type Props = Partial<FormDrawerProps>;

/** A drawer with a Save button in its footer; `onClose` unmounts it, as FormHost does. */
function Host({ onClose, ...props }: Props) {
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
      <p>The form</p>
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

    it("has buttons of its own words, which wait while it runs", async () => {
      renderDrawer({
        confirmation: confirmation({ cancelLabel: "Back", confirmLabel: "Remove", busy: true }),
      });
      const question = inside(await findOverlay("Add project")).question()!;

      expect(within(question).getByRole("button", { name: "Back", hidden: true })).toBeDisabled();
      expect(within(question).getByRole("button", { name: "Remove", hidden: true }))
        .toBeDisabled();
    });

    it("gives way to the discard question, and comes back on Keep editing", async () => {
      const user = userEvent.setup();
      renderDrawer({ dirty: true, confirmation: confirmation() });
      const drawer = await findOverlay("Add project");

      await user.click(inside(drawer).button("Close"));
      expect(inside(drawer).question()).toHaveAccessibleName("Discard your changes?");
      await user.click(inside(drawer).button("Keep editing"));

      expect(inside(drawer).question()).toHaveAccessibleName("Change the hourly rate of Acme?");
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
