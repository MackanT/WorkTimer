"""The start-up check of the data folder (spec release-6-4-0, D36).

The image runs as uid 1000, and Docker creates a missing bind-mounted folder
(data-pg/) as root's: the app must say so plainly at start-up — the folder,
the uid it runs as and the fix — instead of failing at its first write."""

import os
import stat

import pytest

import main

cannot_be_read_only = pytest.mark.skipif(
    not hasattr(os, "geteuid") or os.geteuid() == 0,
    reason="root writes anywhere, and Windows has no uid: a read-only folder can't be made",
)


def test_a_writable_folder_passes_and_is_left_as_it_was(tmp_path):
    folder = tmp_path / "data"
    folder.mkdir()
    (folder / ".pat_key").write_bytes(b"key")

    main.check_data_dir(folder)

    assert sorted(p.name for p in folder.iterdir()) == [".pat_key"]  # no probe left behind


def test_a_missing_folder_is_created(tmp_path):
    folder = tmp_path / "data"

    main.check_data_dir(folder)

    assert folder.is_dir() and not list(folder.iterdir())


@cannot_be_read_only
@pytest.mark.parametrize("missing", [False, True], ids=["read-only", "parent-read-only"])
def test_a_folder_it_cannot_write_stops_the_start(tmp_path, monkeypatch, missing):
    """A read-only folder, or a missing one in a read-only parent: one plain
    message naming the folder, the uid and the chown that fixes it."""
    parent = tmp_path / "app"
    folder = parent / "data"
    folder.mkdir(parents=True)
    if missing:
        folder.rmdir()
    locked = parent if missing else folder
    locked.chmod(stat.S_IRUSR | stat.S_IXUSR)
    monkeypatch.delenv("WORKTIMER_DOCKER", raising=False)
    try:
        with pytest.raises(SystemExit) as stopped:
            main.check_data_dir(folder)
    finally:
        locked.chmod(stat.S_IRWXU)

    message = str(stopped.value)
    assert str(folder.absolute()) in message
    assert f"uid {os.getuid()}" in message
    assert f"sudo chown -R {os.getuid()}:{os.getgid()} {folder.absolute()}" in message
    assert "\n" not in message


@cannot_be_read_only
def test_under_docker_the_fix_names_the_host_folder(tmp_path, monkeypatch):
    folder = tmp_path / "data"
    folder.mkdir()
    folder.chmod(stat.S_IRUSR | stat.S_IXUSR)
    monkeypatch.setenv("WORKTIMER_DOCKER", "1")
    try:
        with pytest.raises(SystemExit) as stopped:
            main.check_data_dir(folder)
    finally:
        folder.chmod(stat.S_IRWXU)

    assert f"sudo chown -R {os.getuid()}:{os.getgid()} data-pg" in str(stopped.value)


@cannot_be_read_only
def test_start_up_stops_before_anything_writes_there(tmp_path, monkeypatch):
    """initialize_app checks data/ (relative to the working directory) before
    the configuration — which creates data/ — is loaded."""
    monkeypatch.chdir(tmp_path)
    (tmp_path / "data").mkdir()
    (tmp_path / "data").chmod(stat.S_IRUSR | stat.S_IXUSR)
    monkeypatch.setenv("DATABASE_URL", "postgresql://worktimer_app@127.0.0.1:1/worktimer")
    monkeypatch.setattr(main, "load_dotenv", lambda: None)  # never the developer's .env

    def too_late():
        raise AssertionError("the configuration was loaded before the data folder was checked")

    monkeypatch.setattr(main, "get_config_loader", too_late)
    try:
        with pytest.raises(SystemExit, match="can't create or write its data folder"):
            main.initialize_app()
    finally:
        (tmp_path / "data").chmod(stat.S_IRWXU)
