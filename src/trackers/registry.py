"""Provider registry: integration_type key → TrackerProvider class.

Provider modules call `register_provider(cls)` at import time; the manager
resolves each customer's provider from the customers table's
`integration_type` column via `create_provider_for_row`.

The Demo tracker (demo.py, made-up items for local work and tests) exists
only while WORKTIMER_DEMO is exactly "1": the registry imports it the first
time it is asked for then, and leaves it out otherwise, imported or not.
"""

import os

DEFAULT_PROVIDER_KEY = "devops"
DEMO_PROVIDER_KEY = "demo"

_providers: dict = {}


def demo_enabled() -> bool:
    """WORKTIMER_DEMO is exactly "1" (development and tests; never set on
    the server)."""
    return (os.getenv("WORKTIMER_DEMO") or "").strip() == "1"


def _registered() -> dict:
    """The providers that exist now: every registered one, the Demo tracker
    only while demo_enabled()."""
    if not demo_enabled():
        return {k: c for k, c in _providers.items() if k != DEMO_PROVIDER_KEY}
    if DEMO_PROVIDER_KEY not in _providers:
        from . import demo  # noqa: F401  (registers itself)
    return dict(_providers)


def register_provider(cls):
    """Register a TrackerProvider subclass under its `provider_key`. Usable as
    a decorator. Re-registering the same key overwrites (supports reload)."""
    key = getattr(cls, "provider_key", "")
    if not key:
        raise ValueError(f"{cls.__name__} has no provider_key")
    _providers[key] = cls
    return cls


def get_provider_class(key):
    """The provider class registered under `key`, or None."""
    return _registered().get(key)


def available_providers() -> list:
    """Registered provider keys."""
    return sorted(_registered())


def create_provider_for_row(row, log):
    """Build an (unconnected) provider for one customers-table row.

    Resolves the class from the row's `integration_type` (missing/empty →
    the default "devops" for backwards compatibility), then delegates to the
    class's `from_customer_row`. Returns None — with a log line — when the
    type is unknown or the row lacks the provider's required credentials.
    """
    raw = row.get("integration_type") if hasattr(row, "get") else None
    key = str(raw).strip().lower() if raw and str(raw).strip() else DEFAULT_PROVIDER_KEY
    cls = get_provider_class(key)
    if cls is None:
        log.warning(
            f"Unknown integration_type '{key}' for customer "
            f"'{row.get('customer_name', '?')}' — skipping "
            f"(registered: {available_providers()})"
        )
        return None
    return cls.from_customer_row(row, log)
