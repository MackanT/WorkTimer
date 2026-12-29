"""NiceGUI's image endpoints call src/work_item_images.py and keep their
paths and answers (spec next-ui-build-8 D5): /upload_devops_image refuses
images over 10 MB (spec release-6-4-0 D18), like the other image uploads, and
anything that is not an image, on both of its paths: staged (the add form of
an item-scoped store, Jira) and sent straight to the tracker, each refusal a
200 {error}. It reads at most one byte past the cap, so a huge upload is
never held in memory whole. /staged_image/{token} and /devops_attachment
serve the module's store and its proxy."""

import io

import pytest
from starlette.datastructures import Headers, UploadFile

from src import work_item_images
from src.core import app as core_app
from src.http_safety import FILE_HEADERS
from src.ui import work_item_forms

USER = 7
LIMIT = work_item_images.MAX_BYTES
TOO_LARGE = {"error": "Image too large (10 MB at most)"}
NOT_AN_IMAGE = {"error": "Only images (PNG, JPEG, GIF, WebP, BMP) can be attached here"}
AZURE_URL = "https://dev.azure.com/acme/_apis/wit/attachments/1"


class _Request:
    def __init__(self, **form):
        self._form = form

    async def form(self):
        return self._form


class _Client:
    def owns_attachment_url(self, url):
        return url.startswith("https://dev.azure.com/acme/")

    def fetch_attachment(self, url):
        return (b"<svg/>", "image/svg+xml") if url.endswith("svg") else (b"png", "image/png")


class _Manager:
    def __init__(self):
        self.clients = {"Acme": _Client()}

    def fetch_attachment(self, url):
        client = self.clients["Acme"]
        return client.fetch_attachment(url) if client.owns_attachment_url(url) else None


class _Engine:
    def __init__(self, url=AZURE_URL):
        self.uploads, self.url = [], url
        self.manager = _Manager()

    def upload_attachment(self, customer, filename, content, work_item_id, project=None):
        self.uploads.append((customer, filename, len(content), work_item_id))
        return self.url


@pytest.fixture
def store(monkeypatch):
    staged = {}
    monkeypatch.setattr(work_item_images, "_STAGED", staged)
    return staged


@pytest.fixture
def engine(monkeypatch, store):
    async def signed_in(request):
        return USER

    engine = _Engine()
    monkeypatch.setattr(work_item_forms, "_request_user", signed_in)
    monkeypatch.setattr(core_app, "_tracker_engines", {USER: engine})
    return engine


def _upload(size: int, filename="shot.png", content_type=None) -> UploadFile:
    headers = Headers({"content-type": content_type}) if content_type else None
    return UploadFile(io.BytesIO(b"x" * size), filename=filename, headers=headers)


STAGED = {"customer": "Acme", "stage": "1"}
DIRECT = {"customer": "Acme", "work_item_id": "42"}


@pytest.mark.parametrize("form", [STAGED, DIRECT], ids=["staged", "direct"])
async def test_an_image_over_10_mb_is_refused_after_reading_one_byte_past_it(
        engine, store, form):
    upload = _upload(LIMIT + 4096)

    assert await work_item_forms.upload_devops_image(_Request(**form), upload) == TOO_LARGE
    assert upload.file.tell() == LIMIT + 1  # the rest was never read
    assert engine.uploads == [] and store == {}


async def test_an_image_of_exactly_10_mb_is_staged(engine, store):
    answer = await work_item_forms.upload_devops_image(_Request(**STAGED), _upload(LIMIT))

    assert answer["path"].startswith("/staged_image/")
    [item] = store.values()
    assert (item.name, len(item.content), item.user_key) == ("shot.png", LIMIT, USER)


async def test_an_image_of_exactly_10_mb_goes_to_the_tracker(engine):
    answer = await work_item_forms.upload_devops_image(_Request(**DIRECT), _upload(LIMIT))

    assert answer == {"path": AZURE_URL}
    assert engine.uploads == [("Acme", "shot.png", LIMIT, 42)]


@pytest.mark.parametrize("form", [STAGED, DIRECT], ids=["staged", "direct"])
@pytest.mark.parametrize("filename, content_type", [
    ("page.html", None), ("evil.svg", "image/svg+xml"), ("looks.png", "text/html")])
async def test_anything_but_an_image_is_refused_staged_or_not(engine, store, form, filename,
                                                              content_type):
    upload = _upload(100, filename, content_type)

    assert await work_item_forms.upload_devops_image(_Request(**form), upload) == NOT_AN_IMAGE
    assert engine.uploads == [] and store == {}


async def test_a_paste_keeps_its_reported_image_type(engine, store):
    upload = _upload(100, "paste.png", "image/jpeg")

    answer = await work_item_forms.upload_devops_image(_Request(**STAGED), upload)

    [item] = store.values()
    assert answer["path"].startswith("/staged_image/") and item.content_type == "image/jpeg"


async def test_the_other_refusals_keep_their_200_error(engine, monkeypatch):
    assert await work_item_forms.upload_devops_image(_Request(), _upload(10)) == {
        "error": "Missing customer"}
    engine.url = None
    assert await work_item_forms.upload_devops_image(_Request(**DIRECT), _upload(10)) == {
        "error": "Upload failed"}
    monkeypatch.setattr(core_app, "_tracker_engines", {})
    assert await work_item_forms.upload_devops_image(_Request(**DIRECT), _upload(10)) == {
        "error": "No DevOps connection"}
    staged = await work_item_forms.upload_devops_image(_Request(**STAGED), _upload(10))
    assert staged["path"].startswith("/staged_image/")  # staging needs no connection


async def test_the_staged_preview_serves_the_users_own_from_the_module(engine, store):
    url = work_item_images.stage_image("shot.png", b"png-bytes", USER)
    api_url = work_item_images.stage_image("b.gif", b"gif", USER,
                                           prefix=work_item_images.API_STAGED)
    other = work_item_images.stage_image("c.png", b"c", USER + 1)

    response = await work_item_forms.staged_image(url.rsplit("/", 1)[1], _Request())
    assert (response.status_code, response.body, response.media_type) == (
        200, b"png-bytes", "image/png")
    assert all(response.headers[name] == value for name, value in FILE_HEADERS.items())
    # The API's staged images are the same store's.
    response = await work_item_forms.staged_image(api_url.rsplit("/", 1)[1], _Request())
    assert (response.status_code, response.body) == (200, b"gif")
    for token in (other.rsplit("/", 1)[1], "0" * 32):
        assert (await work_item_forms.staged_image(token, _Request())).status_code == 404


async def test_the_attachment_proxy_serves_only_urls_the_users_connections_own(engine):
    response = await work_item_forms.devops_attachment(AZURE_URL, _Request())
    assert (response.status_code, response.body, response.media_type) == (
        200, b"png", "image/png")
    svg = await work_item_forms.devops_attachment(f"{AZURE_URL}.svg", _Request())
    assert svg.headers["content-disposition"] == "attachment"  # never rendered inline

    for url in ("https://evil.example/_apis/wit/attachments/1", "http://localhost/"):
        assert (await work_item_forms.devops_attachment(url, _Request())).status_code == 404


async def test_the_endpoints_answer_401_without_a_sign_in(monkeypatch, store):
    async def nobody(request):
        return None

    monkeypatch.setattr(work_item_forms, "_request_user", nobody)
    assert (await work_item_forms.upload_devops_image(
        _Request(**STAGED), _upload(10))).status_code == 401
    assert (await work_item_forms.staged_image("0" * 32, _Request())).status_code == 401
    assert (await work_item_forms.devops_attachment(AZURE_URL, _Request())).status_code == 401
    assert store == {}
