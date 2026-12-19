"""The test copy (6.4.1; docs/staging.md, Test copy).

scripts/test-copy.sh runs a branch beside the live WorkTimer, on a copy of
the live data, and records the file tree it ran; `staging.sh up` deploys
only a recorded tree (or anything with --untested). The copy must never
touch what live runs: its own images, no token key, no tracker tokens, no
backups, pings or tunnel. 6.5.0: it runs the new front end — its own .env
gets WORKTIMER_NEXT_UI=1, live's is never touched.
"""

import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml


def _compose(project_root) -> dict:
    return yaml.safe_load((project_root / "docker-compose.yml").read_text(encoding="utf-8"))


def _script(project_root) -> str:
    return (project_root / "scripts" / "test-copy.sh").read_text(encoding="utf-8")


def _image(service: dict, tag: str | None) -> str:
    """The service's image with WORKTIMER_IMAGE_TAG set to tag (None: unset)."""
    return re.sub(r"\$\{WORKTIMER_IMAGE_TAG:-([^}]*)\}",
                  lambda m: tag if tag is not None else m.group(1), service["image"])


# ── Images: live keeps its names, the copy gets its own ─────────────────────


def test_live_images_keep_their_names(project_root):
    services = _compose(project_root)["services"]

    assert _image(services["worktimer-pg"], None) == "worktimer-app:pg"
    assert _image(services["migrate"], None) == "worktimer-app:pg"  # runs what the app builds
    assert _image(services["backup"], None) == "worktimer-backup:latest"


def test_the_copy_builds_images_of_its_own(project_root):
    services = _compose(project_root)["services"]
    built = ("worktimer-pg", "migrate", "backup")

    live = {_image(services[name], None) for name in built}
    copy = {_image(services[name], "test") for name in built}

    assert copy == {"worktimer-app:test", "worktimer-backup:test"}
    assert not live & copy


def test_the_copy_refuses_a_branch_that_would_build_live_images(project_root):
    script = _script(project_root)

    assert "config --images" in script and "would build live's images" in script


# ── What the copy takes from live, and what it leaves ───────────────────────


def test_the_copy_env_is_its_own(project_root):
    env = re.search(r'cat > "\$copy/\.env" <<EOF\n(.*?)\nEOF', _script(project_root), re.S)
    assert env
    names = set(re.findall(r"^([A-Z_]+)=", env.group(1), re.M))

    assert {"COMPOSE_PROJECT_NAME", "WORKTIMER_IMAGE_TAG", "PG_PORT", "PG_APP_PORT",
            "POSTGRES_PASSWORD", "WORKTIMER_APP_PASSWORD",
            "WORKTIMER_READONLY_PASSWORD"} <= names
    assert "COMPOSE_PROJECT_NAME=worktimer-test" in env.group(1)
    assert "WORKTIMER_IMAGE_TAG=test" in env.group(1)
    # single-user, no tunnel, no monitoring pings
    assert not names & {"WORKTIMER_AUTH", "CLOUDFLARE_TUNNEL_TOKEN", "HEALTHCHECK_APP_URL",
                        "HEALTHCHECK_BACKUP_URL", "HOST"}


def test_the_copy_runs_single_user_on_hosted_data(project_root):
    """6.4.2: a copy of live has signed-in users, which a single-user start
    refuses unless WORKTIMER_TEST_COPY=1 — written into every copy's .env,
    also one made before the switch existed."""
    script = _script(project_root)
    services = _compose(project_root)["services"]

    assert ("grep -q '^WORKTIMER_TEST_COPY=1$' \"$copy/.env\" || "
            "echo 'WORKTIMER_TEST_COPY=1' >> \"$copy/.env\"") in script
    # passed to the app only, and off unless the copy's .env sets it
    passed = {name for name, s in services.items()
              if any("WORKTIMER_TEST_COPY" in e for e in s.get("environment", []))}
    assert passed == {"worktimer-pg"}
    assert "WORKTIMER_TEST_COPY=${WORKTIMER_TEST_COPY:-}" in services["worktimer-pg"]["environment"]


def test_the_copy_runs_the_new_front_end(project_root):
    """6.5.0 (spec next-ui-build-1, decision 20): the copy's .env turns the
    new front end on, as it does WORKTIMER_TEST_COPY — also in a copy made
    before the switch existed."""
    script = _script(project_root)

    assert ("grep -q '^WORKTIMER_NEXT_UI=1$' \"$copy/.env\" || "
            "echo 'WORKTIMER_NEXT_UI=1' >> \"$copy/.env\"") in script
    assert "WORKTIMER_NEXT_UI=${WORKTIMER_NEXT_UI:-}" in (
        _compose(project_root)["services"]["worktimer-pg"]["environment"])


def test_only_the_copys_env_is_ever_written(project_root):
    script = _script(project_root)

    written = re.findall(r'>>?\s*"([^"]*\.env)"', script)
    assert written and set(written) == {"$copy/.env"}
    assert "$live/.env" not in script


def test_the_copy_never_takes_the_token_key(project_root):
    script = _script(project_root)
    backup = (project_root / "scripts" / "pg_backup.sh").read_text(encoding="utf-8")

    # the same files a backup holds
    for exclude in ("--exclude=.pat_key", "--exclude=.storage_secret", "--exclude=./import",
                    "--exclude=backups"):
        assert exclude in script and exclude in backup, exclude


def _tables_with_tokens(project_root) -> set[str]:
    tables = set()
    for path in sorted((project_root / "migrations").glob("*.sql")):
        sql = path.read_text(encoding="utf-8")
        for name, body in re.findall(r"create table (\w+) \((.*?)\n\);", sql, re.S | re.I):
            if re.search(r"^\s*pat_token\s", body, re.M):
                tables.add(name)
        tables |= set(re.findall(r"alter table (\w+)\s+add column (?:if not exists )?pat_token",
                                 sql, re.I))
    return tables


def test_the_copy_clears_every_tracker_token(project_root):
    script = _script(project_root)
    tables = _tables_with_tokens(project_root)

    assert tables  # the check still finds the schema's token columns
    for table in tables:
        assert f"update {table} set pat_token = null" in script, table


def test_my_tokens_keeps_only_the_owners_tokens(project_root):
    """6.4.3 (Phase B decision 6): --my-tokens keeps user 1's tokens, with the
    key that opens them; everyone else's are cleared all the same."""
    script = _script(project_root)

    for table in _tables_with_tokens(project_root):
        assert (f"update {table} set pat_token = null where pat_token is not null "
                "and fk_user <> 1") in script, table
    # the key: copied only under --my-tokens, readable by the app's user only
    assert re.search(r'if \$my_tokens; then\n(\s+#[^\n]*\n)*\s+install -m 600 -o 1000 -g 1000 '
                     r'"\$live/data-pg/\.pat_key" "\$copy/data-pg/\.pat_key"', script)
    assert script.count('"$live/data-pg/.pat_key"') == 2  # the check that it exists, the copy


@pytest.fixture
def lone_script(tmp_path, project_root):
    """test-copy.sh in a live checkout of its own, without a token key."""
    (tmp_path / "live" / "scripts").mkdir(parents=True)
    script = tmp_path / "live" / "scripts" / "test-copy.sh"
    shutil.copy(project_root / "scripts" / "test-copy.sh", script)
    return script


def _copy_script(script, *args, tmp_path):
    env = {**os.environ, "WORKTIMER_TEST_DIR": str(tmp_path / "copy")}
    return subprocess.run(["bash", str(script), *args], env=env, capture_output=True, text=True)


needs_bash = pytest.mark.skipif(sys.platform == "win32" or not shutil.which("bash"),
                                reason="needs bash")


@needs_bash
def test_keep_and_my_tokens_do_not_go_together(lone_script, tmp_path):
    result = _copy_script(lone_script, "up", "main", "--keep", "--my-tokens", tmp_path=tmp_path)

    assert result.returncode == 2
    assert "--keep | --my-tokens" in result.stdout  # the usage
    assert not (tmp_path / "copy").exists()  # nothing checked out or made


@needs_bash
def test_the_usage_says_the_new_front_end_is_on(lone_script, tmp_path):
    result = _copy_script(lone_script, tmp_path=tmp_path)

    assert result.returncode == 2
    assert "WORKTIMER_NEXT_UI=1" in result.stdout
    assert "/next/time" in result.stdout
    # the whole comment block, and nothing of the code after it
    assert result.stdout.rstrip().endswith("from live it only reads.")


@needs_bash
def test_my_tokens_needs_a_token_key_on_live(lone_script, tmp_path):
    result = _copy_script(lone_script, "up", "main", "--my-tokens", tmp_path=tmp_path)

    assert result.returncode == 2
    assert "live has no token key" in result.stderr
    assert not (tmp_path / "copy").exists()


def test_the_copy_starts_no_backups_and_no_tunnel(project_root):
    script = _script(project_root)
    started = re.findall(r"copy_compose up -d --wait ([\w -]+)", script)

    assert started == ["postgres", "migrate worktimer-pg"]
    assert "--profile" not in script
    assert "--build" not in script  # builds only worktimer-pg, explicitly


# ── staging.sh up: only what the copy has run ───────────────────────────────


needs_shell = pytest.mark.skipif(
    sys.platform == "win32" or not shutil.which("bash") or not shutil.which("git"),
    reason="needs bash and git")

_GIT_ENV = {
    "GIT_AUTHOR_NAME": "test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
    "GIT_COMMITTER_NAME": "test", "GIT_COMMITTER_EMAIL": "test@example.invalid",
    "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
}


def _run(args, cwd, env, check=True):
    return subprocess.run([str(a) for a in args], cwd=cwd, env=env, check=check,
                          capture_output=True, text=True)


@pytest.fixture
def server(tmp_path, project_root):
    """origin (GitHub), dev (where branches are made) and live (the server's
    checkout, with its .env), plus a docker that only logs its arguments."""
    env = {**os.environ, **_GIT_ENV}
    origin, dev, live, copy = (tmp_path / n for n in ("origin.git", "dev", "live", "copy"))
    _run(["git", "init", "-q", "--bare", "-b", "main", origin], tmp_path, env)
    _run(["git", "init", "-q", "-b", "main", dev], tmp_path, env)
    (dev / "scripts").mkdir()
    shutil.copy(project_root / "scripts" / "staging.sh", dev / "scripts" / "staging.sh")
    (dev / "app.txt").write_text("v1\n")
    _run(["git", "add", "-A"], dev, env)
    _run(["git", "commit", "-q", "-m", "v1"], dev, env)
    _run(["git", "remote", "add", "origin", origin], dev, env)
    _run(["git", "push", "-q", "-u", "origin", "main"], dev, env)
    _run(["git", "clone", "-q", origin, live], tmp_path, env)
    (live / ".env").write_text(
        "POSTGRES_PASSWORD=a\nWORKTIMER_APP_PASSWORD=b\nWORKTIMER_READONLY_PASSWORD=c\n")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "docker").write_text('#!/bin/sh\necho "$*" >> "$DOCKER_LOG"\n')
    (bin_dir / "docker").chmod(0o755)
    copy.mkdir()
    env.update(PATH=f"{bin_dir}{os.pathsep}{env['PATH']}", DOCKER_LOG=str(tmp_path / "docker.log"),
               WORKTIMER_TEST_DIR=str(copy))
    return SimpleNamespace(dev=dev, live=live, copy=copy, env=env, log=tmp_path / "docker.log")


def _commit(server, text, branch="main"):
    _run(["git", "checkout", "-q", branch], server.dev, server.env)
    (server.dev / "app.txt").write_text(text)
    _run(["git", "commit", "-q", "-am", text], server.dev, server.env)
    _run(["git", "push", "-q", "origin", branch], server.dev, server.env)


def _rev(server, rev, repo=None):
    return _run(["git", "rev-parse", rev], repo or server.dev, server.env).stdout.strip()


def _record(server, commit):
    """test-copy.sh's line for a run of commit: date, time, branch, commit, tree, data."""
    tree = _rev(server, f"{commit}^{{tree}}")
    with open(server.copy / "tested-trees.txt", "a", encoding="utf-8") as f:
        f.write(f"2026-12-16 10:00 feat/x {commit[:7]} {tree} copied\n")


def _up(server, *args):
    return _run(["bash", server.live / "scripts" / "staging.sh", "up", *args], server.live,
                server.env, check=False)


def _deployed(server):
    return server.log.read_text() if server.log.exists() else ""


@needs_shell
def test_up_refuses_code_the_test_copy_has_not_run(server):
    before = _rev(server, "HEAD", server.live)
    _commit(server, "v2")

    result = _up(server)

    assert result.returncode == 2
    assert "has not run on the test copy" in result.stderr
    assert "staging.sh up --untested" in result.stderr
    assert _rev(server, "HEAD", server.live) == before  # nothing pulled
    assert _deployed(server) == ""  # nothing built or started


@needs_shell
def test_up_deploys_the_merge_of_a_tested_branch(server):
    _run(["git", "checkout", "-q", "-b", "feat/x"], server.dev, server.env)
    _commit(server, "v2", branch="feat/x")
    _record(server, _rev(server, "feat/x"))
    # the PR's merge commit: a new commit, the same tree
    _run(["git", "checkout", "-q", "main"], server.dev, server.env)
    _run(["git", "merge", "-q", "--no-ff", "-m", "merge feat/x", "feat/x"], server.dev, server.env)
    _run(["git", "push", "-q", "origin", "main"], server.dev, server.env)

    result = _up(server)

    assert result.returncode == 0, result.stderr
    assert _rev(server, "HEAD", server.live) == _rev(server, "main")
    assert "compose up -d --build migrate worktimer-pg backup" in _deployed(server)


@needs_shell
def test_up_refuses_a_merge_whose_tree_differs_from_the_tested_branch(server):
    _run(["git", "checkout", "-q", "-b", "feat/x"], server.dev, server.env)
    _commit(server, "v2", branch="feat/x")
    _record(server, _rev(server, "feat/x"))
    # main moved on after the test: the merge holds code the copy never ran
    _run(["git", "checkout", "-q", "main"], server.dev, server.env)
    (server.dev / "other.txt").write_text("another change\n")
    _run(["git", "add", "other.txt"], server.dev, server.env)
    _run(["git", "commit", "-q", "-m", "another change"], server.dev, server.env)
    _run(["git", "merge", "-q", "--no-ff", "-m", "merge feat/x", "feat/x"], server.dev, server.env)
    _run(["git", "push", "-q", "origin", "main"], server.dev, server.env)

    result = _up(server)

    assert result.returncode == 2
    assert "merge feat/x" in result.stderr  # names what has not run


@needs_shell
def test_up_untested_deploys_anyway(server):
    _commit(server, "v2")

    result = _up(server, "--untested")

    assert result.returncode == 0, result.stderr
    assert "which has not run on the test copy (--untested)" in result.stdout
    assert _rev(server, "HEAD", server.live) == _rev(server, "main")
    assert "compose up -d --build" in _deployed(server)


@needs_shell
def test_up_rejects_an_unknown_option(server):
    result = _up(server, "--force")

    assert result.returncode == 2
    assert _deployed(server) == ""


# ── test-copy.sh up: the copy's .env, never live's ──────────────────────────


@pytest.fixture
def copy_server(server, project_root):
    """The server with test-copy.sh in live's checkout, live's data-pg/, a
    pushed branch feat/x, and a chown that only succeeds (the files are the
    test's own)."""
    (server.live / "scripts").mkdir(exist_ok=True)
    shutil.copy(project_root / "scripts" / "test-copy.sh", server.live / "scripts" / "test-copy.sh")
    (server.live / "data-pg").mkdir()
    (server.live / "data-pg" / "notes.md").write_text("a note\n")
    bin_dir = Path(server.env["PATH"].split(os.pathsep)[0])
    (bin_dir / "chown").write_text("#!/bin/sh\nexit 0\n")
    (bin_dir / "chown").chmod(0o755)
    _run(["git", "checkout", "-q", "-b", "feat/x"], server.dev, server.env)
    _commit(server, "v2", branch="feat/x")
    return server


def _copy_up(server, *args):
    return _run(["bash", server.live / "scripts" / "test-copy.sh", "up", "feat/x", *args],
                server.live, server.env, check=False)


def _settings(env_file: Path) -> list[str]:
    return [line for line in env_file.read_text().splitlines() if line and not line.startswith("#")]


@needs_shell
def test_up_turns_the_new_front_end_on_in_the_copy_only(copy_server):
    live_env = copy_server.live / ".env"
    before = (live_env.read_bytes(), live_env.stat().st_mtime_ns)

    result = _copy_up(copy_server)

    assert result.returncode == 0, result.stderr
    settings = _settings(copy_server.copy / ".env")
    assert settings.count("WORKTIMER_NEXT_UI=1") == 1
    assert settings.count("WORKTIMER_TEST_COPY=1") == 1
    assert (live_env.read_bytes(), live_env.stat().st_mtime_ns) == before


@needs_shell
def test_up_turns_it_on_in_a_copy_made_before_the_switch(copy_server):
    """A copy whose .env predates 6.5.0 gets the line added, once; the rest
    of its .env (its passwords) stays as it was."""
    assert _copy_up(copy_server).returncode == 0
    env_file = copy_server.copy / ".env"
    older = [line for line in env_file.read_text().splitlines()
             if line != "WORKTIMER_NEXT_UI=1"]
    env_file.write_text("\n".join(older) + "\n")
    live_env = copy_server.live / ".env"
    before = (live_env.read_bytes(), live_env.stat().st_mtime_ns)

    for _ in range(2):  # again: still once
        result = _copy_up(copy_server, "--keep")
        assert result.returncode == 0, result.stderr

    assert env_file.read_text().splitlines() == [*older, "WORKTIMER_NEXT_UI=1"]
    assert (live_env.read_bytes(), live_env.stat().st_mtime_ns) == before
