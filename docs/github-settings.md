# GitHub settings to do by hand

Do these once on https://github.com/heman-B/powerhour.

## 1. Repository links

Done: every file links to `heman-B/powerhour`.

## 2. About box (repository home, gear icon)

**Description** (under 350 characters):

> Open it, and it dials for one focused hour. A local Windows app for founders who cold-call: a rule engine works a German B2B list through your own Android phone, records your side, and coaches you before and after with an AI review, a fix and a worst-moment replay.

**Website:** `https://satzsystems.com`

**Topics** (12):

`cold-calling` `sales-coaching` `b2b-sales` `local-first` `windows` `android` `adb` `nodejs` `sqlite` `typescript` `react` `claude`

Untick *Releases* and *Packages* in the sidebar if they stay empty; keep *Releases* ticked once v0.1.0 exists.

## 3. Social preview

Settings, General, *Social preview*, *Edit*, upload `docs/assets/social-preview.png` (1280 x 640). The editable source is `docs/assets/social-preview.svg`.

## 4. Features

Settings, General, *Features*:

- Turn on **Discussions** (the issue chooser links to it).
- Keep **Issues** on. Blank issues are off; the forms in `.github/ISSUE_TEMPLATE/` are used.
- Turn off **Wikis** and **Projects** unless you use them.

## 5. Security

Settings, *Code security*:

- Turn on **Private vulnerability reporting** (`SECURITY.md` mentions it).
- Turn on **Dependabot alerts**.

## 6. Release v0.1.0

1. Releases, *Draft a new release*.
2. Tag: `v0.1.0`, target: the default branch.
3. Title: `Powerhour v0.1.0`.
4. Paste the contents of `.github/release-drafts/v0.1.0.md` as the notes.
5. Publish.

## 7. After the first CI run

Settings, Branches (or Rules): require the `check` job from `CI` to pass before merging into the default branch.

## 8. Screenshots

`README.md` expects `docs/screenshots/hero.png` and a gallery between the `<!-- SCREENSHOTS -->` markers. Until those files exist the hero image shows as broken.
