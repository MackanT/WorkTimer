"""Regression (5.1.2): the Docker build context must not carry local state.

`ADD . /app` copies the whole checkout into the image. With only build junk in
.dockerignore, every image held the real database, the key that decrypts its
tracker credentials, .env and the NiceGUI user storage — hidden at runtime by
the data/ mount, but readable by anyone with the image.

6.4.0 (spec release-6-4-0, D6/D7): the image runs as its own user, not root;
nothing started in a container syncs the environment again (`uv run
--no-sync`), and cloudflared is pinned to a release instead of `:latest`.
D9/D10: the app runs on Postgres only — compose's SQLite service is gone, the
Postgres stack starts without a profile, and its services keep their names.
"""

import json
import re
from fnmatch import fnmatchcase

import pytest
import yaml

SECRETS = [
    "data/worktimer.db",
    "data/.pat_key",
    "data/.storage_secret",
    "data/notes/todo.md",
    "data/backups/worktimer_2026-01-01_000000.db",
    "data-pg/.pat_key",
    "backups-pg/worktimer_2026-01-01_000000.dump",
    "backups/worktimer_2026-01-01_000000.db",
    ".env",
    ".nicegui/storage-general.json",
    ".git/config",
    "worktimer.db",
]

NEEDED_BY_THE_BUILD = [
    "main.py",
    "pyproject.toml",
    "uv.lock",
    "src/database.py",
    "config/config_ui.yml",
    "docs/CHANGELOG.md",
    "icons/worktimer.ico",
]


def _patterns(project_root) -> list[str]:
    lines = (project_root / ".dockerignore").read_text(encoding="utf-8").splitlines()
    return [ln.strip().rstrip("/") for ln in lines if ln.strip() and not ln.startswith("#")]


def _excluded(path: str, patterns: list[str]) -> bool:
    """Docker semantics without `**`: a pattern matches a path (or one of its
    parent directories) segment by segment — `*` never crosses a `/`."""
    parts = path.split("/")
    for n in range(1, len(parts) + 1):
        prefix = parts[:n]
        for pat in patterns:
            pat_parts = pat.split("/")
            if len(pat_parts) == len(prefix) and all(
                fnmatchcase(p, q) for p, q in zip(prefix, pat_parts)
            ):
                return True
    return False


def test_no_re_include_rules(project_root):
    assert not [p for p in _patterns(project_root) if p.startswith("!")]


@pytest.mark.parametrize("path", SECRETS)
def test_local_state_stays_out_of_the_image(project_root, path):
    assert _excluded(path, _patterns(project_root)), path


@pytest.mark.parametrize("path", NEEDED_BY_THE_BUILD)
def test_the_app_itself_is_still_copied(project_root, path):
    assert not _excluded(path, _patterns(project_root)), path


# ── 6.4.0: a non-root image, no sync at start-up, a pinned tunnel ──────────


def _dockerfile(project_root) -> list[tuple[str, str]]:
    """(INSTRUCTION, its arguments) in order; continuation lines joined."""
    text = (project_root / "Dockerfile").read_text(encoding="utf-8")
    steps = []
    for line in re.sub(r"\\\n", " ", text).splitlines():
        line = line.strip()
        if line and not line.startswith("#"):
            word, _, args = line.partition(" ")
            steps.append((word.upper(), args.strip()))
    return steps


def _compose(project_root) -> dict:
    return yaml.safe_load((project_root / "docker-compose.yml").read_text(encoding="utf-8"))


def test_the_image_runs_as_its_own_user(project_root):
    steps = _dockerfile(project_root)
    commands = [
        cmd.split() for word, args in steps if word == "RUN" for cmd in args.split("&&")
    ]
    groupadd = next((cmd for cmd in commands if cmd[0] == "groupadd"), [])
    useradd = next((cmd for cmd in commands if cmd[0] == "useradd"), [])
    assert groupadd and useradd, "no user of its own"
    assert "--gid 1000" in " ".join(groupadd) and groupadd[-1] == "worktimer"
    assert "--uid 1000" in " ".join(useradd) and useradd[-1] == "worktimer"
    assert "--gid worktimer" in " ".join(useradd)
    users = [i for i, (word, _) in enumerate(steps) if word == "USER"]
    assert users and steps[users[-1]][1] == "worktimer"
    # built as root, run as worktimer: no RUN after the switch
    assert all(word != "RUN" for word, _ in steps[users[-1] :])


def test_the_app_starts_without_syncing(project_root):
    steps = _dockerfile(project_root)
    entrypoint = [json.loads(args) for word, args in steps if word == "ENTRYPOINT"]
    assert entrypoint[-1] == ["uv", "run", "--no-sync", "-m", "main"]


def test_the_migrator_starts_without_syncing(project_root):
    services = _compose(project_root)["services"]
    assert services["migrate"]["entrypoint"] == ["uv", "run", "--no-sync", "-m", "src.migrator"]
    for name, service in services.items():
        for key in ("entrypoint", "command"):
            cmd = service.get(key)
            if isinstance(cmd, str):
                cmd = cmd.split()
            if cmd and cmd[:2] == ["uv", "run"]:
                assert cmd[2] == "--no-sync", (name, key, cmd)


def test_staging_runs_the_importer_without_syncing(project_root):
    script = (project_root / "scripts" / "staging.sh").read_text(encoding="utf-8")
    assert "uv run --no-sync -m src.importer" in script
    assert not re.findall(r"\buv run\b(?! --no-sync)", script)


def test_cloudflared_is_pinned_to_a_release(project_root):
    image = _compose(project_root)["services"]["cloudflared"]["image"]
    pinned = re.fullmatch(r"\$\{CLOUDFLARED_IMAGE:-cloudflare/cloudflared:([^}]+)\}", image)
    assert pinned, image  # still overridable with CLOUDFLARED_IMAGE
    assert re.fullmatch(r"\d{4}\.\d{1,2}\.\d+", pinned.group(1)), image


# ── 6.4.0: Postgres only, under the names the tunnel and staging.sh use ────


def test_the_postgres_stack_is_the_default(project_root):
    services = _compose(project_root)["services"]

    assert set(services) == {"postgres", "migrate", "worktimer-pg", "backup", "cloudflared"}
    assert "worktimer" not in services  # the SQLite app
    assert {name: s["profiles"] for name, s in services.items() if "profiles" in s} == {
        "cloudflared": ["hosted"]}
    # the tunnel's target, set in the Cloudflare dashboard: worktimer-pg:8080
    assert any(port.endswith(":8080") for port in services["worktimer-pg"]["ports"])
    assert all("DB_NAME" not in str(s.get("environment")) for s in services.values())


def test_staging_starts_the_stack_without_the_postgres_profile(project_root):
    script = (project_root / "scripts" / "staging.sh").read_text(encoding="utf-8")

    assert "--profile postgres" not in script
    assert "compose+=(--profile hosted)" in script  # the tunnel stays opt-in
    assert "services=(migrate worktimer-pg backup)" in script
