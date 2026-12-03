# Security Policy

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | yes |
| earlier | no |

Only the latest release receives fixes.

## Reporting a vulnerability

**Please do not open a public issue.** Email **hello@satzsystems.com** with:

- what you found and where (file, route or screen),
- steps to reproduce,
- the impact you expect,
- your name or handle if you want to be credited.

Do not include real phone numbers, recordings or transcripts. If GitHub's private vulnerability reporting is enabled on this repository, you can use it instead.

We will acknowledge your report by email, keep you updated, and credit you in the release notes unless you prefer otherwise.

## What is in scope

Powerhour runs on one machine for one user. The server listens on `127.0.0.1` only. The parts worth attacking:

- the local HTTP API and anything that reaches it from a web page in your browser,
- input from a CSV import, the phone, Cal.com or the model, which is parsed and checked at the edge,
- handling of `CALCOM_API_KEY` and of the data folder (database, recordings, logs).

## Handling your own data

- Keep `.env` out of git; it is ignored by default.
- `data/` holds recordings, transcripts and the database. It is git-ignored; back it up and protect it like any call record.
- Never paste unredacted logs or recordings into an issue.
