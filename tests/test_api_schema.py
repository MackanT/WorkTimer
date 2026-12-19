"""frontend/openapi.json is the API's schema as it is (spec next-ui-build-1 B3):
the front end's types are generated from it, so an API change without a new
dump fails here. Fix: `uv run -m src.api.openapi`, then `npm run gen:api` in
frontend/."""

from src.api import openapi


def test_the_committed_schema_is_a_fresh_dump():
    assert openapi.OUTPUT.is_file(), "frontend/openapi.json is missing: run uv run -m src.api.openapi"
    assert openapi.OUTPUT.read_text(encoding="utf-8") == openapi.render(), (
        "frontend/openapi.json differs from the API: run uv run -m src.api.openapi "
        "(then npm run gen:api in frontend/)")


def test_the_schema_holds_the_api_routes_only():
    paths = openapi.schema()["paths"]

    assert "/api/me" in paths
    assert all(path.startswith("/api/") for path in paths)


def test_a_dump_is_the_same_every_time_with_its_keys_sorted():
    text = openapi.render()

    assert text == openapi.render()
    assert list(openapi.schema()) != sorted(openapi.schema())  # FastAPI's own order...
    assert text.index('"components"') < text.index('"info"') < text.index('"paths"')  # ...sorted


def test_the_module_writes_the_file(tmp_path, monkeypatch):
    target = tmp_path / "frontend" / "openapi.json"
    monkeypatch.setattr(openapi, "OUTPUT", target)

    openapi.main()

    assert target.read_bytes() == openapi.render().encode("utf-8")  # LF on every OS
