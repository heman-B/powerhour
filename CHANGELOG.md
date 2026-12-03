# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-03

Initial public release.

### Added

- A 60-minute dialing hour over a German B2B call list: who is next is decided by pure rules (German business days and calling hours, daily dial cap, spacing between tries, archive and comeback of numbers, new-versus-retry mix, callbacks first, "do not call").
- Calls placed through Windows Phone Link on an Android phone, with call state, hang-up, keypad and mute over `adb`, and start checks for the phone, the call SIM, call audio, the headset and free disk space.
- Recording of your own microphone with a 20-second spoken note after each call; optional, per-call recording of the other side.
- Local German transcription with `whisper.cpp`.
- AI jobs on the `claude` CLI: call card per firm, review with a decision, meeting brief, daily fix, worst-moment pick and role-play coaching. Answers are checked in code: quotes, tip names and numbers must be in the record.
- Coaching from your own knowledge folder: briefing, role-play against the objections you heard, and a replay of your worst moment.
- Cal.com meetings: a slot is held at review, the invite is sent only when you tap it.
- Report per ICP, time of day, role, opener, industry, city, size and line, with weak spots, objections heard, a pick-up-rate alarm and a down-tone measurement.
- CSV import, saved ICP filters, inbound call detection with callbacks for missed calls.
- Crash-safe session resume, daily database backups and a retrying job queue.
- 1,889 tests.
