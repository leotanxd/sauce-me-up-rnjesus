"""API contract: the app assembled from the router factories + a stub
picker (create_app() itself builds a real upstream client, so it is
only smoke-tested for construction, never called through)."""

import time

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.middleware.cors import CORSMiddleware

from sauce_me_up.app import create_app
from sauce_me_up.routes.meta import build_health, create_meta_router
from sauce_me_up.routes.sauce import create_sauce_router
from sauce_me_up.schemas import BatchOut, PagesOut, SauceOut
from sauce_me_up.upstream.pools import FeedMode


class StubPicker:
    """Records calls; returns fixed contract-shaped responses."""

    def __init__(self):
        self.calls: list = []
        self.fail_next = False
        self.fail_next_single = False
        self.fail_batch = False

    def _sauce(self):
        return SauceOut(
            id=7,
            title="Stub Gallery",
            url="https://nhentai.net/g/7/",
            first_image_url="https://cdn.example/galleries/7/1.jpg",
            page_count=12,
        )

    def next(self, mode=FeedMode.RANDOM, deadline=None):
        self.calls.append(("next", mode))
        if self.fail_next:
            raise HTTPException(
                status_code=502, detail="Upstream returned no galleries."
            )
        return self._sauce()

    def next_single(self, mode=FeedMode.RANDOM):
        self.calls.append(("next_single", mode))
        if self.fail_next_single:
            # The pick-cap rejection's shape (picker.py next_single):
            # a 503 carrying an integer Retry-After.
            raise HTTPException(
                status_code=503,
                detail="The service is busy. Please retry shortly.",
                headers={"Retry-After": "3"},
            )
        if self.fail_next:
            raise HTTPException(
                status_code=502, detail="Upstream returned no galleries."
            )
        return self._sauce()

    def batch(self, n, mode=FeedMode.RANDOM):
        self.calls.append(("batch", n, mode))
        if self.fail_batch:
            # The batch-cap rejection's shape (picker.py): a 503
            # carrying an integer Retry-After.
            raise HTTPException(
                status_code=503,
                detail="The service is busy. Please retry shortly.",
                headers={"Retry-After": "3"},
            )
        items = [
            SauceOut(
                id=100 + i,
                title=f"Stub {i}",
                url=f"https://nhentai.net/g/{100 + i}/",
                first_image_url=None,
                page_count=None,
            )
            for i in range(n)
        ]
        return BatchOut(items=items, errors=0)

    def pages(self, gallery_id):
        self.calls.append(("pages", gallery_id))
        return PagesOut(id=gallery_id, count=2, images=["a.jpg", "b.jpg"])


@pytest.fixture
def stub():
    return StubPicker()


@pytest.fixture
def client(stub):
    app = FastAPI()
    app.include_router(create_sauce_router(stub))
    app.include_router(create_meta_router())
    return TestClient(app, raise_server_exceptions=False)


def test_health_shape(client):
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_next_wire_keys_are_exactly_the_contract(client):
    response = client.get("/api/sauce/next")
    assert response.status_code == 200
    assert set(response.json()) == {
        "id",
        "title",
        "url",
        "firstImageUrl",
        "pageCount",
    }
    assert response.json()["firstImageUrl"].endswith("1.jpg")
    assert response.json()["pageCount"] == 12


def test_batch_passes_mode_through(client, stub):
    response = client.get("/api/sauce/batch?n=3&mode=popular")
    assert response.status_code == 200
    assert set(response.json()) == {"items", "errors"}
    assert len(response.json()["items"]) == 3
    assert stub.calls[-1] == ("batch", 3, FeedMode.POPULAR)


@pytest.mark.parametrize(
    "url",
    ["/api/sauce/batch?mode=banana", "/api/sauce/batch?n=0", "/api/sauce/batch?n=11"],
)
def test_invalid_query_params_are_422(client, url):
    assert client.get(url).status_code == 422


def test_unknown_api_path_is_json_404(client):
    response = client.get("/api/definitely-not-a-route")
    assert response.status_code == 404
    assert response.json()["detail"] == "Not found."


def test_picker_502_surfaces(client, stub):
    stub.fail_next = True
    assert client.get("/api/sauce/next").status_code == 502


def test_next_route_goes_through_next_single(client, stub):
    # The /next route's entry is the capped next_single, not the
    # uncapped next() the batch path uses.
    response = client.get("/api/sauce/next")
    assert response.status_code == 200
    assert stub.calls[-1] == ("next_single", FeedMode.RANDOM)


def test_next_route_503_from_the_pick_cap_surfaces_with_retry_after(client, stub):
    # Shape only — the real cap is covered in test_picker; here the
    # stub's cap-shaped 503 must cross the route with its header.
    stub.fail_next_single = True
    response = client.get("/api/sauce/next")
    assert response.status_code == 503
    assert response.headers["retry-after"] == "3"


def test_batch_default_n_is_five(client, stub):
    # Contract guard for the two-language mirror (config.ts
    # BATCH_SIZE <-> the route's Query default): a batch request
    # with NO n asks the picker for the default of 5.
    response = client.get("/api/sauce/batch")
    assert response.status_code == 200
    assert stub.calls[-1] == ("batch", 5, FeedMode.RANDOM)


@pytest.fixture
def cors_client(stub):
    """The app as create_app wires it: CORS in front of the routes,
    with Retry-After exposed (a cross-origin browser hides response
    headers JS may not read — the frontend's retry loop reads it)."""
    app = FastAPI()
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
        allow_methods=["GET"],
        allow_headers=["*"],
        expose_headers=["Retry-After"],
    )
    app.include_router(create_sauce_router(stub))
    return TestClient(app, raise_server_exceptions=False)


def test_503_retry_after_present_and_exposed_cross_origin(cors_client, stub):
    stub.fail_batch = True
    response = cors_client.get(
        "/api/sauce/batch", headers={"Origin": "http://localhost:5173"}
    )
    assert response.status_code == 503
    # The header itself: an integer number of seconds.
    assert response.headers["retry-after"] == "3"
    # ...and a cross-origin browser may actually read it.
    exposed = response.headers.get("access-control-expose-headers", "")
    assert "retry-after" in exposed.lower()


@pytest.mark.parametrize(
    "url",
    [
        "/api/sauce/0/pages",  # IDs start at 1
        "/api/sauce/-5/pages",  # negative is a client bug, not a lookup
        "/api/sauce/100000001/pages",  # beyond the generous ceiling
    ],
)
def test_pages_rejects_out_of_bounds_ids_without_calling_the_picker(client, stub, url):
    # Package 2: absurd gallery IDs are 422 at the route — no picker
    # call, so no upstream request is spent on them.
    assert client.get(url).status_code == 422
    assert stub.calls == []


def test_pages_accepts_an_in_bounds_id(client, stub):
    response = client.get("/api/sauce/5/pages")
    assert response.status_code == 200
    assert stub.calls[-1] == ("pages", 5)


def test_create_app_constructs_without_network():
    app = create_app()
    assert app.title.startswith("Sauce Me Up")


def _health_client(last_success_at, fresh_seconds=900.0):
    app = FastAPI()
    app.include_router(
        create_meta_router(lambda: build_health(last_success_at, fresh_seconds))
    )
    return TestClient(app, raise_server_exceptions=False)


def test_health_unknown_before_any_upstream_success():
    response = _health_client(None).get("/api/health")
    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "upstream": {"lastSuccessAt": None, "upstreamStatus": "unknown"},
    }


def test_health_ok_after_a_recent_success():
    response = _health_client(time.time()).get("/api/health")
    body = response.json()
    assert response.status_code == 200
    assert body["status"] == "ok"
    assert body["upstream"]["upstreamStatus"] == "ok"
    assert body["upstream"]["lastSuccessAt"].endswith("Z")


def test_health_stale_after_the_freshness_window_but_still_200():
    response = _health_client(time.time() - 1000, fresh_seconds=900.0).get(
        "/api/health"
    )
    assert response.status_code == 200  # upstream state is never app death
    assert response.json()["upstream"]["upstreamStatus"] == "stale"


def test_health_reports_the_cooldown_only_while_it_is_active():
    # Package 2: an active 429/403 cooldown is informational health
    # data; the key appears only while a cooldown is in effect.
    body = build_health(None, 900.0, cooldown_until=time.time() + 120)
    assert body["upstream"]["cooldownUntil"].endswith("Z")
    assert "cooldownUntil" not in build_health(None, 900.0)["upstream"]
