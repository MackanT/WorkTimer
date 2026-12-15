import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone, tzinfo

from .. import clock

from nicegui import app, context, ui
from . import (
    time_tracking_page,
    log_page,
    query_editor_page,
    board_page,
    reports_page,
    notepad_page,
    info_page,
    settings_page,
)
from ..auth import AuthError
from ..config import long_timer_hours
from ..core.app import AppCore
from ..pg_connection import LOCAL_USER
from ..user_paths import pref_key
from ..ui.command_palette import setup_command_palette


# Layout CSS injected per-client (ui.add_head_html must run inside a page context).
_LAYOUT_CSS = """
<style>
:root { --wt-nav-h: 68px; --wt-toolbar-h: 56px; }
html, body { overflow: hidden !important; }

/* height:auto lets top+bottom fully determine the element size.
   Without it, h-full (height:100%) overconstrained the fixed element,
   causing CSS to recompute bottom and ignore bottom:12px. */
.nicegui-sub-pages {
    position: fixed !important;
    top: var(--wt-nav-h) !important;
    left: 0 !important;
    right: 0 !important;
    bottom: 12px !important;
    height: auto !important;
    display: flex !important;
    flex-direction: column !important;
    overflow: hidden !important;
    z-index: 0 !important;
    /* NiceGUI's nicegui.css adds gap:1rem and padding:1rem to this element.
       Override both so spacing comes entirely from child margins. */
    gap: 0 !important;
    padding: 0 !important;
}
.wt-page-content {
    flex: 1 !important;
    min-height: 0 !important;
}

/* Toolbar: outer spacing so rounded-md corners are visible from edges.
   Override w-full to account for 8px side margins. */
.wt-toolbar {
    margin: 8px 8px 0 !important;
    width: calc(100% - 16px) !important;
}

/* Tab-panels container (add_data, info): match page_card spacing (mx-4 my-2 = 8px 16px). */
.wt-page-content.q-tab-panels {
    margin: 8px 16px 8px !important;
    width: calc(100% - 32px) !important;
}

/* Scroll-area container (time_tracking): match page_card's mx-4 my-2 (8px top/bottom, 16px sides). */
.nicegui-scroll-area.wt-page-content {
    margin: 8px 16px 8px !important;
    width: calc(100% - 32px) !important;
}

/* Scroll-area: NiceGUI's nicegui.css adds padding:1rem to q-scrollarea__content.
   Zero it so card tops align at the scroll area edge, then rely on margin-top
   on the scroll area itself for the gap below the toolbar. */
.nicegui-scroll-area.wt-page-content .q-scrollarea__content {
    height: 100% !important;
    min-height: 0 !important;
    padding: 0 !important;
}
.nicegui-scroll-area.wt-page-content .q-scrollarea__content > .nicegui-row {
    height: 100% !important;
    min-height: 0 !important;
}

/* Drag-and-drop indicators (notepad sidebar, time-tracker project rows):
   a light line above the row the dragged item would land BEFORE, and a
   dashed outline on containers it would drop INTO (group headers). Toggled
   client-side on dragover/dragleave — no server round-trips. */
.wt-drop-above { box-shadow: 0 -2px 0 0 rgba(255, 255, 255, 0.75) !important; }
.wt-drop-into { outline: 1px dashed rgba(255, 255, 255, 0.55) !important; outline-offset: -1px; }

/* Hide scrollbar on horizontally-scrollable rows while keeping scroll functionality */
.wt-nav-scroll::-webkit-scrollbar,
.wt-toolbar-scroll::-webkit-scrollbar { display: none; }

/* Tab-panels: propagate definite height all the way down the chain.
   nicegui-tab-panel is the class NiceGUI puts on the q-tab-panel element.
   Use descendant selector (not >) in case Quasar wraps with a transition div. */
.wt-page-content.q-tab-panels .nicegui-tab-panel {
    height: 100% !important;
    min-height: 0 !important;
    padding: 0 !important;
    overflow: hidden !important;
}
/* First child inside the tab panel (nicegui-row or nicegui-column) */
.wt-page-content.q-tab-panels .nicegui-tab-panel > .nicegui-row,
.wt-page-content.q-tab-panels .nicegui-tab-panel > .nicegui-column {
    height: 100% !important;
    min-height: 0 !important;
}

</style>
<script>
/* Keep --wt-nav-h equal to the real header height. A single
   requestAnimationFrame raced Vue's mount (first paint can happen before
   or after Quasar renders the header depending on load timing), leaving
   the 68px fallback and a blank band under the nav. Poll until the header
   exists, measure it directly, and re-measure whenever its size changes
   (timer pills / update badge add a row). */
(function () {
    function sync(hd) {
        var h = hd.offsetHeight;
        if (h > 0) {
            document.documentElement.style.setProperty('--wt-nav-h', h + 'px');
        }
    }
    var poll = setInterval(function () {
        var hd = document.querySelector('.q-header');
        if (hd) {
            clearInterval(poll);
            sync(hd);
            new ResizeObserver(function () { sync(hd); }).observe(hd);
        }
    }, 50);
    setTimeout(function () { clearInterval(poll); }, 15000);
})();
document.addEventListener('keydown', function (e) {
    if (e.key === 'F5') e.preventDefault();
});
</script>
"""


# The browser's own time zone, an IANA name such as "Europe/London".
BROWSER_ZONE_JS = "Intl.DateTimeFormat().resolvedOptions().timeZone"
# app.storage.user (under the user's key): the browser zones the user chose to
# keep their own zone in — no notice in those again.
ZONE_KEPT_PREF = "timezone_kept_for"


def offer_browser_zone(user_zone: str, browser_zone, kept, offered) -> bool:
    """Whether the shell offers to switch to the browser's zone: the browser
    reports a zone the user could pick (`offered`), it isn't the user's own,
    and the user hasn't chosen "Keep" while in it (`kept`)."""
    return (isinstance(browser_zone, str) and browser_zone != user_zone
            and browser_zone not in (kept or ()) and browser_zone in offered)


# ── timers left running (6.4.0, spec D24, D25) ──────────────────────────────

# How often the shell looks at the running timers, on every page.
TIMER_CHECK_SECONDS = 60
# app.storage.user (under the user's key): the warnings already shown, as
# "long:<entry key>" / "yesterday:<entry key>" — each once per timer.
TIMER_WARNED_PREF = "timer_warnings_shown"


def timer_label(timer) -> str:
    """A running timer's nav pill text: "Customer / Project"."""
    return f"{timer['customer_name']} / {timer['project_name']}"


@dataclass(frozen=True)
class TimerCheck:
    """What the shell does about the running timers.

    long: entry keys of the timers past the limit (red pills).
    warnings: (warning id, message) to show now — not shown before.
    warned: the warning ids to remember: those shown before or now, of
        timers still running (a stopped timer's are dropped).
    """

    long: frozenset
    warnings: tuple
    warned: tuple


def check_running_timers(timers, limit_hours: float, now: datetime, zone: tzinfo,
                         warned=()) -> TimerCheck:
    """The long-timer check (D25) — no I/O, so it is tested on its own.

    Args:
        timers: running timers, records with time_id, customer_name,
            project_name and start_time ("YYYY-MM-DD HH:MM:SS", the user's
            local time) — get_running_timer_details().
        limit_hours: the user's limit (time_settings.long_timer_hours);
            0 = no long-timer warning and no red pill.
        now: the user's wall-clock time, naive (clock.now_local(zone)).
        zone: the user's zone, so a run across a DST change is measured right.
        warned: warning ids shown before (app.storage.user).

    Returns:
        The red pills, the warnings to show now and the ids to remember. A
        timer past the limit gets one warning; one whose start date is before
        today (the user's) gets its own "running since yesterday" warning.
    """
    warned = set(warned or ())
    today = now.date()
    utc_now = now.replace(tzinfo=zone).astimezone(timezone.utc)
    long, warnings, keep = set(), [], []
    for timer in timers:
        key = int(timer["time_id"])
        start = datetime.strptime(str(timer["start_time"])[:19], "%Y-%m-%d %H:%M:%S")
        ran = utc_now - start.replace(tzinfo=zone).astimezone(timezone.utc)
        label = timer_label(timer)
        due = []
        if limit_hours > 0 and ran > timedelta(hours=limit_hours):
            long.add(key)
            since = f"{start:%H:%M}" if start.date() == today else f"{start:%Y-%m-%d %H:%M}"
            due.append((f"long:{key}", f"Timer {label} has run for more than "
                        f"{limit_hours:g} h (since {since}) — stop it if you're done."))
        if start.date() < today:
            when = ("yesterday" if start.date() == today - timedelta(days=1)
                    else f"{start:%Y-%m-%d}")
            due.append((f"yesterday:{key}", f"Timer {label} has been running since "
                        f"{when} {start:%H:%M} — did you forget to stop it?"))
        for warning_id, message in due:
            if warning_id not in warned:
                warnings.append((warning_id, message))
        keep += [w for w in warned if w.rsplit(":", 1)[-1] == str(key)]
        keep += [warning_id for warning_id, _ in due if warning_id not in warned]
    return TimerCheck(frozenset(long), tuple(warnings), tuple(sorted(set(keep))))


def _render_signed_out() -> None:
    with ui.column().classes("w-full items-center justify-center").style("height: 80vh;"):
        ui.icon("lock", size="xl").classes("text-grey-6")
        ui.label("Not signed in").classes("text-h6 text-white")
        ui.label("WorkTimer opens after its sign-in page — reload to sign in again.").classes(
            "text-sm text-grey-5")


async def _setup_spa_shell() -> bool:
    """Set up the SPA shell with navigation and sub-pages. A hosted request
    without a valid sign-in gets a message instead, and nothing of the app."""
    ui.add_head_html(_LAYOUT_CSS)
    try:
        core = await AppCore.get_or_initialize()
    except AuthError as e:
        logging.getLogger("AppCore").warning(f"Page refused, no valid sign-in: {e}")
        _render_signed_out()
        return False
    core.nav_bar.render()
    setup_command_palette(core)  # global Ctrl+K — one dialog + binding per client

    # Register timer indicator — once per client
    if not app.storage.client.get("timer_indicator_registered", False):
        app.storage.client["timer_indicator_registered"] = True

        # Timers left running (D24, D25): every minute, on every page, the
        # running timers' pills are redrawn — red past the user's limit — and
        # each long or past-midnight timer warns once, sticky until dismissed.
        warned_key = pref_key(core.user_key, TIMER_WARNED_PREF)

        async def _check_running_timers(warn: bool = True, names: list | None = None):
            try:
                df = await core.query_engine.function_db("get_running_timer_details")
            except Exception as ex:
                core.logger.debug(f"No running-timer check: {ex!r}")
                if names is not None:
                    core.nav_bar.set_active_timers(names)
                return
            timers = df.to_dict("records")
            warned = []
            if warn:
                try:
                    warned = list(app.storage.user.get(warned_key) or [])
                # No browser request behind this call (RuntimeError), or one whose
                # user storage is gone (NiceGUI asserts): the next minute's check
                # warns instead.
                except (RuntimeError, AssertionError):
                    warn = False
            check = check_running_timers(
                timers, long_timer_hours(core.ui_config.get("time_settings")),
                clock.now_local(core.timezone), core.timezone, warned)
            core.nav_bar.set_active_timers(
                [timer_label(t) for t in timers],
                long=[timer_label(t) for t in timers if int(t["time_id"]) in check.long])
            if not warn:
                return
            for _, message in check.warnings:
                core.event_bus.notify(message, type_="warning", close_button="Dismiss",
                                      timeout=0)
                core.logger.info(message)
            if list(check.warned) != warned:
                app.storage.user[warned_key] = list(check.warned)

        async def _on_timer_count_changed(count: int = 0, names: list = None, **_):
            await _check_running_timers(names=names or [])

        core.event_bus.register("active_timer_count_changed", _on_timer_count_changed)

        # ── What's-new dialog (shared by the update badge + post-update popup) ──
        # Built inside a shell-level host: callers run as background tasks with
        # no slot context, so the target slot must be entered explicitly.
        _whats_new_host = ui.element("div").classes("hidden")

        def _show_whats_new(md_text: str, title: str):
            with _whats_new_host, ui.dialog() as dlg, ui.card().classes(
                "rounded-lg"
            ).style(
                "min-width: 480px; max-width: min(720px, 92vw);"
            ):
                with ui.row().classes("w-full items-center gap-2 no-wrap"):
                    ui.icon("new_releases", size="sm").classes("text-amber-400")
                    ui.label(title).classes("text-base font-semibold flex-1")
                    ui.button(icon="close", on_click=dlg.close).props(
                        "flat dense round color=grey-6"
                    )
                with ui.scroll_area().classes("w-full").style("max-height: 60vh;"):
                    ui.markdown(md_text)
            dlg.on("hide", lambda: dlg.delete())  # shell-lived — don't accumulate
            dlg.open()

        # Background update check — fires once per process per 24 h. The badge
        # is clickable: it fetches main's changelog (the local one predates the
        # announced version) and shows the sections newer than this install.
        # Only user 1 gets it (hosted: the owner, whose first sign-in took over
        # user 1; single-user: the only user): its deploy command is the
        # owner's to run. Everyone else hears of a new version from the
        # post-update popup below, once it is deployed.
        async def _check_for_update():
            from ..services.update_checker import (
                check_for_update,
                extract_whats_new,
                fetch_remote_changelog_blocking,
            )
            try:
                result = await check_for_update()
                if result["available"]:

                    async def _show_remote_whats_new():
                        try:
                            loop = asyncio.get_event_loop()
                            text = await loop.run_in_executor(
                                None, fetch_remote_changelog_blocking
                            )
                            news = extract_whats_new(text, result["current"])
                        except Exception:
                            news = ""
                        _show_whats_new(
                            news or "_Could not load the changelog._",
                            f"What's new in v{result['latest']}",
                        )

                    core.nav_bar.set_update_available(
                        result["latest"], on_click=_show_remote_whats_new
                    )
            except Exception:
                pass

        if core.user_key == LOCAL_USER:
            asyncio.create_task(_check_for_update())

        # Post-update popup — once per install after a version change: show the
        # local changelog sections between the last-seen version and this one.
        async def _maybe_show_post_update_news():
            from pathlib import Path

            from ..services.update_checker import _current_version, extract_whats_new

            try:
                current = _current_version()
                store, key = ((app.storage.general, "last_seen_version")
                              if core.user_key == LOCAL_USER
                              else (app.storage.user, pref_key(core.user_key, "last_seen_version")))
                last_seen = store.get(key)
                store[key] = current
                if not last_seen or last_seen == current or current == "unknown":
                    return  # first run ever, or no change — no popup
                changelog = (
                    Path(__file__).parent.parent.parent / "docs" / "CHANGELOG.md"
                ).read_text(encoding="utf-8")
                news = extract_whats_new(changelog, last_seen)
                if news:
                    _show_whats_new(news, f"WorkTimer updated to v{current}")
            except Exception:
                pass

        asyncio.create_task(_maybe_show_post_update_news())

        # Time-zone notice — when the browser is in another zone than the
        # user's (users.timezone), offer to switch; "Keep" is remembered for
        # that browser zone. The browser answers only once it is connected.
        client = context.client
        _zone_notice_host = ui.element("div").classes("hidden")

        def _show_zone_notice(browser_zone: str):
            user_zone = core.timezone.key
            kept_key = pref_key(core.user_key, ZONE_KEPT_PREF)
            with _zone_notice_host, ui.dialog().props("seamless position=bottom") as dlg, \
                    ui.card().classes("rounded-lg"):

                async def _use():
                    try:
                        zone = await core.set_timezone(browser_zone)
                        ui.notify(f"Time zone set to {zone.key} — existing entries keep "
                                  "their dates", type="positive")
                    except Exception as ex:
                        core.logger.error(f"Switching the time zone failed: {ex}")
                        ui.notify(f"Could not switch the time zone: {ex}", type="negative")
                    dlg.close()

                def _keep():
                    kept = list(app.storage.user.get(kept_key) or [])
                    app.storage.user[kept_key] = [*kept, browser_zone]
                    dlg.close()

                with ui.row().classes("items-center gap-3 no-wrap"):
                    ui.icon("schedule", size="sm").classes("text-amber-400")
                    ui.label(f"Your browser is in {browser_zone}, but your dates follow "
                             f"{user_zone}.").classes("text-sm")
                    ui.button(f"Use {browser_zone}", on_click=_use).props(
                        "color=primary dense no-caps")
                    ui.button(f"Keep {user_zone}", on_click=_keep).props(
                        "flat dense no-caps color=grey-5")
            dlg.on("hide", lambda: dlg.delete())  # shell-lived — don't accumulate
            dlg.open()

        zone_checked = []  # once per tab — connect handlers run on reconnects too

        async def _check_browser_zone():
            if zone_checked:
                return
            zone_checked.append(True)
            try:
                browser_zone = await client.run_javascript(BROWSER_ZONE_JS, timeout=3.0)
                kept = app.storage.user.get(pref_key(core.user_key, ZONE_KEPT_PREF))
                offered = await core.query_engine.function_db("get_timezone_names")
                if offer_browser_zone(core.timezone.key, browser_zone, kept, offered):
                    _show_zone_notice(browser_zone)
            except Exception as ex:  # no answer from the browser: no notice
                core.logger.debug(f"No time-zone check: {ex!r}")

        # On connect, not client.connected(): awaiting that here would send
        # the page before the shell is built.
        client.on_connect(_check_browser_zone)

        # Tracker-token expiry warning — once per browser per day: a tracker
        # whose token_expires date is within 30 days (or past) raises a toast,
        # so an expiring PAT / API token gets renewed before sync silently
        # starts failing. The date is set on the tracker (Data Input →
        # Trackers); trackers without one are never nagged about.
        _today = clock.today_local(core.timezone)  # the user's "today"
        _today_str = str(_today)
        if app.storage.user.get(pref_key(core.user_key, "token_expiry_notified")) != _today_str:

            async def _check_token_expiry():
                from ..helpers import token_expiry_level

                try:
                    df = await core.query_engine.function_db("get_tracker_expiries")
                    notified = False
                    for _, r in df.iterrows():
                        lvl = token_expiry_level(r["token_expires"], _today)
                        if lvl is None or lvl[0] == "ok":
                            continue
                        level, days = lvl
                        when = (
                            f"expired {-days} day(s) ago" if level == "expired"
                            else f"expires in {days} day(s)"
                        )
                        msg = (
                            f"Tracker '{r['tracker_name']}' token {when} "
                            f"({r['token_expires']}) — renew it and update "
                            "the tracker"
                        )
                        # Sticky (timeout 0): an auto-dismissing toast during
                        # page load is too easy to miss for something this
                        # consequential.
                        core.event_bus.notify(
                            msg,
                            type_="warning" if level == "warning" else "negative",
                            close_button="Dismiss",
                            timeout=0,
                        )
                        core.logger.warning(msg)
                        notified = True
                    if notified:
                        # Stamp only when something fired — a date set later
                        # today should still warn on the next reload.
                        app.storage.user[pref_key(core.user_key, "token_expiry_notified")] = _today_str
                except Exception:
                    pass

            asyncio.create_task(_check_token_expiry())

        # Initial nav-bar state from the DB; the warnings wait for the browser
        # (the timer's first run, as soon as it connects), then every minute.
        await _check_running_timers(warn=False)
        ui.timer(TIMER_CHECK_SECONDS, _check_running_timers)

    ui.sub_pages(
        {
            "/time": time_tracking_page,
            "/board": board_page,
            "/reports": reports_page,
            "/query_editor": query_editor_page,
            "/notepad": notepad_page,
            "/log": log_page,
            "/info": info_page,
            "/settings": settings_page,
        }
    ).classes("w-full h-full gap-0").style("overflow: hidden;")
    return True


@ui.page("/")
async def root_page():
    """Root page - redirects to /time by default."""
    if await _setup_spa_shell():
        ui.navigate.to("/time")


# ============================================================================
# Direct Access Pages (for refresh support)
# These allow refreshing on /time, /board, etc. without 404 errors.
# Every route renders the same SPA shell, which routes to the matching sub-page
# — registered in a loop instead of eight identical handler functions.
# ============================================================================

_SPA_ROUTES = [
    "/time",
    "/board",
    "/reports",
    "/query_editor",
    "/notepad",
    "/log",
    "/info",
    "/settings",
]


def _register_spa_route(path: str) -> None:
    async def spa_route():
        await _setup_spa_shell()

    spa_route.__name__ = f"spa_route_{path.strip('/')}"
    ui.page(path)(spa_route)


for _path in _SPA_ROUTES:
    _register_spa_route(_path)
