"""/upload_devops_image refuses images over 10 MB (spec release-6-4-0 D18),
like the other image uploads, on both of its paths: staged (the add form of an
item-scoped store, Jira) and sent straight to the tracker. It reads at most one
byte past the cap, so a huge upload is never held in memory whole."""

import io

import pytest
from starlette.datastructures import UploadFile

from src.core import app as core_app
from src.ui import work_item_forms

USER = 7
LIMIT = work_item_forms.STAGED_MAX_BYTES
TOO_LARGE = {"error": "Image too large (10 MB at most)"}


class _Request:
    def __init__(self, **form):
        self._form = form

    async def form(self):
        return self._form


class _Engine:
    def __init__(self):
        self.uploads = []

    def upload_attachment(self, customer, filename, content, work_item_id, project=None):
        self.uploads.append((customer, filename, len(content), work_item_id))
        return "https://dev.azure.com/acme/_apis/wit/attachments/1"


@pytest.fixture
def engine(monkeypatch):
    async def signed_in(request):
        return USER

    engine = _Engine()
    monkeypatch.setattr(work_item_forms, "_request_user", signed_in)
    monkeypatch.setattr(work_item_forms, "_STAGED_IMAGES", {})
    monkeypatch.setattr(core_app, "_tracker_engines", {USER: engine})
    return engine


def _upload(size: int) -> UploadFile:
    return UploadFile(io.BytesIO(b"x" * size), filename="shot.png")


STAGED = {"customer": "Acme", "stage": "1"}
DIRECT = {"customer": "Acme", "work_item_id": "42"}


@pytest.mark.parametrize("form", [STAGED, DIRECT], ids=["staged", "direct"])
async def test_an_image_over_10_mb_is_refused_after_reading_one_byte_past_it(engine, form):
    upload = _upload(LIMIT + 4096)

    assert await work_item_forms.upload_devops_image(_Request(**form), upload) == TOO_LARGE
    assert upload.file.tell() == LIMIT + 1  # the rest was never read
    assert engine.uploads == [] and work_item_forms._STAGED_IMAGES == {}


async def test_an_image_of_exactly_10_mb_is_staged(engine):
    answer = await work_item_forms.upload_devops_image(_Request(**STAGED), _upload(LIMIT))

    assert answer["path"].startswith("/staged_image/")
    [(name, content, _, user)] = work_item_forms._STAGED_IMAGES.values()
    assert (name, len(content), user) == ("shot.png", LIMIT, USER)


async def test_an_image_of_exactly_10_mb_goes_to_the_tracker(engine):
    answer = await work_item_forms.upload_devops_image(_Request(**DIRECT), _upload(LIMIT))

    assert answer == {"path": "https://dev.azure.com/acme/_apis/wit/attachments/1"}
    assert engine.uploads == [("Acme", "shot.png", LIMIT, 42)]
