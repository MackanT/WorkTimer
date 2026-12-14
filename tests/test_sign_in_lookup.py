"""A sign-in uses up no user ids (migration 0009, spec release-6-4-0 D19).

0004's app_sign_in inserted on every sign-in and let `on conflict do nothing`
drop the duplicate — but the identity default is drawn first, so every
sign-in of an existing user burnt a users.key_user value. 0009 looks the user
up first and inserts only when missing. Logged in as worktimer_app, as the app
signs in (tests/test_pg_connection.py has the rest of the sign-in tests).
"""

import pytest

psycopg = pytest.importorskip("psycopg")
from psycopg import errors  # noqa: E402
from psycopg.conninfo import make_conninfo  # noqa: E402

from src.pg_connection import LOCAL_USER, PgConfig, Pools  # noqa: E402

pytestmark = pytest.mark.postgres

SUB = "0b7e2c1e-5d4f-4a8e-9a51-3c2f0d6e7a19"


@pytest.fixture
def pools(pg_schema_db, pg_logins):
    p = Pools(PgConfig(make_conninfo(pg_schema_db, user="worktimer_app",
                                     password=pg_logins["worktimer_app"]), None),
              min_size=1, max_size=1)
    yield p
    p.close()


def _last_user_id(pg_schema_db):
    """The users.key_user identity sequence's last value (None: never drawn)."""
    with psycopg.connect(pg_schema_db) as admin:
        return admin.execute("select pg_sequence_last_value("
                             "pg_get_serial_sequence('users', 'key_user')::regclass)").fetchone()[0]


def test_signing_in_again_uses_up_no_user_ids(pools, pg_schema_db):
    key = pools.sign_in(SUB, "ada@example.com", "Ada")
    drawn = _last_user_id(pg_schema_db)

    for email in ("ada@example.com", None, "ada@new.example.com", "ada@new.example.com"):
        assert pools.sign_in(SUB, email) == key
    assert _last_user_id(pg_schema_db) == drawn

    with psycopg.connect(pg_schema_db) as admin:  # the email still follows the identity
        assert admin.execute("select email from users where key_user = %s",
                             (key,)).fetchone() == ("ada@new.example.com",)
    assert pools.sign_in("someone-new", "bo@example.com") == key + 1  # a new identity: no gap
    assert pools.signed_in_users() == 2


def test_the_owners_takeover_uses_up_no_user_ids(pools, pg_schema_db):
    drawn = _last_user_id(pg_schema_db)

    assert pools.sign_in(SUB, "owner@example.com", "Owner", claim_local=True) == LOCAL_USER
    assert pools.sign_in(SUB, "owner@example.com", claim_local=True) == LOCAL_USER
    assert pools.sign_in(SUB) == LOCAL_USER
    assert _last_user_id(pg_schema_db) == drawn

    assert pools.sign_in("someone-new", claim_local=True) == LOCAL_USER + 1  # taken: their own


def test_a_disabled_user_is_refused_on_every_sign_in(pools, pg_schema_db):
    """The lookup reads is_enabled each time: nothing remembers a sign-in."""
    key = pools.sign_in(SUB)
    with psycopg.connect(pg_schema_db) as admin:
        admin.execute("update users set is_enabled = false where key_user = %s", (key,))
    for _ in range(2):
        with pytest.raises(errors.InsufficientPrivilege):
            pools.sign_in(SUB)

    with psycopg.connect(pg_schema_db) as admin:
        admin.execute("update users set is_enabled = true where key_user = %s", (key,))
    assert pools.sign_in(SUB) == key


def test_the_function_keeps_its_owner_and_grants(pg_schema_db):
    """`create or replace` with 0004's signature: still one app_sign_in, run
    as worktimer_signin, callable by the app role only."""
    with psycopg.connect(pg_schema_db) as admin:
        rows = admin.execute(
            "select p.oid::regprocedure::text, p.proowner::regrole::text, p.prosecdef, "
            "has_function_privilege('worktimer_app', p.oid, 'execute'), "
            "has_function_privilege('worktimer_readonly', p.oid, 'execute'), "
            "has_function_privilege('public', p.oid, 'execute') "
            "from pg_proc p where p.proname = 'app_sign_in'").fetchall()
    assert rows == [("app_sign_in(text,text,text,boolean)", "worktimer_signin", True,
                     True, False, False)]
