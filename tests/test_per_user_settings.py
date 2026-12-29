"""Each user's own settings (v6 Phase 6, slice 3): what Settings writes lives
in the user's folder — config/ itself for user 1, data/users/<key>/config/
for everyone else, the colour palette among them — while the shipped files
and the templates stay shared. Browser-side preferences get the user's own
keys, and each page resolves its styles against its viewer's palette.

Every loader here reads a temp copy of config/: were a change ever to send
writes into the shipped folder, they must land in the copy, never in the
checkout's own config/.
"""

import shutil
from pathlib import Path

import pytest
import yaml

from src.config import ConfigLoader
from src.core import app as core_app
from src.pages import settings
from src.tracker_defaults import load_tracker_defaults
from src.user_paths import pref_key
from src.work_item_settings import save_form_defaults

REPO_CONFIG = Path(__file__).resolve().parents[1] / "config"


@pytest.fixture
def data(tmp_path, monkeypatch):
    """data/ (the database's folder) in a temp dir, as DB_NAME points there."""
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.delenv("WORKTIMER_SETTINGS_DIR", raising=False)
    return tmp_path / "data"


@pytest.fixture
def config(tmp_path, monkeypatch):
    """A copy of config/, and the working directory beside it (the loaders'
    default folder is ./config)."""
    folder = tmp_path / "app" / "config"
    shutil.copytree(REPO_CONFIG, folder)
    monkeypatch.chdir(folder.parent)
    return folder


def test_user_1_writes_to_config_and_everyone_else_to_their_own_folder(data, config):
    local = ConfigLoader(str(config), user_key=1)
    ada = ConfigLoader(str(config), user_key=2)

    assert local.user_folder == config
    assert ada.user_folder == data / "users" / "2" / "config"
    for name in ConfigLoader.USER_FILES:
        assert ada.user_path(name) == ada.user_folder / name
    assert ada.user_path("config_theme.yml") == ada.user_folder / "config_theme.yml"  # her palette
    for shared in ("config_ui.yml", "config_ui_styles.yml", "config_notepad.yml"):
        assert ada.user_path(shared) == config / shared  # shipped, or the install's


def test_a_users_time_settings_are_theirs_alone(data, config):
    shipped = (yaml.safe_load((config / "config_ui.yml").read_text(encoding="utf-8"))
               .get("time_settings") or {})
    (config / "time_settings.yml").write_text("rounding_minutes: 55\n", encoding="utf-8")  # user 1's
    ada = ConfigLoader(str(config), user_key=2)
    ada.user_folder.mkdir(parents=True)
    (ada.user_folder / "time_settings.yml").write_text("rounding_minutes: 45\n", encoding="utf-8")
    bob = ConfigLoader(str(config), user_key=3)

    assert ada.load_all()["ui"].time_settings["rounding_minutes"] == 45
    # Bob has written nothing: the shipped defaults — never user 1's
    assert bob.load_all()["ui"].time_settings.get("rounding_minutes") == shipped.get("rounding_minutes")
    assert (bob.user_folder / "devops_contacts.yml").exists()  # from the shared template


def test_settings_writes_into_the_users_folder(data, config):
    class Core:
        config_loader = ConfigLoader(str(config), user_key=2)

    path = settings._config_path(Core, "time_settings.yml")
    settings._save_yaml(path, {"rounding_minutes": 30})

    assert path == data / "users" / "2" / "config" / "time_settings.yml"
    assert yaml.safe_load(path.read_text(encoding="utf-8")) == {"rounding_minutes": 30}
    assert settings._template_path(Core, "devops_tags.yml") == config / "devops_tags.yml.template"


def test_the_accent_is_per_user_and_travels_with_the_zip_import(data, config, tmp_path, capsys):
    """appearance.yml (the new front end's accent, next-ui-build-5 D2) is one
    of the files Settings writes: the user's own, and the zip import places
    it in their folder as it does the others."""
    import zipfile

    from src import appearance, import_bundle

    assert "appearance.yml" in ConfigLoader.USER_FILES
    ada = ConfigLoader(str(config), user_key=2)
    assert ada.user_path("appearance.yml") == data / "users" / "2" / "config" / "appearance.yml"
    bundle_zip = tmp_path / "wt.zip"
    with zipfile.ZipFile(bundle_zip, "w") as zf:
        zf.writestr("data/worktimer.db", b"SQLite format 3\x00the-rest")
        zf.writestr("config/appearance.yml", b"accent: violet\n")

    with import_bundle.opened(bundle_zip) as bundle:
        assert bundle.settings == {"appearance.yml": b"accent: violet\n"}
        names = import_bundle.place_settings(bundle.settings, ada.user_folder)
    # Settings → Import reloads each file it placed; this one is read when used.
    capsys.readouterr()
    for name in names:
        ada.reload_config(name)

    assert names == ["appearance.yml"]
    assert appearance.read_accent(ada) == "violet"
    assert appearance.read_accent(ConfigLoader(str(config), user_key=3)) == "amber"
    assert "WARNING" not in capsys.readouterr().out


def test_tracker_defaults_are_per_user(data, config):
    ada, bob = ConfigLoader(str(config), user_key=2), ConfigLoader(str(config), user_key=3)

    save_form_defaults(ada, "Ops", "*", {"source": "Ops\\Team"})

    assert ada.user_path("tracker_defaults.yml") == ada.user_folder / "tracker_defaults.yml"
    assert load_tracker_defaults(ada.user_folder) == {"Ops": {"*": {"source": "Ops\\Team"}}}
    assert load_tracker_defaults(bob.user_folder) == {}


def test_each_user_gets_their_own_loader(data, config, monkeypatch):
    monkeypatch.setattr(core_app, "_config_loaders", {})

    ada, bob = core_app.get_config_loader(2), core_app.get_config_loader(3)

    assert ada is core_app.get_config_loader(2)
    assert ada is not bob and (ada.user_key, bob.user_key) == (2, 3)


def test_preferences_are_keyed_by_user():
    assert pref_key(1, "report_customers") == "report_customers"  # saved ones survive
    assert pref_key(2, "report_customers") != pref_key(3, "report_customers")
    assert pref_key(2, "report_customers") != "report_customers"


def test_the_settings_folder_can_live_outside_the_image(data, config, monkeypatch):
    """Under Docker, config/ is the image's — replaced on every build — so
    WORKTIMER_SETTINGS_DIR moves what is written into the mounted data/."""
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(data / "config"))
    local = ConfigLoader(str(config), user_key=1)
    ada = ConfigLoader(str(config), user_key=2)

    assert local.user_path("time_settings.yml") == data / "config" / "time_settings.yml"
    assert local.user_path("config_theme.yml") == data / "config" / "config_theme.yml"
    assert local.user_path("config_ui.yml") == config / "config_ui.yml"  # what ships stays
    assert ada.user_path("time_settings.yml") == data / "users" / "2" / "config" / "time_settings.yml"
    assert ada.user_path("config_theme.yml") == data / "users" / "2" / "config" / "config_theme.yml"
    local.load_all()
    assert (data / "config" / "config_theme.yml").exists()  # from the shipped template


def test_each_viewer_gets_styles_in_their_own_palette(monkeypatch):
    from src import ui_styles

    pink = {"colors": {"accent": "pink-500", "muted": "zinc-400"}}
    teal = {"colors": {"accent": "teal-400", "muted": "stone-400"}}
    styles = ui_styles.UI_STYLES

    for theme, accent in ((pink, "pink-500"), (teal, "teal-400"), (pink, "pink-500")):
        monkeypatch.setattr(ui_styles, "_viewer_theme", lambda theme=theme: theme)
        assert styles.get_layout_classes("section_heading").endswith(f"text-{accent}")
    monkeypatch.setattr(ui_styles, "_viewer_theme", lambda: None)  # outside any page
    ui_styles.UIStyles.configure_theme(teal)
    assert styles.get_layout_classes("section_heading").endswith("text-teal-400")
