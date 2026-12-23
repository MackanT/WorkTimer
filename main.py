"""
WorkTimer

This is the main file doing the following work:
1. Minimal startup code
2. Per-client state isolation using @ui.page decorators
3. Thread-safe operations with event-driven UI updates
4. Clear separation: skeleton → populate → notify pattern
"""

import logging
import os
import secrets
import tempfile
from pathlib import Path

from nicegui import ui
from dotenv import load_dotenv

# Import only what we need for startup
from src.auth import auth_config
from src.core import events, get_config_loader
from src.pg_connection import LOCAL_USER, ConfigError, database_url, describe_database
from src.pages import root_page  # noqa: F401 — importing registers all @ui.page routes


def initialize_app():
    """Initialize the application."""

    # Load environment variables
    load_dotenv()

    # Refuse a start that can't work, before anything writes to data/.
    _require_database()
    check_data_dir()

    # Pre-load configuration
    print("=== WorkTimer Initialization ===")
    config_loader = get_config_loader()
    configs = config_loader.load_all()

    print("=" * 60)
    print("WorkTimer")
    print("=" * 60)
    print(f"Database: {describe_database()}")
    print(f"Sign-in: {_describe_sign_in()}")
    print(f"Debug mode: {configs['settings'].debug_mode}")
    print("Multi-client support: Enabled (with storage_secret)")
    print("Thread safety: Enabled via ui.context")
    print("=" * 60)
    print("\nPress Ctrl+C to stop the server.")
    print("=" * 60)


DATA_DIR = Path("data")  # relative to the working directory: /app/data under Docker


def _require_database() -> None:
    """WorkTimer runs on Postgres only (6.4.0): no DATABASE_URL, no start."""
    try:
        database_url()
    except ConfigError as e:
        raise SystemExit(str(e)) from None


def check_data_dir(folder: Path = DATA_DIR) -> None:
    """Exit with one plain message unless the data folder can be created and
    written (spec D36). Docker creates a missing bind-mounted folder as root's,
    and the image runs as uid 1000: without this check the app would start and
    fail later, at its first write (the storage secret, the token key, a note)."""
    try:
        folder.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=folder, prefix=".write-check-"):
            pass
    except OSError:
        raise SystemExit(_data_dir_problem(folder)) from None


def _data_dir_problem(folder: Path) -> str:
    """What is wrong with the data folder, the user the app runs as, and the fix."""
    where = folder.absolute()
    if not hasattr(os, "getuid"):  # Windows: no uid to name
        return (f"WorkTimer can't create or write its data folder {where}: give the "
                "user WorkTimer runs as write access to it.")
    uid, gid = os.getuid(), os.getgid()
    # Under Docker the folder is the host's data-pg/, mounted at /app/data.
    target = "data-pg (next to docker-compose.yml)" if os.getenv("WORKTIMER_DOCKER") else where
    return (f"WorkTimer can't create or write its data folder {where}: it runs as "
            f"uid {uid}. Give the folder to that user: sudo chown -R {uid}:{gid} {target}")


def _describe_sign_in() -> str:
    """The sign-in mode — refusing a bad setup before the server starts:
    single-user mode refuses a database people have signed in to
    (docs/v6_plan.md §2)."""
    auth = auth_config()  # AuthError on a bad WORKTIMER_AUTH setup
    if auth.multi_user:
        return f"Cloudflare Access ({auth.team_domain})"
    from src.globals import _shared_pools_for

    try:
        _shared_pools_for(database_url())
    except Exception as e:
        raise SystemExit(f"Refusing to start: {e}")
    return "none (single user)"


def start_server_log(debug: bool) -> None:
    """The server's log from startup (spec next-ui-build-5 D8, tickets 22 and 23).

    In both modes the root logger prints on the console from here on, at the
    level a NiceGUI tab sets: a module's or a library's lines (the update
    check's, src.api.deps' "Unknown time zone") and a user logger's warnings
    reach the console (`docker logs`) before a tab opens. A user logger's
    buffer handler stops Python's last-resort printing, so without this its
    warnings would reach no console until the first tab. In single-user mode
    the root logger also feeds user 1's buffer, so those lines are kept when
    only /next is used; with several users it feeds no one's buffer. A tab
    adds neither handler again (AppCore._attach_root_logger_handler).
    """
    level = events.log_level(debug)
    events.attach_console_log(level)
    if not auth_config().multi_user:
        events.attach_root_log(LOCAL_USER)
    logging.getLogger().setLevel(level)


def _get_storage_secret() -> str:
    """Return a per-installation random storage secret, generated on first run.

    Replaces the old hardcoded secret. Persisted in data/ so app.storage.user
    survives restarts.
    """
    secret_file = Path("data") / ".storage_secret"
    if secret_file.exists():
        stored = secret_file.read_text(encoding="utf-8").strip()
        if stored:
            return stored
    secret = secrets.token_hex(32)
    secret_file.parent.mkdir(exist_ok=True)
    secret_file.write_text(secret, encoding="utf-8")
    return secret


# NOTE on layout: the SPA layout CSS (position:fixed on .nicegui-sub-pages etc.)
# is injected per-client in root.py's _setup_spa_shell(), because
# ui.add_head_html() must run inside a @ui.page context to reach served pages.


def install_routes(app) -> None:
    """What the app serves beside NiceGUI's pages, added before ui.run."""
    from src import api
    from src.http_safety import install
    from src.services import heartbeat

    # Cross-site guard and page headers (src/http_safety.py).
    install(app)
    # GET /healthz for Docker's health check, and the Healthchecks.io
    # heartbeat when HEALTHCHECK_APP_URL is set (src/services/heartbeat.py).
    heartbeat.install(app)
    # The new front end's /api and /next (src/api), only with
    # WORKTIMER_NEXT_UI=1: off, neither exists.
    if api.enabled():
        api.install(app)


def main():
    """Main entry point."""

    # Initialize app (loads .env, so the switch is read after it)
    initialize_app()
    # Before anything serves: the root logger's lines from the start.
    start_server_log(get_config_loader().load_all()["settings"].debug_mode)
    from nicegui import app

    install_routes(app)
    # A message from the browser may be up to 5 MB (Socket.IO's default is
    # 1 MB): a time report pasted for the Excel import arrives in one, and a
    # larger one would drop the connection instead of being refused politely.
    from nicegui import core

    core.sio.eio.max_http_buffer_size = 5_000_000

    # Start the server
    # Each route defined with @ui.page() is automatically registered.
    # Binds to localhost by default — the app has no authentication and the DB
    # holds PAT tokens. Set HOST=0.0.0.0 in .env to expose it on the LAN.
    ui.run(
        host=os.getenv("HOST", "127.0.0.1"),
        port=int(os.getenv("PORT", "8080")),
        title="WorkTimer",
        favicon="icons/worktimer.ico",
        reload=False,  # Set to True for development hot-reload
        show=False,
        reconnect_timeout=10,
        storage_secret=_get_storage_secret(),  # Required for app.storage.user
    )


if __name__ == "__main__":
    main()
