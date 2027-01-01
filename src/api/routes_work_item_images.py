"""Images in work-item descriptions (spec next-ui-build-8 D9, ticket 05): the
routes behind the drawers' Insert image and paste, a staged image's preview,
and the proxy that shows the tracker's own images in the Preview and the
comments. Under /api/work-item-images, through src/work_item_images.py, the
plain module NiceGUI's /upload_devops_image, /staged_image/{token} and
/devops_attachment use too.

- POST /api/work-item-images?customer_id=&project=&item_id=&stage=&name=
  takes the image itself as the body (not multipart), its type in
  Content-Type, streamed as it arrives: 413 once it passes 10 MB
  (work_item_images.MAX_BYTES), or at once when its Content-Length says so,
  never holding more. Then 404 for a customer that is not one of the user's
  enabled ones, and 415 for a body that is not a raster image (PNG, JPEG,
  GIF, WebP or BMP by its Content-Type, else by `name`) or is empty. With
  `stage` and no `item_id` (an add on an item-scoped store, Jira) it is
  staged for the user (at most 30 waiting: else 409) and the answer is its
  /api/work-item-images/staged/<token>, which the create swaps for the
  tracker's URL once the item exists (work_item_images.take_staged_images).
  Otherwise it goes to the customer's own tracker, on the work item
  `item_id` (one its cache holds, else 404) or, for a new item, in
  `project`: 409 "Connecting to <tracker>…" while the user's trackers
  connect (started in the background, never waited for), "Not connected to
  <tracker>" without its connection, "<tracker> doesn't support image
  attachments" and "Could not upload the image to <tracker>" when the
  tracker did not take it. 201 {url}: what to put in the description.
  `name` is the file's name for the tracker (default image.<type>).
- GET /api/work-item-images/staged/{token} serves a staged image of the
  user's own, with http_safety's file headers; any other token, another
  user's included, is 404.
- GET /api/work-item-images/attachment?url= fetches a tracker's attachment
  through the user's own connection whose provider owns the URL
  (work_item_images.fetch_attachment, TrackerManager.fetch_attachment and
  its owns_attachment_url guard) and serves it with http_safety's file
  headers: an image inline, anything else as a download. A URL none of the
  user's connections owns is 404 and never fetched; an owned one the
  tracker did not give is 409; while the trackers connect, or within the
  pause after a start that did not connect, 409 as GET /api/tracker/sync
  says it.

Every route acts as the signed-in user (401 without one), on their own
tracker engine; a 404 is returned as a JSONResponse (NiceGUI turns a raised
one into its HTML page). The upload is a state-changing request, so the
cross-site guard (src/http_safety.py) refuses another site's.
"""

from typing import Annotated

from fastapi import APIRouter, Path, Query, Request, status
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse, Response
from starlette.requests import ClientDisconnect

from .. import board_data, work_item_images, work_items
from ..http_safety import IMAGE_TYPES, file_response
from .deps import ApiUser, CurrentUser
from .models import (
    MAX_ATTACHMENT_URL_CHARS,
    MAX_CUSTOMER_KEY,
    MAX_FIELD_CHARS,
    MAX_IMAGE_NAME_CHARS,
    MAX_WORK_ITEM_ID,
    ApiError,
    ImageUploaded,
)
from .routes_data import _drain
from .routes_tracker import COULD_NOT_CONNECT, STILL_CONNECTING, _sync_state

NO_SUCH_CUSTOMER = "No such customer"
NO_SUCH_ITEM = "No such work item"
NO_SUCH_IMAGE = "No such image"
NO_SUCH_ATTACHMENT = "No tracker of yours holds this attachment"
NO_TRACKER = "{customer} has no tracker"
UNSUPPORTED = "{tracker} doesn't support image attachments"
NOT_UPLOADED = "Could not upload the image to {tracker}"
NOT_FETCHED = "Could not fetch the attachment from {tracker}"
UNFINISHED = "The upload did not finish"

router = APIRouter(prefix="/work-item-images", tags=["work item images"])

_TYPES = sorted(set(IMAGE_TYPES.values()))
_BINARY = {"schema": {"type": "string", "format": "binary"}}

_IMAGE_BODY = {"requestBody": {
    "required": True,
    "description": "The image itself as the body, its type in Content-Type: PNG, JPEG, GIF, "
                   "WebP or BMP; at most 10 MB",
    "content": {kind: _BINARY for kind in _TYPES},
}}

_FILE = {200: {"content": {**{kind: _BINARY for kind in _TYPES},
                           "application/octet-stream": _BINARY},
               "description": "The file, with http_safety's file headers: an image inline, "
                              "anything else as a download"}}


class _TooLarge(Exception):
    """The body passed work_item_images.MAX_BYTES."""


@router.post(
    "",
    response_model=ImageUploaded,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=_IMAGE_BODY,
    responses={
        404: {"model": ApiError,
              "description": f"No such customer of the user's (\"{NO_SUCH_CUSTOMER}\"), or "
                             f"no such item in its cache (\"{NO_SUCH_ITEM}\")"},
        409: {"model": ApiError,
              "description": "Nothing was taken: the trackers are connecting (\"Connecting to "
                             "<tracker>…\"), the customer's tracker is not connected (\"Not "
                             "connected to <tracker>\") or it has none, the tracker takes no "
                             "images or did not take this one, or the user has "
                             f"{work_item_images.MAX_PER_USER} staged images waiting "
                             f"(\"{work_item_images.TOO_MANY}\")"},
        413: {"model": ApiError,
              "description": f"Over 10 MB, not kept: \"{work_item_images.TOO_LARGE}\""},
        415: {"model": ApiError,
              "description": "Not a PNG, JPEG, GIF, WebP or BMP, or empty: "
                             f"\"{work_item_images.NOT_AN_IMAGE}\" or "
                             f"\"{work_item_images.EMPTY}\""},
    },
)
async def upload_work_item_image(
    user: CurrentUser,
    request: Request,
    customer_id: Annotated[int, Query(gt=0, le=MAX_CUSTOMER_KEY,
                                      description="The customer's key")],
    project: Annotated[str | None, Query(
        min_length=1, max_length=MAX_FIELD_CHARS,
        description="A new item's tracker project (the customer's main one when it is not "
                    "one of the customer's)")] = None,
    item_id: Annotated[int | None, Query(
        gt=0, le=MAX_WORK_ITEM_ID,
        description="The work item it goes on, in the customer's tracker; none on an add")
    ] = None,
    stage: Annotated[bool, Query(
        description="Hold it until the item exists (an add on a tracker that keeps images on "
                    "a work item, Jira); only without item_id")] = False,
    name: Annotated[str | None, Query(
        min_length=1, max_length=MAX_IMAGE_NAME_CHARS,
        description="The file's name for the tracker; image.<type> without one")] = None,
) -> JSONResponse:
    """Take an image for a description: staged until the item exists (stage,
    no item_id), else uploaded to the customer's own tracker at once.
    Answers the URL to put in the description as ![image](<url>)."""
    try:
        content = await _receive(request)
    except _TooLarge:
        return _error(413, work_item_images.TOO_LARGE)
    except ClientDisconnect:
        return _error(status.HTTP_400_BAD_REQUEST, UNFINISHED)
    customer = await _customer(user, customer_id)
    if customer is None:
        return _not_found(NO_SUCH_CUSTOMER)
    content_type = request.headers.get("content-type")
    try:
        kind = work_item_images.check_image(name, content, content_type)
    except work_item_images.NotAnImage as e:
        return _error(status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, str(e))
    file_name = name or work_item_images.default_name(kind)
    if stage and item_id is None:
        try:
            url = await work_item_images.upload(None, user.key, customer, file_name, content,
                                                content_type=kind, stage=True,
                                                prefix=work_item_images.API_STAGED)
        except work_item_images.TooMany as e:
            return _refused(str(e))
        return _answer(ImageUploaded(url=url), status.HTTP_201_CREATED)
    engine = await _connected(user, customer)
    if isinstance(engine, JSONResponse):
        return engine
    if item_id is not None and board_data.cached_row(engine, customer, item_id) is None:
        return _not_found(NO_SUCH_ITEM)
    tracker = work_items.tracker_label(engine, customer)
    if not engine.capabilities(customer).attachments:
        return _refused(UNSUPPORTED.format(tracker=tracker))
    try:
        url = await work_item_images.upload(engine, user.key, customer, file_name, content,
                                            content_type=kind, work_item_id=item_id,
                                            project=project)
    except work_item_images.ImageRefused:
        return _refused(NOT_UPLOADED.format(tracker=tracker))
    return _answer(ImageUploaded(url=url), status.HTTP_201_CREATED)


@router.get("/staged/{token}", response_class=Response,
            responses={**_FILE, 404: {"model": ApiError,
                                      "description": "No staged image of the user's by that "
                                                     f"token (\"{NO_SUCH_IMAGE}\")"}})
async def staged_work_item_image(
    user: CurrentUser,
    token: Annotated[str, Path(max_length=64, description="The staged image's token")],
) -> Response:
    """A staged image of the user's, for the description's Preview."""
    item = work_item_images.staged(token, user.key)
    if item is None:
        return _not_found(NO_SUCH_IMAGE)
    return file_response(item.content, filename=item.name, content_type=item.content_type)


@router.get(
    "/attachment",
    response_class=Response,
    responses={
        **_FILE,
        404: {"model": ApiError,
              "description": "None of the user's tracker connections owns the URL "
                             f"(\"{NO_SUCH_ATTACHMENT}\"): it was not fetched"},
        409: {"model": ApiError,
              "description": f"The trackers are connecting (\"{STILL_CONNECTING}\") or could "
                             f"not connect (\"{COULD_NOT_CONNECT}\"), or the tracker that owns "
                             "it did not give it (\"Could not fetch the attachment from "
                             "<tracker>\")"},
    },
)
async def work_item_attachment(
    user: CurrentUser,
    url: Annotated[str, Query(min_length=1, max_length=MAX_ATTACHMENT_URL_CHARS,
                              description="The attachment's URL, as the description or "
                                          "comment has it")],
) -> Response:
    """A tracker's attachment (an image in a description or comment), through
    the user's own connection that owns its URL."""
    state, engine = await _sync_state(user)
    if engine is None:
        if state == "connecting":
            return _refused(STILL_CONNECTING)
        if state == "not_connected":
            return _refused(COULD_NOT_CONNECT)
        return _not_found(NO_SUCH_ATTACHMENT)
    owner = work_item_images.attachment_owner(engine, url)
    if owner is None:
        return _not_found(NO_SUCH_ATTACHMENT)
    result = await work_item_images.fetch_attachment(engine, url)
    if not result:
        return _refused(NOT_FETCHED.format(tracker=work_items.tracker_label(engine, owner)))
    content, content_type = result
    return file_response(content, content_type=content_type or "application/octet-stream")


# ── internals ───────────────────────────────────────────────────────────────


async def _receive(request: Request) -> bytes:
    """The request's body, read as it arrives: _TooLarge once it passes
    work_item_images.MAX_BYTES, or at once when its Content-Length says it
    will, the rest read and dropped (routes_data._drain) so a browser still
    sending gets the 413."""
    limit = work_item_images.MAX_BYTES
    stream = request.stream()
    length = request.headers.get("content-length", "")
    if length.isdigit() and int(length) > limit:
        await _drain(stream, int(length))
        raise _TooLarge
    body = bytearray()
    try:
        async for chunk in stream:
            body += chunk
            if len(body) > limit:
                raise _TooLarge
    except _TooLarge:
        await _drain(stream)
        raise
    return bytes(body)


async def _customer(user: ApiUser, customer_id: int) -> str | None:
    """The name of the user's enabled customer of that key; None for any
    other key."""
    return next((c.customer_name for c in await user.call("get_customer_list")
                 if c.enabled and c.customer_id == customer_id), None)


async def _connected(user: ApiUser, customer: str):
    """The user's ready engine when the customer's own tracker is connected;
    else the 409: "Connecting to <tracker>…" while the user's trackers
    connect (started in the background, never waited for), "Not connected
    to <tracker>" otherwise, or "<customer> has no tracker"."""
    state, engine = await _sync_state(user)
    tracker = (await user.call("get_customer_tracker_names")).get(customer)
    if not tracker:
        return _refused(NO_TRACKER.format(customer=customer))
    if engine is None and state == "connecting":
        return _refused(f"Connecting to {tracker}…")
    if engine is None or not engine.connected(customer):
        return _refused(f"Not connected to {tracker}")
    return engine


def _answer(model, status_code: int = status.HTTP_200_OK) -> JSONResponse:
    return JSONResponse(jsonable_encoder(model), status_code=status_code)


def _error(status_code: int, detail: str) -> JSONResponse:
    return JSONResponse({"detail": detail}, status_code=status_code)


def _refused(detail: str) -> JSONResponse:
    return _error(status.HTTP_409_CONFLICT, detail)


def _not_found(detail: str) -> JSONResponse:
    # Returned, not raised: NiceGUI turns a raised 404 into its HTML page.
    return _error(status.HTTP_404_NOT_FOUND, detail)
