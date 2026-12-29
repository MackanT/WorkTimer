"""The images API (spec next-ui-build-8 D9, ticket 05): POST
/api/work-item-images (the raw image, uploaded to the customer's own tracker
or staged for a Jira add), GET …/staged/{token} (a staged image of the
user's own) and GET …/attachment?url= (the tracker's image through the
user's own connection that owns it), through src/work_item_images.py.

With the Demo tracker (WORKTIMER_DEMO=1), as the seed sets it up: user 1's
Demo Webshop (Azure-like, its main project Webshop and Data Platform) and
Demo Helpdesk (Jira-like) on the Demo board, and Acme on no tracker. The
Demo's attachments are made up here (`attachments`): the Webshop takes an
image on its project, the Helpdesk only on an issue, as Jira, and each owns
the attachment URLs of its kind. The app as main.py puts it together, on a
throwaway database of the dev Postgres, inside one TestClient session so the
engine the API starts keeps connecting in the background between requests.
"""

import asyncio
import contextlib
import logging
import threading
import time

import psycopg
import pytest
from fastapi import FastAPI
from starlette.testclient import TestClient

import main
from _access import ADA, CONFIG, token, verifier
from src import api, auth, work_item_images
from src import globals as wt_globals
from src.api import routes_tracker, routes_work_item_images
from src.auth import ACCESS_HEADER, AuthConfig
from src.core import app as core_app
from src.http_safety import FILE_HEADERS
from src.trackers.base import TrackerCapabilities
from src.trackers.demo import DATA_PLATFORM, HELPDESK, WEBSHOP, DemoJiraProvider, DemoProvider

SYNC_SECONDS = 15
DEMO_ORG = "https://demo.invalid"
TRACKER = "Demo board"
SHOP, HELP = "Demo Webshop", "Demo Helpdesk"
URL = "/api/work-item-images"
PNG = b"\x89PNG\r\n\x1a\nmade-up"
AS_PNG = {"Content-Type": "image/png"}
LIMIT = work_item_images.MAX_BYTES
WEBSHOP_FILES = f"{DEMO_ORG}/_apis/wit/attachments/"
HELPDESK_FILES = f"{DEMO_ORG}/rest/api/3/attachment/content/"


def _quiet(name="test.api_work_item_images") -> logging.Logger:
    log = logging.getLogger(name)
    log.handlers, log.propagate = [logging.NullHandler()], False
    return log


# ── The app, its database and the Demo tracker ──────────────────────────────


class _App(FastAPI):
    """The app as NiceGUI gives it: FastAPI plus on_startup (the heartbeat's)."""

    def on_startup(self, handler):
        self.startup = handler


async def _settle(task: asyncio.Task):
    """A background task ended: waited for briefly, else cancelled."""
    with contextlib.suppress(BaseException):
        await asyncio.wait_for(task, timeout=SYNC_SECONDS)


@pytest.fixture
def client(monkeypatch):
    """The app with the switch and the Demo tracker on; no tracker engine,
    start lock, pause, background start, sync or staged image left from
    another test. One TestClient session: the engine's start and syncs run
    on in its loop."""
    monkeypatch.setenv(api.SWITCH, "1")
    monkeypatch.setenv("WORKTIMER_DEMO", "1")
    monkeypatch.setattr(routes_tracker, "SYNCS", routes_tracker.UserSyncs())
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    monkeypatch.setattr(core_app, "_tracker_init_locks", {})
    monkeypatch.setattr(core_app, "_tracker_resets", {})
    monkeypatch.setattr(core_app, "_tracker_not_connected", {})
    monkeypatch.setattr(core_app, "_tracker_background_starts", {})
    monkeypatch.setattr(core_app, "_app_cores", {})
    monkeypatch.setattr(work_item_images, "_STAGED", {})
    app = _App()
    main.install_routes(app)
    with TestClient(app) as test_client:
        yield test_client
        tasks = [*core_app._tracker_background_starts.values(),
                 *routes_tracker.SYNCS.tasks.values()]
        for task in tasks:
            test_client.portal.call(_settle, task)
        for engine in list(core_app._tracker_engines.values()):
            test_client.portal.call(engine.stop_scheduled_updates)


@pytest.fixture
def app_db(pg_schema_db, pg_logins, tmp_path, monkeypatch):
    """A fresh database as the app's DATABASE_URL, single-user; the data
    folder (and its token key) and user 1's settings in tmp_path. Yields the
    admin conninfo."""
    from psycopg.conninfo import make_conninfo

    url = make_conninfo(pg_schema_db, user="worktimer_app", password=pg_logins["worktimer_app"])
    monkeypatch.setenv("DATABASE_URL", url)
    monkeypatch.delenv("DATABASE_URL_READONLY", raising=False)
    monkeypatch.setenv("DB_NAME", str(tmp_path / "data" / "worktimer.db"))
    monkeypatch.setenv("WORKTIMER_SETTINGS_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr(core_app, "_config_loaders", {})
    monkeypatch.setattr(auth, "_config", AuthConfig())
    monkeypatch.setattr(auth, "_verifier", None)
    (tmp_path / "data").mkdir()  # the token key goes there
    (tmp_path / "settings").mkdir()
    yield pg_schema_db
    for key in [k for k in wt_globals._shared_databases if k[0] == url]:
        wt_globals._shared_databases.pop(key)
    if url in wt_globals._shared_pools:
        wt_globals._shared_pools.pop(url).close()


def _data_layer(user_key: int, tmp_path):
    """The user's shared data layer, the one the API and their tabs use."""
    return wt_globals.QueryEngine(str(tmp_path / "data" / "worktimer.db"),
                                  _quiet("worktimer.tests"), user_key=user_key).db


@pytest.fixture
def db(app_db, tmp_path):
    """User 1 as the seed makes them: Demo Webshop on both Demo projects,
    Demo Helpdesk on the Jira-like one, both on the Demo board, and Acme on
    no tracker."""
    layer = _data_layer(1, tmp_path)
    layer.insert_tracker(TRACKER, "demo", org_url=DEMO_ORG, pat_token="no token needed")
    layer.insert_customer(SHOP, "2025-01-01", 1100, tracker_name=TRACKER,
                          tracker_project=WEBSHOP, color="#a3e635")
    layer.update_customer(SHOP, SHOP, extra_tracker_projects=[DATA_PLATFORM])
    layer.insert_customer(HELP, "2025-01-01", 1000, tracker_name=TRACKER,
                          tracker_project=HELPDESK, color="#a78bfa")
    layer.insert_customer("Acme", "2025-01-01", 1000, color="#38bdf8")
    return layer


class _Attachments:
    """The Demo's made-up attachments: what each upload got, and the files
    its URLs answer; `fetched` is every URL a provider fetched."""

    def __init__(self):
        self.uploads, self.files, self.fetched = [], {}, []
        self.refuse = False

    def upload(self, provider, file_name, content, work_item_id, project):
        jira = isinstance(provider, DemoJiraProvider)
        self.uploads.append((provider.project_name, file_name, content, work_item_id, project))
        if self.refuse or (jira and not work_item_id):  # Jira: only on an issue
            return None
        url = f"{HELPDESK_FILES if jira else WEBSHOP_FILES}{len(self.uploads)}"
        self.files[url] = (content, "image/png")
        return url


@pytest.fixture
def attachments(monkeypatch) -> _Attachments:
    """Both Demo providers take images: the Webshop on its project, the
    Helpdesk on an issue only (attachments_require_item, as Jira); each owns
    the URLs of its kind and answers those it holds."""
    made = _Attachments()

    def upload(self, file_name, content, work_item_id=None, project=None):
        return made.upload(self, file_name, content, work_item_id, project)

    def owns(files):
        return lambda self, url: str(url).startswith(files)

    def fetch(self, url):
        made.fetched.append(url)
        return made.files.get(url)

    caps = dict(board_columns=True, hierarchy=True, comments=True, attachments=True)
    monkeypatch.setattr(DemoProvider, "capabilities",
                        classmethod(lambda cls: TrackerCapabilities(**caps)))
    monkeypatch.setattr(DemoJiraProvider, "capabilities", classmethod(
        lambda cls: TrackerCapabilities(**caps, attachments_require_item=True,
                                        distinct_board_column=False)))
    for provider, files in ((DemoProvider, WEBSHOP_FILES), (DemoJiraProvider, HELPDESK_FILES)):
        monkeypatch.setattr(provider, "upload_attachment", upload)
        monkeypatch.setattr(provider, "owns_attachment_url", owns(files))
        monkeypatch.setattr(provider, "fetch_attachment", fetch)
    return made


@pytest.fixture
def hosted(monkeypatch):
    """Sign-in through Cloudflare Access, its keys local."""
    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())


@pytest.fixture
def rejected_token(monkeypatch):
    """The Demo tracker refuses the token at once, as an expired one is
    refused: the start ends NO_CUSTOMERS and the user's trackers are
    not_connected within the pause after it."""
    def refused(self):
        raise ConnectionError("401 Unauthorized: the token has expired")

    for provider in (DemoProvider, DemoJiraProvider):
        monkeypatch.setattr(provider, "connect", refused)


@pytest.fixture
def slow_connect(monkeypatch):
    """The Demo tracker connects only once `.set()`."""
    release = threading.Event()
    connect = DemoProvider.connect

    def waiting(self):
        release.wait(SYNC_SECONDS)
        connect(self)

    monkeypatch.setattr(DemoProvider, "connect", waiting)
    yield release
    release.set()


def _until(condition, seconds=SYNC_SECONDS):
    deadline = time.monotonic() + seconds
    while not condition():
        assert time.monotonic() < deadline, "timed out waiting"
        time.sleep(0.05)


def _ready(client, headers=None):
    """The user's tracker engine, once their trackers are connected and
    nothing syncs any more."""
    def settled():
        status = client.get("/api/tracker/sync", headers=headers).json()
        return status["state"] != "connecting" and not status["running"]

    _until(settled)
    assert client.get("/api/tracker/sync", headers=headers).json()["state"] == "ready"
    return core_app.get_tracker_engine(1)


def _ids(layer) -> dict:
    return {c.customer_name: c.customer_id for c in layer.get_customer_list()}


def _user_key(app_db, sub: str) -> int:
    with psycopg.connect(app_db) as admin:
        [(key,)] = admin.execute("select key_user from users where bk_user = %s",
                                 (sub,)).fetchall()
    return key


def _post(client, customer_id, body=PNG, headers=AS_PNG, **params):
    return client.post(URL, params={"customer_id": customer_id, **params}, content=body,
                       headers=headers)


def _staged_path(url: str) -> str:
    """The staged image's route, as the description's Preview loads it."""
    assert url.startswith(work_item_images.API_STAGED), url
    return url


def _file_headers(response) -> bool:
    return all(response.headers[name] == value for name, value in FILE_HEADERS.items())


# ── POST: the upload ────────────────────────────────────────────────────────


@pytest.mark.postgres
def test_an_image_goes_to_the_customers_own_tracker(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    on_item = _post(client, ids[SHOP], item_id=103)
    assert on_item.status_code == 201, on_item.text
    assert on_item.json() == {"url": f"{WEBSHOP_FILES}1"}
    new_item = _post(client, ids[SHOP], b"GIF89a", {"Content-Type": "image/gif"},
                     project=DATA_PLATFORM, name="diagram.gif")
    assert new_item.status_code == 201 and new_item.json()["url"] == f"{WEBSHOP_FILES}2"
    # A Jira issue that exists takes it at once, staged or not.
    on_issue = _post(client, ids[HELP], item_id=102, stage="true")
    assert on_issue.json() == {"url": f"{HELPDESK_FILES}3"}

    assert attachments.uploads == [(WEBSHOP, "image.png", PNG, 103, None),
                                   (WEBSHOP, "diagram.gif", b"GIF89a", None, DATA_PLATFORM),
                                   (HELPDESK, "image.png", PNG, 102, None)]
    assert work_item_images._STAGED == {}


@pytest.mark.postgres
def test_a_jira_add_stages_its_image_until_the_item_exists(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    response = _post(client, ids[HELP], stage="true", name="shot.png")
    assert response.status_code == 201, response.text
    url = _staged_path(response.json()["url"])
    assert attachments.uploads == []

    preview = client.get(url)
    assert (preview.status_code, preview.content, preview.headers["content-type"]) == (
        200, PNG, "image/png")
    assert _file_headers(preview)
    # The add's create takes it, in the API's form as in NiceGUI's.
    assert work_item_images.take_staged_images(f"Steps\n\n![image]({url})", 1) == [
        (url, "shot.png", PNG)]
    assert client.get(url).status_code == 404  # taken


@pytest.mark.postgres
def test_staging_needs_no_connection_and_holds_its_cap_per_user(client, db, slow_connect,
                                                                 monkeypatch):
    ids = _ids(db)
    monkeypatch.setattr(work_item_images, "MAX_PER_USER", 2)  # 30 in the app

    for _ in range(2):
        assert _post(client, ids[HELP], stage="true").status_code == 201
    response = _post(client, ids[HELP], stage="true")
    assert (response.status_code, response.json(), len(work_item_images._STAGED)) == (
        409, {"detail": work_item_images.TOO_MANY}, 2)


@pytest.mark.postgres
def test_over_10_mb_is_413_whether_or_not_its_length_is_told(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    def chunks(size):  # no Content-Length: the cap is counted as it arrives
        sent = 0
        while sent < size:
            piece = min(1024 * 1024, size - sent)
            sent += piece
            yield b"x" * piece

    for stage in ("true", "false"):
        told = _post(client, ids[HELP], b"x" * (LIMIT + 1), stage=stage)
        streamed = _post(client, ids[HELP], chunks(LIMIT + 1), stage=stage)
        for response in (told, streamed):
            assert (response.status_code, response.json()) == (
                413, {"detail": work_item_images.TOO_LARGE})
    assert attachments.uploads == [] and work_item_images._STAGED == {}

    exactly = _post(client, ids[HELP], chunks(LIMIT), stage="true")
    assert exactly.status_code == 201
    [item] = work_item_images._STAGED.values()
    assert len(item.content) == LIMIT


@pytest.mark.postgres
def test_anything_but_an_image_is_415(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    for body, headers, params in (
            (b"<html>", {"Content-Type": "text/html"}, {}),
            (b"<svg/>", {"Content-Type": "image/svg+xml"}, {"name": "a.png"}),
            (PNG, {"Content-Type": "application/octet-stream"}, {"name": "a.png"}),
            (PNG, {}, {}),  # no type and no name
            (PNG, {}, {"name": "page.html"})):
        for stage in ("true", "false"):
            response = _post(client, ids[SHOP], body, headers, stage=stage, **params)
            assert (response.status_code, response.json()) == (
                415, {"detail": work_item_images.NOT_AN_IMAGE}), (headers, params)
    empty = _post(client, ids[SHOP], b"")
    assert (empty.status_code, empty.json()) == (415, {"detail": work_item_images.EMPTY})
    assert attachments.uploads == [] and work_item_images._STAGED == {}

    by_name = _post(client, ids[SHOP], PNG, {}, name="shot.png")  # no type: its name
    assert by_name.status_code == 201


@pytest.mark.postgres
def test_an_unknown_customer_or_item_is_404(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    for customer_id, params, detail in (
            (max(ids.values()) + 100, {}, routes_work_item_images.NO_SUCH_CUSTOMER),
            (max(ids.values()) + 100, {"stage": "true"},
             routes_work_item_images.NO_SUCH_CUSTOMER),
            (ids[SHOP], {"item_id": 999}, routes_work_item_images.NO_SUCH_ITEM),
            (ids[HELP], {"item_id": 113}, routes_work_item_images.NO_SUCH_ITEM)):  # the Webshop's
        response = _post(client, customer_id, **params)
        assert (response.status_code, response.json()) == (404, {"detail": detail}), params
    db.disable_customer(HELP)
    assert _post(client, ids[HELP], stage="true").status_code == 404
    assert attachments.uploads == [] and work_item_images._STAGED == {}
    assert _post(client, 0).status_code == 422


@pytest.mark.postgres
def test_a_customer_without_a_tracker_or_images_and_a_tracker_refusal_are_409(
        client, db, attachments, monkeypatch):
    _ready(client)
    ids = _ids(db)

    def answer(response):
        return response.status_code, response.json()["detail"]

    assert answer(_post(client, ids["Acme"])) == (409, "Acme has no tracker")
    # Jira takes an image only on an issue: without one (and not staged) it refuses.
    assert answer(_post(client, ids[HELP])) == (409, f"Could not upload the image to {TRACKER}")
    attachments.refuse = True
    assert answer(_post(client, ids[SHOP], item_id=103)) == (
        409, f"Could not upload the image to {TRACKER}")
    monkeypatch.setattr(DemoProvider, "capabilities", classmethod(
        lambda cls: TrackerCapabilities(attachments=False)))
    assert answer(_post(client, ids[SHOP], item_id=103)) == (
        409, f"{TRACKER} doesn't support image attachments")
    assert len(attachments.uploads) == 2  # the two refused, nothing since


@pytest.mark.postgres
def test_while_the_trackers_connect_an_upload_is_409(client, db, attachments, slow_connect):
    ids = _ids(db)

    for params in ({}, {"item_id": 103}):
        response = _post(client, ids[SHOP], **params)
        assert (response.status_code, response.json()) == (
            409, {"detail": f"Connecting to {TRACKER}…"})
    assert 1 in core_app._tracker_background_starts  # started, never waited for
    assert attachments.uploads == []

    slow_connect.set()
    _ready(client)
    assert _post(client, ids[SHOP], item_id=103).status_code == 201


@pytest.mark.postgres
def test_when_the_trackers_could_not_connect_an_upload_is_409_not_connected(
        client, db, attachments, rejected_token):
    ids = _ids(db)
    assert client.get("/api/tracker/sync").json()["state"] == "connecting"
    _until(core_app._tracker_background_starts[1].done)
    assert client.get("/api/tracker/sync").json()["state"] == "not_connected"

    response = _post(client, ids[SHOP], item_id=103)
    assert (response.status_code, response.json()) == (
        409, {"detail": f"Not connected to {TRACKER}"})
    assert attachments.uploads == []


# ── GET …/staged/{token} ────────────────────────────────────────────────────


@pytest.mark.postgres
def test_a_staged_image_is_the_users_own(client, db, app_db, monkeypatch):
    mine = work_item_images.stage_image("a.png", PNG, 1, prefix=work_item_images.API_STAGED)
    niceguis = work_item_images.stage_image("b.webp", b"webp", 1)

    assert client.get(mine).content == PNG
    # NiceGUI's staged images are the same store's.
    webp = client.get(f"{work_item_images.API_STAGED}{niceguis.rsplit('/', 1)[1]}")
    assert (webp.status_code, webp.headers["content-type"]) == (200, "image/webp")
    for unknown in ("0" * 32, "nothing", "x" * 64):
        response = client.get(f"{work_item_images.API_STAGED}{unknown}")
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_item_images.NO_SUCH_IMAGE})

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    assert client.get(mine, headers=ada).status_code == 404  # user 1's, not hers
    assert _user_key(app_db, ADA) != 1


# ── GET …/attachment?url= ───────────────────────────────────────────────────


def _attachment(client, url, headers=None):
    return client.get(f"{URL}/attachment", params={"url": url}, headers=headers)


@pytest.mark.postgres
def test_an_attachment_comes_through_the_connection_that_owns_it(client, db, attachments):
    _ready(client)
    shop = f"{WEBSHOP_FILES}7"
    attachments.files[shop] = (PNG, "image/png")
    attachments.files[f"{HELPDESK_FILES}8"] = (b"GIF89a", "image/gif")
    attachments.files[f"{WEBSHOP_FILES}9"] = (b"<svg onload=x/>", "image/svg+xml")

    image = _attachment(client, shop)
    assert (image.status_code, image.content, image.headers["content-type"]) == (
        200, PNG, "image/png")
    assert _file_headers(image) and "content-disposition" not in image.headers
    gif = _attachment(client, f"{HELPDESK_FILES}8")
    assert (gif.status_code, gif.content) == (200, b"GIF89a")
    svg = _attachment(client, f"{WEBSHOP_FILES}9")  # never rendered on WorkTimer's origin
    assert (svg.headers["content-type"], svg.headers["content-disposition"]) == (
        "application/octet-stream", "attachment")
    assert _file_headers(svg)


@pytest.mark.postgres
def test_a_url_none_of_the_users_trackers_owns_is_404_and_never_fetched(
        client, db, attachments):
    _ready(client)

    for url in ("https://evil.example/_apis/wit/attachments/1", "http://127.0.0.1:8080/",
                "file:///etc/passwd", f"{DEMO_ORG}/elsewhere/1"):
        response = _attachment(client, url)
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_item_images.NO_SUCH_ATTACHMENT}), url
    assert attachments.fetched == []

    gone = _attachment(client, f"{WEBSHOP_FILES}404")  # owned, but the tracker gives nothing
    assert (gone.status_code, gone.json()) == (
        409, {"detail": f"Could not fetch the attachment from {TRACKER}"})
    assert attachments.fetched == [f"{WEBSHOP_FILES}404"]


@pytest.mark.postgres
def test_the_proxy_never_waits_for_the_trackers(client, db, attachments, slow_connect):
    response = _attachment(client, f"{WEBSHOP_FILES}1")
    assert (response.status_code, response.json()) == (
        409, {"detail": routes_tracker.STILL_CONNECTING})
    assert attachments.fetched == []


@pytest.mark.postgres
def test_when_the_trackers_could_not_connect_the_proxy_is_409(client, db, attachments,
                                                              rejected_token):
    assert client.get("/api/tracker/sync").json()["state"] == "connecting"
    _until(core_app._tracker_background_starts[1].done)

    response = _attachment(client, f"{WEBSHOP_FILES}1")
    assert (response.status_code, response.json()) == (
        409, {"detail": routes_tracker.COULD_NOT_CONNECT})
    assert attachments.fetched == []


# ── Every route: each user's own, sign-in, cross-site and the switch ────────


@pytest.mark.postgres
def test_another_users_customer_and_attachments_are_out_of_reach(client, db, app_db,
                                                                 attachments, monkeypatch):
    _ready(client)
    ids = _ids(db)
    attachments.files[f"{WEBSHOP_FILES}7"] = (PNG, "image/png")

    monkeypatch.setattr(auth, "_config", CONFIG)
    monkeypatch.setattr(auth, "_verifier", verifier())
    ada = {ACCESS_HEADER: token(sub=ADA)}
    for params in ({}, {"item_id": 103}, {"stage": "true"}):
        response = client.post(URL, params={"customer_id": ids[SHOP], **params}, content=PNG,
                               headers={**AS_PNG, **ada})
        assert (response.status_code, response.json()) == (
            404, {"detail": routes_work_item_images.NO_SUCH_CUSTOMER}), params
    # She has no tracker: user 1's connection never fetches for her.
    response = _attachment(client, f"{WEBSHOP_FILES}7", ada)
    assert (response.status_code, response.json()) == (
        404, {"detail": routes_work_item_images.NO_SUCH_ATTACHMENT})
    assert attachments.uploads == [] and attachments.fetched == []
    assert work_item_images._STAGED == {}
    assert _user_key(app_db, ADA) != 1


@pytest.mark.postgres
def test_a_cross_site_upload_is_refused(client, db, attachments):
    _ready(client)
    ids = _ids(db)

    for site in ({"Sec-Fetch-Site": "cross-site"}, {"Origin": "https://evil.example"}):
        for params in ({"item_id": 103}, {"stage": "true"}):
            response = _post(client, ids[SHOP], headers={**AS_PNG, **site}, **params)
            assert (response.status_code, response.json()) == (
                403, {"error": "cross-site request refused"})
    assert attachments.uploads == [] and work_item_images._STAGED == {}


def _every_route(client, headers=None) -> list:
    return [
        client.post(URL, params={"customer_id": 1, "stage": "true"}, content=PNG,
                    headers={**AS_PNG, **(headers or {})}),
        client.get(f"{work_item_images.API_STAGED}{'0' * 32}", headers=headers),
        _attachment(client, f"{WEBSHOP_FILES}1", headers),
    ]


def test_the_image_routes_need_a_sign_in(client, hosted):
    for response in _every_route(client):
        assert (response.status_code, response.json()) == (401, {"detail": "Not signed in"})
    assert core_app._tracker_background_starts == {}
    assert work_item_images._STAGED == {}


def test_with_the_switch_off_there_are_no_image_routes(monkeypatch):
    monkeypatch.delenv(api.SWITCH, raising=False)
    app = _App()
    main.install_routes(app)
    off = TestClient(app)

    for response in _every_route(off):
        assert response.status_code == 404
