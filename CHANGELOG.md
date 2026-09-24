# Changelog

## 0.4.2 — 2026-09-24

### Added

- Added base64 file attachments to `send_email` and `create_draft`.
- Added event locations to `cal_create_event` and `cal_update_event`.
- Added RFC 5545 recurrence rules to `cal_create_event` and `cal_update_event`.

### Changed

- Recurring calendar events now require a time zone, preventing Google Calendar API validation failures.
