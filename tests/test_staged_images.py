"""The image module both apps use (src/work_item_images.py; spec
next-ui-build-8 D5): the staged-image store, the add form's bridge for
item-scoped attachment stores (Jira), whose bytes are held until the item
exists, then uploaded; each entry belongs to the user who staged it (v6
Phase 6). Then the image check every upload passes, the upload itself and
the attachment proxy's fetch, on fake engines."""

import asyncio

import pytest

from src import work_item_images as images
from src.work_item_images import (
    API_STAGED,
    NICEGUI_STAGED,
    stage_image,
    strip_staged_image_lines,
    take_staged_images,
)

AZURE_URL = "https://dev.azure.com/acme/_apis/wit/attachments/1"


@pytest.fixture(autouse=True)
def store(monkeypatch):
    """An empty store of the module's own for each test."""
    staged = {}
    monkeypatch.setattr(images, "_STAGED", staged)
    return staged


def _token(url: str) -> str:
    return url.rsplit("/", 1)[1]


# ── the store ───────────────────────────────────────────────────────────────


def test_stage_take_roundtrip_consumes_entries():
    url = stage_image("shot.png", b"png-bytes", 1)
    assert url.startswith("/staged_image/")

    md = f"Before\n\n![shot.png]({url})\n\nAfter"
    assert take_staged_images(md, 2) == []  # another user's text can't take them
    staged = take_staged_images(md, 1)
    assert staged == [(url, "shot.png", b"png-bytes")]
    # Consumed — a second take finds nothing.
    assert take_staged_images(md, 1) == []


def test_the_api_stages_under_its_own_url_and_a_take_finds_both_forms(store):
    nicegui = stage_image("a.png", b"a", 1)
    api = stage_image("b.png", b"b", 1, prefix=API_STAGED)
    assert api == f"/api/work-item-images/staged/{_token(api)}"
    other = stage_image("c.png", b"c", 2, prefix=API_STAGED)

    md = f"![a]({nicegui})\ntext\n![b]({api})\n![c]({other})\n![a again]({nicegui})"
    assert take_staged_images(md, 1) == [(nicegui, "a.png", b"a"), (api, "b.png", b"b")]
    assert list(store) == [_token(other)]  # another user's stays


def test_one_token_in_both_forms_is_taken_once_for_each():
    url = stage_image("a.png", b"a", 1)
    token = _token(url)
    md = f"![a]({NICEGUI_STAGED}{token})\n![a]({API_STAGED}{token})"

    assert take_staged_images(md, 1) == [(f"{NICEGUI_STAGED}{token}", "a.png", b"a"),
                                         (f"{API_STAGED}{token}", "a.png", b"a")]


def test_strip_staged_image_lines_removes_only_staged_refs():
    url = stage_image("a.png", b"x", 1)
    api = stage_image("b.png", b"y", 1, prefix=API_STAGED)
    md = (
        "Intro\n"
        f"![a.png]({url})\n"
        f"  ![b]({api})  \n"
        "![real](https://x.atlassian.net/rest/api/3/attachment/content/1)\n"
        f"Inline ![a]({url}) stays\n"
        "Outro"
    )
    stripped = strip_staged_image_lines(md)
    assert f"![a.png]({url})\n" not in stripped
    assert api not in stripped
    assert "attachment/content/1" in stripped   # real refs untouched
    assert f"Inline ![a]({url}) stays" in stripped  # only whole lines go
    assert "Intro" in stripped and "Outro" in stripped
    assert strip_staged_image_lines(None) == ""


def test_stage_prune_drops_old_entries(store):
    url = stage_image("old.png", b"x", 1)
    token = _token(url)
    old = store[token]
    store[token] = images.Staged(old.name, old.content, old.content_type,
                                 old.at - images.KEEP_SECONDS - 1, old.user_key)  # over 1 h old
    stage_image("new.png", b"y", 1)  # staging prunes stale entries
    assert token not in store


@pytest.fixture
def clock(monkeypatch):
    """The store's clock (the server's, in seconds), moved by the test."""
    now = [1000.0]
    monkeypatch.setattr(images, "_now", lambda: now[0])
    return now


def test_an_image_staged_over_an_hour_ago_is_gone_when_read(store, clock):
    """D5's hour holds when an image is read, not only when another one is
    staged: the preview no longer finds it."""
    url = stage_image("old.png", b"x", 1)
    clock[0] += images.KEEP_SECONDS
    assert images.staged(_token(url), 1) is not None  # an hour exactly: still waiting

    clock[0] += 1
    assert images.staged(_token(url), 1) is None
    assert store == {}


def test_an_image_staged_over_an_hour_ago_is_not_taken(store, clock):
    old = stage_image("old.png", b"old", 1)
    clock[0] += images.KEEP_SECONDS / 2
    fresh = stage_image("new.png", b"new", 1, prefix=API_STAGED)
    clock[0] += images.KEEP_SECONDS / 2 + 1  # old: over an hour; fresh: half of one

    md = f"![a]({old})\n![b]({fresh})"
    assert take_staged_images(md, 1) == [(fresh, "new.png", b"new")]
    assert store == {}


def test_the_staged_lines_are_named_held_or_not():
    url = stage_image("a.png", b"x", 1)
    gone = f"{API_STAGED}{'0' * 32}"
    md = (
        "Intro\n"
        f"![a]({url})\n"
        f"  ![b]({gone})  \n"
        f"Inline ![a]({url}) is no line of its own\n"
        f"![a again]({url})\n"
        "![real](https://x.atlassian.net/rest/api/3/attachment/content/1)"
    )

    assert images.staged_line_urls(md) == [url, gone]  # each once, in their order
    assert images.staged_line_urls(strip_staged_image_lines(md)) == []
    assert images.staged_line_urls(None) == []


def test_a_staged_image_is_served_to_its_own_user_only():
    url = stage_image("shot.jpg", b"jpeg", 1)

    assert images.staged(_token(url), 2) is None
    assert images.staged("0" * 32, 1) is None
    item = images.staged(_token(url), 1)
    assert (item.name, item.content, item.content_type) == ("shot.jpg", b"jpeg", "image/jpeg")
    assert images.staged(_token(url), 1) is not None  # left waiting


def test_a_staged_image_keeps_its_reported_type_and_gets_a_name_without_one():
    url = stage_image("", b"gif", 1, content_type="image/gif")

    item = images.staged(_token(url), 1)
    assert (item.name, item.content_type) == ("image.gif", "image/gif")


def test_staged_images_are_images_capped_per_user():
    with pytest.raises(images.NotAnImage, match="Only images"):
        stage_image("page.html", b"<html>", 1)
    with pytest.raises(images.TooLarge, match="too large"):
        stage_image("big.png", b"x" * (images.MAX_BYTES + 1), 1)
    for _ in range(images.MAX_PER_USER):
        stage_image("a.png", b"png", 1)
    with pytest.raises(images.TooMany, match="Too many"):
        stage_image("a.png", b"png", 1)
    stage_image("a.png", b"png", 2)  # another user's own allowance


# ── the image check ─────────────────────────────────────────────────────────


@pytest.mark.parametrize("name, ctype, kind", [
    ("shot.png", None, "image/png"),
    (None, "image/webp", "image/webp"),
    ("paste.png", "image/jpeg", "image/jpeg"),  # the reported type wins
    ("photo.BMP", None, "image/bmp"),
])
def test_raster_images_pass_the_check(name, ctype, kind):
    assert images.check_image(name, b"bytes", ctype) == kind


@pytest.mark.parametrize("name, ctype", [
    ("evil.svg", None), (None, "image/svg+xml"), ("page.html", None),
    ("looks.png", "text/html"), (None, None), ("shot.png", "application/octet-stream"),
])
def test_anything_else_is_not_an_image(name, ctype):
    with pytest.raises(images.NotAnImage, match="Only images"):
        images.check_image(name, b"bytes", ctype)


def test_an_empty_image_and_one_over_10_mb_are_refused():
    with pytest.raises(images.NotAnImage, match="empty"):
        images.check_image("a.png", b"")
    assert images.check_image("a.png", b"x" * images.MAX_BYTES) == "image/png"
    with pytest.raises(images.TooLarge):
        images.check_image("a.png", b"x" * (images.MAX_BYTES + 1))


# ── the upload ──────────────────────────────────────────────────────────────


class _Engine:
    """A user's tracker engine, as far as the upload and the proxy use it."""

    def __init__(self, url=AZURE_URL, clients=None):
        self.url, self.uploads = url, []
        self.manager = _Manager(clients or {})

    def upload_attachment(self, customer, file_name, content, work_item_id=None,
                          project=None):
        self.uploads.append((customer, file_name, content, work_item_id, project))
        return self.url


class _Client:
    def __init__(self, prefix, answer=(b"png", "image/png")):
        self.prefix, self.answer, self.fetched = prefix, answer, []

    def owns_attachment_url(self, url):
        return url.startswith(self.prefix)

    def fetch_attachment(self, url):
        self.fetched.append(url)
        return self.answer


class _Manager:
    """TrackerManager's fetch_attachment over the clients, as it is."""

    def __init__(self, clients):
        self.clients = clients

    def fetch_attachment(self, url):
        for client in self.clients.values():
            if client.owns_attachment_url(url):
                return client.fetch_attachment(url)
        return None


def _upload(engine, name="shot.png", content=b"png", **kwargs):
    return asyncio.run(images.upload(engine, 1, "Acme", name, content, **kwargs))


def test_an_upload_goes_to_the_customers_tracker():
    engine = _Engine()

    assert _upload(engine, work_item_id=42) == AZURE_URL
    assert _upload(engine, None, b"jpeg", content_type="image/jpeg", project="Web") == AZURE_URL
    assert engine.uploads == [("Acme", "shot.png", b"png", 42, None),
                              ("Acme", "image.jpg", b"jpeg", None, "Web")]


def test_a_staged_upload_is_held_and_one_on_an_item_is_not(store):
    engine = _Engine()

    url = _upload(engine, stage=True)
    assert url.startswith(NICEGUI_STAGED) and engine.uploads == []
    assert _upload(engine, stage=True, prefix=API_STAGED).startswith(API_STAGED)
    assert _upload(None, stage=True).startswith(NICEGUI_STAGED)  # no connection needed
    assert len(store) == 3
    assert _upload(engine, stage=True, work_item_id=7) == AZURE_URL  # the item exists
    assert len(store) == 3


@pytest.mark.parametrize("stage", [True, False], ids=["staged", "direct"])
def test_staged_and_direct_uploads_are_checked_alike(store, stage):
    engine = _Engine()

    for name, content, ctype, refusal in (
            ("page.html", b"<html>", None, images.NotAnImage),
            ("evil.svg", b"<svg/>", "image/svg+xml", images.NotAnImage),
            ("shot.png", b"", None, images.NotAnImage),
            ("big.png", b"x" * (images.MAX_BYTES + 1), None, images.TooLarge)):
        with pytest.raises(refusal):
            _upload(engine, name, content, content_type=ctype, stage=stage)
    assert engine.uploads == [] and store == {}


def test_without_a_connection_or_a_url_nothing_is_uploaded():
    with pytest.raises(images.NotUploaded, match=images.NO_CONNECTION):
        _upload(None)
    with pytest.raises(images.NotUploaded, match=images.UPLOAD_FAILED):
        _upload(_Engine(url=None))


# ── the attachment proxy ────────────────────────────────────────────────────


def test_an_attachment_comes_through_the_connection_that_owns_it():
    azure = _Client("https://dev.azure.com/acme/")
    jira = _Client("https://acme.atlassian.net/", answer=(b"gif", "image/gif"))
    engine = _Engine(clients={"Acme": azure, "Beta": jira})
    url = "https://acme.atlassian.net/rest/api/3/attachment/content/5"

    assert images.attachment_owner(engine, url) == "Beta"
    assert asyncio.run(images.fetch_attachment(engine, url)) == (b"gif", "image/gif")
    assert (azure.fetched, jira.fetched) == ([], [url])


def test_an_attachment_no_connection_owns_is_never_fetched():
    azure = _Client("https://dev.azure.com/acme/")
    engine = _Engine(clients={"Acme": azure})

    for url in ("https://evil.example/_apis/wit/attachments/1", "http://169.254.169.254/"):
        assert images.attachment_owner(engine, url) is None
        assert asyncio.run(images.fetch_attachment(engine, url)) is None
    assert azure.fetched == []
    assert images.attachment_owner(None, AZURE_URL) is None
    assert asyncio.run(images.fetch_attachment(None, AZURE_URL)) is None
