/**
 * The B shell around every /next page (spec next-ui-build-1, decisions 9, 24
 * and 25): the rail at the left with the page beside it; below 700 px a top
 * bar with the rail as a menu drawer, and the page at full width. The rail's
 * collapsed state is remembered per browser (nav.ts). The one Toaster shows
 * what the pages send with notify() (notify.ts).
 */
import {
  Link,
  makeStyles,
  mergeClasses,
  OverlayDrawer,
  Toast,
  Toaster,
  ToastTitle,
  ToastTrigger,
  tokens,
  useToastController,
} from "@fluentui/react-components";
import { useEffect, useState, type ReactNode } from "react";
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
});

export function Shell({ children }: { children: ReactNode }) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const [collapsed, setCollapsed] = useRailCollapsed();
  const [menuOpen, setMenuOpen] = useState(false);
  // The drawer closes when the window leaves the phone layout, so it does not
  // pop open again when the window narrows later.
  const [wasPhone, setWasPhone] = useState(phone);
  if (phone !== wasPhone) {
    setWasPhone(phone);
    setMenuOpen(false);
  }

  return (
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
      <Notifications phone={phone} />
    </div>
  );
}

/** The one Toaster: notify() shows its notifications here. */
function Notifications({ phone }: { phone: boolean }) {
  const { dispatchToast } = useToastController(TOASTER_ID);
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
  return <Toaster toasterId={TOASTER_ID} position={phone ? "bottom" : "bottom-end"} />;
}
