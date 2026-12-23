"""The user's accent colour (spec next-ui-build-5 D2, D6; ticket 02):
src/appearance.py reads and writes the user's appearance.yml straight from
disk, with D6's seven keys as its one list. A missing file, one that is not
YAML or not a mapping, and a value that is not one of the keys read as amber.
A save keeps the file's other keys, refuses another key before touching the
file, and lands in the user's own settings folder. NiceGUI never reads it.

The loaders read a temp copy of config/, as tests/test_per_user_settings.py's
do: a write that went astray would land in the copy, never in the checkout.
"""

import ast
import shutil
from pathlib import Path

import pytest
import yaml

from src import appearance
from src.config import ConfigLoader

ROOT = Path(__file__).resolve().parents[1]
REPO_CONFIG = ROOT / "config"


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A copy of config/ as user 1's settings folder, data/ beside it."""
    folder = tmp_path / "app" / "config"
    shutil.copytree(REPO_CONFIG, folder)
    (folder / appearance.FILENAME).unlink(missing_ok=True)  # only what ships
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.delenv("WORKTIMER_SETTINGS_DIR", raising=False)
    monkeypatch.chdir(folder.parent)
    return folder


def test_the_seven_keys_are_d6s_amber_the_default():
    assert appearance.ACCENTS == ("amber", "orange", "rose", "violet", "sky", "teal", "lime")
    assert appearance.DEFAULT == "amber" and appearance.DEFAULT in appearance.ACCENTS


def test_without_a_file_the_accent_is_amber(config):
    loader = ConfigLoader(str(config), user_key=1)

    assert not loader.user_path(appearance.FILENAME).exists()
    assert appearance.read_accent(loader) == "amber"


@pytest.mark.parametrize("content", [
    "accent: pink\n", "accent: Teal\n", "accent: ' teal'\n", "accent: 3\n", "accent:\n",
    "accent: [teal]\n", "other: teal\n", "", "- teal\n", "teal\n", "accent: [teal\n",
    b"\xff\xfe accent: teal",
], ids=["unknown", "case", "spaces", "number", "empty", "a-list", "no-accent", "empty-file",
        "a-list-file", "plain-text", "not-yaml", "not-utf-8"])
def test_a_value_that_is_not_one_of_the_seven_reads_as_amber(config, content):
    loader = ConfigLoader(str(config), user_key=1)
    path = loader.user_path(appearance.FILENAME)
    if isinstance(content, bytes):
        path.write_bytes(content)
    else:
        path.write_text(content, encoding="utf-8")

    assert appearance.read_accent(loader) == "amber"


@pytest.mark.parametrize("accent", appearance.ACCENTS)
def test_each_accent_is_saved_and_read_back(config, accent):
    loader = ConfigLoader(str(config), user_key=1)

    assert appearance.save_accent(loader, accent) == accent

    path = config / appearance.FILENAME  # user 1's settings folder
    assert yaml.safe_load(path.read_text(encoding="utf-8")) == {"accent": accent}
    assert appearance.read_accent(loader) == accent
    # Straight from disk: a loader made afterwards (another process) reads it too.
    assert appearance.read_accent(ConfigLoader(str(config), user_key=1)) == accent
    assert not path.with_name(f"{path.name}.saving").exists()


def test_a_save_keeps_the_files_other_keys(config):
    loader = ConfigLoader(str(config), user_key=1)
    path = loader.user_path(appearance.FILENAME)
    path.write_text("accent: sky\nlater: kept\n", encoding="utf-8")

    appearance.save_accent(loader, "rose")

    assert yaml.safe_load(path.read_text(encoding="utf-8")) == {"accent": "rose", "later": "kept"}


@pytest.mark.parametrize("content", ["accent: [teal\n", "- teal\n"], ids=["not-yaml", "a-list"])
def test_a_save_replaces_a_file_that_holds_no_settings(config, content):
    loader = ConfigLoader(str(config), user_key=1)
    path = loader.user_path(appearance.FILENAME)
    path.write_text(content, encoding="utf-8")

    appearance.save_accent(loader, "lime")

    assert yaml.safe_load(path.read_text(encoding="utf-8")) == {"accent": "lime"}


@pytest.mark.parametrize("accent", ["pink", "Amber", "", "#fbbf24", None])
def test_a_save_of_another_key_is_refused_before_the_file_is_touched(config, accent):
    loader = ConfigLoader(str(config), user_key=1)
    path = loader.user_path(appearance.FILENAME)
    path.write_text("accent: violet\n", encoding="utf-8")

    with pytest.raises(ValueError, match="is not an accent"):
        appearance.save_accent(loader, accent)

    assert path.read_text(encoding="utf-8") == "accent: violet\n"


def test_each_users_accent_is_their_own(tmp_path, config):
    local = ConfigLoader(str(config), user_key=1)
    ada, bob = ConfigLoader(str(config), user_key=2), ConfigLoader(str(config), user_key=3)

    appearance.save_accent(ada, "teal")

    assert ada.user_path(appearance.FILENAME) == (
        tmp_path / "data" / "users" / "2" / "config" / appearance.FILENAME)
    assert appearance.read_accent(ada) == "teal"
    assert appearance.read_accent(bob) == "amber"
    assert appearance.read_accent(local) == "amber"
    assert not (config / appearance.FILENAME).exists()  # user 1's folder untouched
    assert not bob.user_path(appearance.FILENAME).exists()


def test_the_settings_folder_can_live_outside_the_image(tmp_path, config, monkeypatch):
    """Under Docker user 1's settings sit in the mounted data folder
    (WORKTIMER_SETTINGS_DIR), the accent among them."""
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "data" / "config"))
    local = ConfigLoader(str(config), user_key=1)

    appearance.save_accent(local, "orange")

    assert (tmp_path / "data" / "config" / appearance.FILENAME).exists()
    assert not (config / appearance.FILENAME).exists()


def _imports_appearance(tree: ast.AST) -> bool:
    """The module imports src/appearance.py, in any of the forms it can."""
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            if any(alias.name.split(".")[-1] == "appearance" for alias in node.names):
                return True
        elif isinstance(node, ast.ImportFrom):
            if (node.module or "").split(".")[-1] == "appearance":
                return True
            if node.module in (None, "src") and any(a.name == "appearance" for a in node.names):
                return True
    return False


def test_niceguis_pages_never_read_the_accent():
    """Its colours stay its own (decision 53 Q4): only the API reads the file."""
    readers = sorted(path.relative_to(ROOT).as_posix() for path in (ROOT / "src").rglob("*.py")
                     if _imports_appearance(ast.parse(path.read_text(encoding="utf-8"))))

    assert readers and all(r.startswith("src/api/") for r in readers), readers
