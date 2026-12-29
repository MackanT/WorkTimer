/**
 * The B shell around every /next page (spec next-ui-build-1, decisions 9, 24
 * and 25): the rail at the left with the page beside it; below 700 px a top
 * bar with the rail as a menu drawer, and the page at full width. The rail's
 * collapsed state is remembered per browser (nav.ts). The one Toaster shows
 * what the pages send with notify() (notify.ts).
 *
 * The shell holds the one open form, FormHost, around every page (spec
 * next-ui-build-4 D10, build 3's C8): a page opens a form through a
 * FormOpener, and the form goes when another page is shown. The token warning
 * (TokenWarning.tsx) sits here too, over every page, and its Update tracker
 * opens the tracker's form on whichever page is shown.
 *
 * The Toaster sits in a top-level element of its own, which an open modal
 * never hides from screen readers (Notifications says why).
 */
import {
  Link,
  makeStyles,
  mergeClasses,
  OverlayDrawer,
  PortalMountNodeProvider,
  Toast,
  Toaster,
  ToastTitle,
  ToastTrigger,
  tokens,
  useToastController,
} from "@fluentui/react-components";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { FormHost, FormOpener } from "../forms/FormHost";
import { TokenWarning } from "../time/TokenWarning";
import { usePhoneLayout, useRailCollapsed } from "./nav";
import { setNotifier, TOASTER_ID } from "./notify";
import { Rail } from "./Rail";
import { TopBar } from "./TopBar";

const useStyles = makeStyles({
  shell: {
    display: "flex",
    flexGrow: 1,
    minHeight: 0,
  },
  phone: { flexDirection: "column" },
  content: {
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    overflow: "auto",
    boxSizing: "border-box",
    padding: `${tokens.spacingVerticalXXL} ${tokens.spacingHorizontalXXXL}`,
  },
  contentPhone: {
    width: "100%",
    padding: `${tokens.spacingVerticalL} ${tokens.spacingHorizontalM}`,
  },
  drawer: {
    width: "272px",
    maxWidth: "85vw",
    backgroundColor: tokens.colorNeutralBackground3,
  },
  // The Toaster's own element (Notifications), over every modal's layer: each
  // of Fluent's portals takes z-index 1000000, and this element comes before
  // a drawer opened later. No size of its own: the toasts are fixed.
  toasts: {
    position: "fixed",
    top: 0,
    left: 0,
    zIndex: 1000001,
  },
});

export function Shell({ children }: { children: ReactNode }) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const [collapsed, setCollapsed] = useRailCollapsed();
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();
  // The drawer closes when the window leaves the phone layout, so it does not
  // pop open again when the window narrows later.
  const [wasPhone, setWasPhone] = useState(phone);
  if (phone !== wasPhone) {
    setWasPhone(phone);
    setMenuOpen(false);
  }

  return (
    <FormHost page={pathname}>
      <div className={mergeClasses(styles.shell, phone && styles.phone)}>
        {phone ? (
          <>
            <TopBar menuOpen={menuOpen} onMenu={() => setMenuOpen(true)} />
            <OverlayDrawer
              open={menuOpen}
              onOpenChange={(_, data) => setMenuOpen(data.open)}
              position="start"
              className={styles.drawer}
              aria-label="Menu"
            >
              <Rail collapsed={false} variant="drawer" onClose={() => setMenuOpen(false)} />
            </OverlayDrawer>
          </>
        ) : (
          <Rail collapsed={collapsed} onToggle={() => setCollapsed(!collapsed)} />
        )}
        <main className={mergeClasses(styles.content, phone && styles.contentPhone)}>
          {children}
        </main>
        {/* A fixed card over the page, after it in the reading order. */}
        <FormOpener>
          {(openForm) => (
            <TokenWarning onUpdate={(tracker) => openForm({ kind: "tracker", tracker })} />
          )}
        </FormOpener>
        <Notifications phone={phone} />
      </div>
    </FormHost>
  );
}

/**
 * The attribute that keeps a top-level element readable while a modal is
 * open. Tabster has no name for it: Fluent's modals give it a check for this
 * attribute (DangerousNeverHiddenAttribute in @fluentui/react-tabster, which
 * useDangerousNeverHidden_unstable sets; react-components does not export it).
 */
const NEVER_HIDDEN = "data-tabster-never-hide";

/**
 * The one Toaster: notify() shows its notifications here.
 *
 * It lives in a child of the body of its own, marked NEVER_HIDDEN (spec
 * next-ui-build-7, ticket 36). While a modal is open (a FormDrawer, a
 * dialog), Fluent's focus manager, Tabster, marks every other child of the
 * body aria-hidden within 250 ms of any change: the page's root, which held
 * the Toaster's live region, and the toasts' own portal. A toast posted from
 * an open drawer ("Comment added") was then neither read out nor reachable.
 * Now the live region is rendered into this element, and the toasts' portal
 * inside it (PortalMountNodeProvider), so both stay readable.
 */
function Notifications({ phone }: { phone: boolean }) {
  const { dispatchToast } = useToastController(TOASTER_ID);
  const styles = useStyles();
  const [host] = useState(() => {
    const element = document.createElement("div");
    element.className = styles.toasts;
    element.setAttribute(NEVER_HIDDEN, "");
    return element;
  });
  useEffect(() => {
    document.body.appendChild(host);
    return () => host.remove();
  }, [host]);
  // After the Toaster's own effects (a child's run first), so it listens already.
  useEffect(
    () =>
      setNotifier(({ text, intent, sticky }) => {
        const dismiss = sticky ? (
          <ToastTrigger>
            <Link>Dismiss</Link>
          </ToastTrigger>
        ) : undefined;
        dispatchToast(
          <Toast>
            <ToastTitle action={dismiss}>{text}</ToastTitle>
          </Toast>,
          sticky ? { intent, timeout: -1 } : { intent },
        );
      }),
    [dispatchToast],
  );
  return createPortal(
    <PortalMountNodeProvider value={host}>
      <Toaster toasterId={TOASTER_ID} position={phone ? "bottom" : "bottom-end"} />
    </PortalMountNodeProvider>,
    host,
  );
}
