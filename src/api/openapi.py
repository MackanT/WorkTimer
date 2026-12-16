"""The API's OpenAPI schema, for the front end's types (spec next-ui-build-1 B3).

`uv run -m src.api.openapi` writes frontend/openapi.json: the /api routes
only, its keys sorted, so the same API always gives the same file.
`npm run gen:api` turns it into frontend/src/api/schema.d.ts.
tests/test_api_schema.py fails when the committed file differs from a fresh
dump, so every API change carries its types.
"""

import json
from pathlib import Path

from fastapi import FastAPI
from fastapi.openapi.utils import get_openapi

OUTPUT = Path(__file__).resolve().parents[2] / "frontend" / "openapi.json"
TITLE = "WorkTimer API"
# The schema's own version, not the app's: a release alone must not change the file.
SCHEMA_VERSION = "1"


def schema() -> dict:
    """The OpenAPI schema of the /api routes (not /next, not NiceGUI's)."""
    from . import api_router

    app = FastAPI()
    app.include_router(api_router())
    return get_openapi(title=TITLE, version=SCHEMA_VERSION, routes=app.routes)


def render() -> str:
    """The schema as frontend/openapi.json holds it."""
    return json.dumps(schema(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def main() -> None:
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(render(), encoding="utf-8", newline="\n")
    print(f"Wrote {OUTPUT}")


if __name__ == "__main__":
    main()
