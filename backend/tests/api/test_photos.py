"""Milestone 4 API tests: presigned upload flow, ingest, dedupe, delete."""
from datetime import UTC, datetime, timedelta

import anyio

from app import storage
from app.services.photos import MAX_UPLOAD_BYTES
from tests.api.test_books import auth, make_book
from tests.services.test_image_processing import build_exif, heic_bytes, jpeg_bytes
from tests.dng_fixture import build_dng
from tests.dng_fixture import jpeg_bytes as fixture_jpeg

OVERSIZE = MAX_UPLOAD_BYTES + 1
DNG_MIME = "image/x-adobe-dng"


async def start_upload(client, book, filename="trip.jpg", mime="image/jpeg", size=1000):
    resp = await client.post(
        f"/api/v1/books/{book['book_id']}/photos/upload-url",
        json={"filename": filename, "mime": mime, "bytes": size},
        headers=auth(book),
    )
    return resp


async def upload_photo(client, book, data: bytes, mime="image/jpeg"):
    """The full client flow: issue URL, put bytes to storage, complete."""
    issued = (await start_upload(client, book, mime=mime, size=len(data))).json()
    await anyio.to_thread.run_sync(storage.put_bytes, issued["storage_key"], data, mime)
    done = await client.post(
        f"/api/v1/books/{book['book_id']}/photos/{issued['photo_id']}/complete",
        headers=auth(book),
    )
    assert done.status_code == 200
    assert done.json() == {"status": "processing"}
    return issued["photo_id"]


async def photo_list(client, book):
    resp = await client.get(f"/api/v1/books/{book['book_id']}/photos", headers=auth(book))
    assert resp.status_code == 200
    return resp.json()["photos"]


class TestUploadUrl:
    async def test_a_signed_post_target_is_issued(self, client):
        book = await make_book(client)
        resp = await start_upload(client, book)
        assert resp.status_code == 200
        body = resp.json()
        assert body["upload"]["url"].startswith("http")
        # Everything the browser must send back, unmodified. Without the
        # policy and its signature the POST is just an anonymous upload
        # attempt, and storage refuses it.
        assert {"key", "policy"} <= set(body["upload"]["fields"])
        assert body["storage_key"].endswith(body["photo_id"])

    async def test_unsupported_mime_rejected(self, client):
        book = await make_book(client)
        resp = await start_upload(client, book, mime="application/pdf")
        assert resp.status_code == 422
        assert resp.json()["error"]["code"] == "VALIDATION_ERROR"

    async def test_oversize_rejected(self, client):
        book = await make_book(client)
        resp = await start_upload(client, book, size=OVERSIZE)
        assert resp.status_code == 422

    async def test_complete_without_upload_rejected(self, client):
        book = await make_book(client)
        issued = (await start_upload(client, book)).json()
        resp = await client.post(
            f"/api/v1/books/{book['book_id']}/photos/{issued['photo_id']}/complete",
            headers=auth(book),
        )
        assert resp.status_code == 422


class TestIngestFlow:
    async def test_jpeg_end_to_end(self, client):
        book = await make_book(client)
        pid = await upload_photo(client, book, jpeg_bytes(3000, 2000))
        [photo] = await photo_list(client, book)
        assert photo["photo_id"] == pid
        assert photo["status"] == "ready"
        assert (photo["width"], photo["height"]) == (3000, 2000)
        assert photo["resolution_status"] == "ok"
        assert photo["display_url"] and photo["thumb_url"]

    async def test_heic_taken_at_survives(self, client):
        book = await make_book(client)
        await upload_photo(client, book, heic_bytes(), mime="image/heic")
        [photo] = await photo_list(client, book)
        assert photo["status"] == "ready"
        assert photo["taken_at"] is not None  # R5 at the API level

    async def test_rotated_exif_stored_post_rotation(self, client):
        book = await make_book(client)
        await upload_photo(client, book, jpeg_bytes(400, 200, exif=build_exif(orientation=6)))
        [photo] = await photo_list(client, book)
        assert (photo["width"], photo["height"]) == (200, 400)

    async def test_low_resolution_flagged(self, client):
        book = await make_book(client)
        await upload_photo(client, book, jpeg_bytes(700, 900))
        [photo] = await photo_list(client, book)
        assert photo["status"] == "ready"
        assert photo["resolution_status"] == "block"  # <800px can't fill a page

    async def test_corrupt_upload_fails_cleanly(self, client):
        book = await make_book(client)
        await upload_photo(client, book, b"not an image at all" * 50)
        [photo] = await photo_list(client, book)
        assert photo["status"] == "failed"
        # A stable code, not English prose: the editor turns this into a
        # sentence in the customer's own language (A103).
        assert photo["error"] == "not_an_image"

    async def test_duplicate_detected_within_book(self, client):
        book = await make_book(client)
        data = jpeg_bytes(1200, 900)
        first = await upload_photo(client, book, data)
        second = await upload_photo(client, book, data)
        photos = {p["photo_id"]: p for p in await photo_list(client, book)}
        assert photos[first]["status"] == "ready"
        assert photos[second]["status"] == "duplicate"
        assert photos[second]["duplicate_of"] == first

    async def test_same_file_in_other_book_is_not_duplicate(self, client):
        data = jpeg_bytes(1200, 900)
        book_a = await make_book(client)
        book_b = await make_book(client)
        await upload_photo(client, book_a, data)
        await upload_photo(client, book_b, data)
        [photo_b] = await photo_list(client, book_b)
        assert photo_b["status"] == "ready"


class TestDelete:
    async def test_delete_removes_row_and_objects(self, client):
        book = await make_book(client)
        pid = await upload_photo(client, book, jpeg_bytes())
        assert len(await photo_list(client, book)) == 1
        key_exists = await anyio.to_thread.run_sync(
            storage.object_exists, f"books/{book['book_id']}/display/{pid}.jpg"
        )
        assert key_exists

        resp = await client.delete(f"/api/v1/books/{book['book_id']}/photos/{pid}",
                                   headers=auth(book))
        assert resp.status_code == 204
        assert await photo_list(client, book) == []
        still_there = await anyio.to_thread.run_sync(
            storage.object_exists, f"books/{book['book_id']}/display/{pid}.jpg"
        )
        assert not still_there


class TestBookIncludesPhotos:
    async def test_get_book_lists_photos(self, client):
        book = await make_book(client)
        pid = await upload_photo(client, book, jpeg_bytes())
        resp = await client.get(f"/api/v1/books/{book['book_id']}", headers=auth(book))
        photos = resp.json()["photos"]
        assert len(photos) == 1
        assert photos[0]["photo_id"] == pid


class TestTimesSayTheyAreUtc:
    """Every time a photo carries leaves the API as an instant, zone and all.

    These tests run on SQLite, which hands a stored time back without its
    zone — as the dev server does, and as production (PostgreSQL) does not.
    A time without a zone goes out as "2026-12-17T08:51:58", and to a browser
    that is LOCAL time. The editor measures how long a photo has been
    processing from `uploaded_at`; in Tashkent, five hours ahead, every photo
    it caught mid-processing had "been stuck for five hours" and wore a red
    "Failed" badge until the next poll found it ready. Seen on the tutorial
    film, whose browser keeps Tashkent time, the moment the editor started
    showing new photos at the top of the tray.
    """

    async def test_uploaded_at_is_an_instant_and_the_instant_is_now(self, client):
        book = await make_book(client)
        before = datetime.now(UTC)
        await upload_photo(client, book, jpeg_bytes())
        [photo] = await photo_list(client, book)
        stamp = datetime.fromisoformat(photo["uploaded_at"])
        assert stamp.utcoffset() == timedelta(0), photo["uploaded_at"]
        assert abs(stamp - before) < timedelta(minutes=1), photo["uploaded_at"]

    async def test_taken_at_says_so_too(self, client):
        book = await make_book(client)
        await upload_photo(client, book, jpeg_bytes(400, 300, exif=build_exif("2019:01:02 03:04:05")))
        [photo] = await photo_list(client, book)
        assert datetime.fromisoformat(photo["taken_at"]) == datetime(2019, 1, 2, 3, 4, 5, tzinfo=UTC)

    async def test_the_book_gives_the_same_times_as_the_photo_list(self, client):
        book = await make_book(client)
        await upload_photo(client, book, jpeg_bytes())
        [listed] = await photo_list(client, book)
        resp = await client.get(f"/api/v1/books/{book['book_id']}", headers=auth(book))
        [in_book] = resp.json()["photos"]
        # The same instant. Not the same text: one route writes "+00:00" and
        # the other "Z", and both are a zone.
        in_book_at = datetime.fromisoformat(in_book["uploaded_at"])
        assert in_book_at.utcoffset() == timedelta(0), in_book["uploaded_at"]
        assert in_book_at == datetime.fromisoformat(listed["uploaded_at"])


class TestClientSuppliedCaptureTime:
    """The browser downscales before uploading, so the file that arrives has
    no EXIF; the client forwards the original capture time instead (R2)."""

    async def test_client_exif_date_used_when_file_has_none(self, client):
        book = await make_book(client)
        data = jpeg_bytes(1200, 900)          # no EXIF at all
        issued = (await start_upload(client, book, size=len(data))).json()
        await anyio.to_thread.run_sync(
            storage.put_bytes, issued["storage_key"], data, "image/jpeg")
        resp = await client.post(
            f"/api/v1/books/{book['book_id']}/photos/{issued['photo_id']}/complete",
            json={"taken_at_exif": "2024:07:14 18:22:05"}, headers=auth(book))
        assert resp.status_code == 200
        [photo] = await photo_list(client, book)
        assert photo["taken_at"].startswith("2024-07-14T18:22:05")

    async def test_file_exif_wins_over_client_hint(self, client):
        book = await make_book(client)
        data = jpeg_bytes(400, 300, exif=build_exif("2019:01:02 03:04:05"))
        issued = (await start_upload(client, book, size=len(data))).json()
        await anyio.to_thread.run_sync(
            storage.put_bytes, issued["storage_key"], data, "image/jpeg")
        await client.post(
            f"/api/v1/books/{book['book_id']}/photos/{issued['photo_id']}/complete",
            json={"taken_at_exif": "2024:07:14 18:22:05"}, headers=auth(book))
        [photo] = await photo_list(client, book)
        assert photo["taken_at"].startswith("2019-01-02")

    async def test_garbage_hint_is_ignored(self, client):
        book = await make_book(client)
        data = jpeg_bytes(1200, 900)
        issued = (await start_upload(client, book, size=len(data))).json()
        await anyio.to_thread.run_sync(
            storage.put_bytes, issued["storage_key"], data, "image/jpeg")
        resp = await client.post(
            f"/api/v1/books/{book['book_id']}/photos/{issued['photo_id']}/complete",
            json={"taken_at_exif": "not-a-date"}, headers=auth(book))
        assert resp.status_code == 200
        [photo] = await photo_list(client, book)
        assert photo["taken_at"] is None


class TestRawUploads:
    """A103: a .dng from a phone shooting ProRAW, or a Lightroom export.

    Before this, the editor refused one outright with a red card that said
    nothing — and had it reached the server, ingest would have accepted the
    320x240 thumbnail inside it as the photograph.
    """

    async def test_a_dng_is_accepted_and_lands_at_full_size(self, client):
        book = await make_book(client)
        await upload_photo(client, book, build_dng(), mime=DNG_MIME)
        [photo] = await photo_list(client, book)
        assert photo["status"] == "ready"
        assert (photo["width"], photo["height"]) == (4032, 3024)
        # And that size is what the low-resolution badge is computed from.
        assert photo["resolution_status"] == "ok"

    async def test_the_editor_can_tell_it_was_a_raw_file(self, client):
        """The tray says something different about a RAW file that came out
        small — the sharp version is inside the file the customer gave us,
        so blaming the photo would be misleading."""
        book = await make_book(client)
        await upload_photo(client, book, build_dng(preview_size=(600, 450)),
                           mime=DNG_MIME)
        [photo] = await photo_list(client, book)
        assert photo["mime_original"] == DNG_MIME
        assert photo["resolution_status"] == "block"

    async def test_a_dng_we_cannot_read_fails_with_a_reason(self, client):
        book = await make_book(client)
        data = build_dng(with_preview=False, thumb_size=(8, 8))
        broken = data.replace(fixture_jpeg((8, 8), (190, 60, 60))[:3],
                              b"\x00\x00\x00", 1)
        await upload_photo(client, book, broken, mime=DNG_MIME)
        [photo] = await photo_list(client, book)
        assert photo["status"] == "failed"
        assert photo["error"] == "raw_no_preview"

    async def test_the_same_dng_twice_is_a_duplicate(self, client):
        """The hash is of the uploaded file, so this still works when the
        pixels we actually used came from inside it."""
        book = await make_book(client)
        data = build_dng()
        first = await upload_photo(client, book, data, mime=DNG_MIME)
        second = await upload_photo(client, book, data, mime=DNG_MIME)
        photos = {p["photo_id"]: p for p in await photo_list(client, book)}
        assert photos[first]["status"] == "ready"
        assert photos[second]["status"] == "duplicate"

    async def test_a_format_we_do_not_take_is_still_refused(self, client):
        """Adding one type must not quietly open the door to every type."""
        book = await make_book(client)
        resp = await start_upload(client, book, filename="x.bmp",
                                  mime="image/bmp", size=1000)
        assert resp.status_code == 422
