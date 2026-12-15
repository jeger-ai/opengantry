"""A small readings API."""

from fastapi import FastAPI, HTTPException, status
from pydantic import BaseModel, Field, field_validator

app = FastAPI(title="readings", version="1.0.0")

# The tests clear this between cases.
READINGS: dict[str, dict[str, str]] = {}


class ReadingIn(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    author: str = Field(min_length=1, max_length=80)

    @field_validator("title", mode="before")
    @classmethod
    def strip_title(cls, value: object) -> object:
        """Strip before validation, so a title of spaces reaches min_length as an empty string.

        The 422 is then FastAPI's own list with type "string_too_short", not a hand-written
        HTTPException carrying a string detail.
        """
        return value.strip() if isinstance(value, str) else value


class Reading(BaseModel):
    slug: str
    title: str
    author: str


def slug_for(title: str) -> str:
    """The handle a title is filed under: lower case, punctuation breaks words, spacing collapses."""
    words = "".join(ch if ch.isalnum() else " " for ch in title.lower()).split()
    return "-".join(words)


@app.post("/readings", status_code=status.HTTP_201_CREATED, response_model=Reading)
def add_reading(reading: ReadingIn) -> Reading:
    slug = slug_for(reading.title)
    if slug in READINGS:
        raise HTTPException(status.HTTP_409_CONFLICT, f"{slug} is already on the list")
    READINGS[slug] = {"slug": slug, "title": reading.title, "author": reading.author}
    return Reading(**READINGS[slug])


@app.get("/readings", response_model=list[Reading])
def list_readings() -> list[Reading]:
    return [Reading(**row) for row in reversed(list(READINGS.values()))]


@app.get("/readings/{slug}", response_model=Reading)
def get_reading(slug: str) -> Reading:
    if slug not in READINGS:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"no reading named {slug}")
    return Reading(**READINGS[slug])
