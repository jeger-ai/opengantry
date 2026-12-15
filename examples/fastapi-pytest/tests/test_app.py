import pytest
from fastapi.testclient import TestClient

from app.main import READINGS, app, slug_for

client = TestClient(app)


@pytest.fixture(autouse=True)
def empty_list():
    """The store is module state, so each case starts and ends with nothing in it."""
    READINGS.clear()
    yield
    READINGS.clear()


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("  The   Pragmatic Programmer ", "the-pragmatic-programmer"),
        ("Gödel, Escher, Bach!", "gödel-escher-bach"),
        ("Refactoring", "refactoring"),
    ],
    ids=["spacing", "punctuation", "plain"],
)
def test_slug_for(title, expected):
    assert slug_for(title) == expected


def test_add_reading_returns_201_and_slug():
    response = client.post(
        "/readings",
        json={"title": "Designing Data-Intensive Applications", "author": "Kleppmann"},
    )
    assert response.status_code == 201
    assert response.json() == {
        "slug": "designing-data-intensive-applications",
        "title": "Designing Data-Intensive Applications",
        "author": "Kleppmann",
    }


def test_add_reading_rejects_blank_title():
    response = client.post("/readings", json={"title": "   ", "author": "Kleppmann"})
    assert response.status_code == 422
    assert response.json()["detail"][0]["type"] == "string_too_short"


def test_add_reading_rejects_a_second_copy():
    client.post("/readings", json={"title": "Refactoring", "author": "Fowler"})
    response = client.post("/readings", json={"title": "refactoring", "author": "Fowler"})
    assert response.status_code == 409
    assert len(READINGS) == 1


def test_list_returns_newest_first():
    client.post("/readings", json={"title": "Refactoring", "author": "Fowler"})
    client.post("/readings", json={"title": "Working in Public", "author": "Eghbal"})
    titles = [row["title"] for row in client.get("/readings").json()]
    assert titles == ["Working in Public", "Refactoring"]


def test_get_reading_by_slug():
    client.post("/readings", json={"title": "Refactoring", "author": "Fowler"})
    response = client.get("/readings/refactoring")
    assert response.status_code == 200
    assert response.json()["author"] == "Fowler"


def test_get_unknown_slug_is_404():
    assert client.get("/readings/absent").status_code == 404
