"""Images in work-item descriptions, for both apps (spec next-ui-build-8 D5,
D9): the staged-image store, the image check every upload passes, the upload
itself and the attachment proxy's fetch.

A plain module with no UI and no FastAPI routes: NiceGUI's endpoints
(/upload_devops_image, /staged_image/{token} and /devops_attachment in
src/ui/work_item_forms.py) and its Insert-image buttons call it, and so do
the API's /api/work-item-images routes (src/api/routes_work_item_images.py).

- **The check** (`check_image`), for every upload, staged or sent to the
  tracker: at most MAX_BYTES (10 MB), not empty, and a raster image by
  http_safety.image_type (its reported type, else its name): PNG, JPEG, GIF,
  WebP or BMP. Anything else (an SVG, a page) is refused, so nothing a user
  uploads can come back as a page on WorkTimer's origin.
- **Staged images.** An item-scoped attachment store (Jira:
  `attachments_require_item`) takes an image only on an item that exists, so
  an add form's image is held here until the create: `stage_image` keeps its
  bytes for the user who staged it, at most MAX_PER_USER (30) per user, and
  answers the URL its preview loads, NiceGUI's `/staged_image/<token>` or the
  API's `/api/work-item-images/staged/<token>`. An entry older than
  KEEP_SECONDS (1 hour) is gone: it is dropped when an image is staged,
  read (`staged`) or taken, so neither a preview nor an add finds it. Right
  after the create, `take_staged_images` hands the user's staged images in
  the description over for upload (both URL forms; consumed then),
  `strip_staged_image_lines` keeps their lines out of the create itself,
  and `staged_line_urls` names those lines, so an add can tell the ones no
  longer held (work_item_add warns of them).
- **The upload** (`upload`): checked, then staged (`stage` and no work item)
  or sent to the customer's own tracker (TrackerEngine.upload_attachment),
  answering the URL to put in the description. A refusal raises one of
  ImageRefused's kinds with the words to show.
- **The attachment proxy** (`attachment_owner`, `fetch_attachment`): a
  tracker's image, fetched through the user's own connection whose provider
  owns the URL (owns_attachment_url, the SSRF guard); a URL none of them
  owns is never fetched.
"""

import asyncio
import re
import threading
import time
import uuid
from dataclasses import dataclass

from .http_safety import IMAGE_TYPES, image_type

MAX_BYTES = 10 * 1024 * 1024
"""The largest image an upload takes, staged or sent to the tracker."""
MAX_PER_USER = 30
"""The most staged images one user may have waiting."""
KEEP_SECONDS = 3600.0
"""How long a staged image waits (server's clock: technical timing)."""

NICEGUI_STAGED = "/staged_image/"
"""NiceGUI's staged-image URLs: /staged_image/<token>."""
API_STAGED = "/api/work-item-images/staged/"
"""The API's staged-image URLs: /api/work-item-images/staged/<token>."""

TOO_LARGE = "Image too large (10 MB at most)"
NOT_AN_IMAGE = "Only images (PNG, JPEG, GIF, WebP, BMP) can be attached here"
EMPTY = "The image is empty"
TOO_MANY = "Too many images waiting — save the work item first"
# NiceGUI's words, which /upload_devops_image answers; the API checks the
# connection itself first and names the tracker in its refusals.
NO_CONNECTION = "No DevOps connection"
UPLOAD_FAILED = "Upload failed"

_TOKEN = r"[0-9a-f]{32}"
_STAGED_URL_RE = re.compile(
    rf"(?:{re.escape(NICEGUI_STAGED)}|{re.escape(API_STAGED)})({_TOKEN})")
_STAGED_LINE_RE = re.compile(
    rf"^\s*!\[[^\]]*\]\(((?:{re.escape(NICEGUI_STAGED)}|{re.escape(API_STAGED)}){_TOKEN})\)\s*$",
    flags=re.M)


class ImageRefused(ValueError):
    """An image the upload did not take, with the words to show."""


class TooLarge(ImageRefused):
    """Over MAX_BYTES."""


class NotAnImage(ImageRefused):
    """Not a raster image by its type or name, or empty."""


class TooMany(ImageRefused):
    """The user has MAX_PER_USER staged images waiting."""


class NotUploaded(ImageRefused):
    """No connection, or the tracker did not take it."""


@dataclass(frozen=True)
class Staged:
    """A staged image: its name, bytes and type, when it was staged and by
    whom."""

    name: str
    content: bytes
    content_type: str
    at: float
    user_key: int


_STAGED: dict[str, Staged] = {}
"""The staged images by token, every user's: each entry is its user's alone."""
_LOCK = threading.Lock()


def _now() -> float:
    """The server's clock, for a staged image's age: technical timing."""
    return time.monotonic()


def check_image(file_name: str | None, content: bytes, content_type: str | None = None) -> str:
    """The image's type (image/png …) when an upload may take it; else
    TooLarge (over MAX_BYTES) or NotAnImage (empty, or not a raster image by
    its reported type, else its name: http_safety.image_type)."""
    if len(content) > MAX_BYTES:
        raise TooLarge(TOO_LARGE)
    kind = image_type(file_name, content_type)
    if kind is None:
        raise NotAnImage(NOT_AN_IMAGE)
    if not content:
        raise NotAnImage(EMPTY)
    return kind


def default_name(content_type: str) -> str:
    """A name for an image that came without one: image.png, image.jpg …"""
    suffix = next((s for s, t in IMAGE_TYPES.items() if t == content_type), ".png")
    return f"image{suffix}"


def _prune() -> None:
    """Drop the staged images older than KEEP_SECONDS (under _LOCK)."""
    now = _now()
    for token in [t for t, s in _STAGED.items() if now - s.at > KEEP_SECONDS]:
        _STAGED.pop(token, None)


def stage_image(file_name: str, content: bytes, user_key: int,
                content_type: str | None = None, prefix: str = NICEGUI_STAGED) -> str:
    """Hold the user's image until the work item exists, and answer the URL
    its preview loads: `prefix` + its token (NiceGUI's /staged_image/ by
    default, or API_STAGED). The image is checked (check_image), and a user
    with MAX_PER_USER waiting gets TooMany; all are ValueErrors."""
    kind = check_image(file_name, content, content_type)
    token = uuid.uuid4().hex
    with _LOCK:
        _prune()
        if sum(1 for s in _STAGED.values() if s.user_key == user_key) >= MAX_PER_USER:
            raise TooMany(TOO_MANY)
        _STAGED[token] = Staged(file_name or default_name(kind), content, kind, _now(),
                                user_key)
    return f"{prefix}{token}"


def staged(token: str, user_key: int) -> Staged | None:
    """The user's staged image of that token, left waiting; None for any
    other token, another user's and one older than KEEP_SECONDS included."""
    with _LOCK:
        _prune()
        item = _STAGED.get(token)
    return item if item is not None and item.user_key == user_key else None


def take_staged_images(markdown_text: str, user_key: int) -> list[tuple[str, str, bytes]]:
    """[(URL as the text has it, name, bytes)] for the user's staged images
    the text shows, in either URL form (NiceGUI's /staged_image/<token>, the
    API's /api/work-item-images/staged/<token>). They are consumed, so call
    it only when the upload is about to happen. Another user's tokens,
    unknown ones and ones older than KEEP_SECONDS are left out."""
    out, taken = [], {}
    with _LOCK:
        _prune()
        for match in _STAGED_URL_RE.finditer(markdown_text or ""):
            url, token = match.group(0), match.group(1)
            item = taken.get(token) or _STAGED.get(token)
            if item is None or item.user_key != user_key:
                continue
            _STAGED.pop(token, None)
            taken[token] = item
            entry = (url, item.name, item.content)
            if entry not in out:
                out.append(entry)
    return out


def strip_staged_image_lines(markdown_text: str) -> str:
    """The text without its staged-image lines, in either URL form: the
    create must not send the temporary relative URLs to the tracker."""
    return _STAGED_LINE_RE.sub("", markdown_text or "")


def staged_line_urls(markdown_text: str) -> list[str]:
    """The staged URLs of the text's staged-image lines (the lines
    strip_staged_image_lines takes out), as the text has them, each once, in
    their order; held or not."""
    return list(dict.fromkeys(m.group(1) for m in _STAGED_LINE_RE.finditer(markdown_text or "")))


async def upload(engine, user_key: int, customer: str, file_name: str | None, content: bytes,
                 *, content_type: str | None = None, work_item_id: int | None = None,
                 project: str | None = None, stage: bool = False,
                 prefix: str = NICEGUI_STAGED) -> str:
    """Take an image for a description and answer the URL to put there.

    Checked first (check_image: TooLarge, NotAnImage), staged or not. With
    `stage` and no `work_item_id` (an add on an item-scoped store, Jira) it
    is staged (stage_image, its URL under `prefix`; TooMany); else it goes
    to the customer's own tracker through `engine`
    (TrackerEngine.upload_attachment, off the event loop; the work item's,
    or `project`, a new item's), and the tracker's URL is answered.
    NotUploaded without an engine (NO_CONNECTION) or when the tracker did
    not take it (UPLOAD_FAILED)."""
    kind = check_image(file_name, content, content_type)
    name = file_name or default_name(kind)
    if stage and not work_item_id:
        return stage_image(name, content, user_key, content_type=kind, prefix=prefix)
    if engine is None:
        raise NotUploaded(NO_CONNECTION)
    url = await asyncio.to_thread(engine.upload_attachment, customer, name, content,
                                  work_item_id, project=project)
    if not url:
        raise NotUploaded(UPLOAD_FAILED)
    return url


def attachment_owner(engine, url: str) -> str | None:
    """The customer whose connection, one of the user's own on `engine`,
    owns the attachment URL (its provider's owns_attachment_url, the SSRF
    guard); None when none does. Nothing is fetched."""
    manager = getattr(engine, "manager", None) if engine is not None else None
    clients = (getattr(manager, "clients", None) or {}) if manager is not None else {}
    return next((customer for customer, client in clients.items()
                 if client.owns_attachment_url(url)), None)


async def fetch_attachment(engine, url: str) -> tuple[bytes, str | None] | None:
    """The attachment's (bytes, type), fetched off the event loop through
    the user's own connection that owns the URL (TrackerManager.
    fetch_attachment); None when none owns it, which is never fetched, or
    when the fetch failed."""
    if attachment_owner(engine, url) is None:
        return None
    return await asyncio.to_thread(engine.manager.fetch_attachment, url)
