"""PAT-at-rest encryption tests (tmp key files, no app boot)."""

import logging

from src.pat_crypto import decrypt_pat, encrypt_pat, is_encrypted

_log = logging.getLogger("test_pat")


def test_round_trip_creates_key_and_prefix(tmp_path):
    db = str(tmp_path / "wt.db")
    enc = encrypt_pat("secret-token", db, _log)
    assert is_encrypted(enc) and "secret-token" not in enc
    assert (tmp_path / ".pat_key").exists()
    assert decrypt_pat(enc, db, _log) == "secret-token"


def test_encrypt_is_idempotent_and_passthrough(tmp_path):
    db = str(tmp_path / "wt.db")
    enc = encrypt_pat("tok", db, _log)
    assert encrypt_pat(enc, db, _log) == enc          # no double encryption
    assert encrypt_pat("", db, _log) == ""            # clearing passes through
    assert decrypt_pat("plaintext", db, _log) == "plaintext"


def test_wrong_key_yields_empty(tmp_path):
    # A backup restored on another machine: encrypted value, different key.
    (tmp_path / "a").mkdir()
    (tmp_path / "b").mkdir()
    enc = encrypt_pat("tok", str(tmp_path / "a" / "wt.db"), _log)
    assert decrypt_pat(enc, str(tmp_path / "b" / "wt.db"), _log) == ""


def test_memory_db_skips_encryption():
    assert encrypt_pat("tok", ":memory:", _log) == "tok"
