# Changelog

## 0.4.3 — 2026-12-14

### Added

- `resolve_thread` resolves a Gmail web link or `FMfcgz…` web id to a Gmail API thread id using subject/sender/date hints, and refuses to guess when multiple threads match.

### Changed

- Gmail thread tools (`get_thread`, `mark_read`, `mark_unread`, `archive_thread`, `trash_thread`, `label_thread`, and the reply target of `create_draft`/`send_email`) now accept `mail.google.com` permalinks: links holding an API id work directly, and opaque `FMfcgz…` web ids fail with an actionable message instead of the API's `Invalid id value`.

## 0.4.2 — 2026-09-24

### Added

- Added base64 file attachments to `send_email` and `create_draft`.
- Added event locations to `cal_create_event` and `cal_update_event`.
- Added RFC 5545 recurrence rules to `cal_create_event` and `cal_update_event`.

### Changed

- Recurring calendar events now require a time zone, preventing Google Calendar API validation failures.
