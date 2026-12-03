<p align="center">
  <img src="docs/assets/banner.svg" alt="Powerhour: open it, and it dials for one focused hour." width="100%">
</p>

<h3 align="center">Open it, and it dials for one focused hour.</h3>

<p align="center">
  A local app for founders who cold-call. It works through a German B2B call list on your own Android phone,<br>
  records your side, and coaches you before and after every hour.<br>
  <sub>Built by <a href="https://github.com/heman-B"><b>Heman Bonjaq</b></a> · A product by <a href="https://satzsystems.com"><b>SATZ Systems</b></a></sub>
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2B46FF">
  <img alt="Node 24.12 or newer" src="https://img.shields.io/badge/node-%E2%89%A524.12-339933?logo=nodedotjs&logoColor=white">
  <img alt="Platform: Windows and Android" src="https://img.shields.io/badge/platform-Windows%20%2B%20Android-0F1012">
  <img alt="1889 tests passing" src="https://img.shields.io/badge/tests-1889%20passing-C8F53C?labelColor=0F1012">
  <img alt="TypeScript strict" src="https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white">
  <img alt="PRs welcome" src="https://img.shields.io/badge/PRs-welcome-2B46FF">
  <a href="https://github.com/heman-B/powerhour/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/heman-B/powerhour/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://github.com/heman-B/powerhour/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/heman-B/powerhour?style=flat&color=C8F53C&labelColor=0F1012"></a>
</p>

<!-- SCREENSHOTS -->
<p align="center">
  <img src="docs/screenshots/hero.png" alt="The review card after a call: the AI's summary, the proposed meeting, and Approve or Change." width="100%">
  <br>
  <sub>After the hour: one card per conversation. The AI wrote the summary and the proposed next step; you approve or change it.</sub>
</p>

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/01-start.png" alt="Start screen: pick the ICPs for the session, with the phone, SIM, audio, disk and headset checks beside them."><br><sub><b>1. Start.</b> Pick who gets called; the checks must be green first.</sub></td>
    <td width="50%"><img src="docs/screenshots/02-briefing.png" alt="Briefing: yesterday's one fix, your own reminders and the tips for the hour."><br><sub><b>2. Briefing.</b> Yesterday's one fix, your reminders and the tips, then the hour.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/03-practice.png" alt="Practice: a five-minute spoken role-play with a timer and the turns so far."><br><sub><b>3. Practice.</b> Five minutes of spoken role-play with a simulated prospect.</sub></td>
    <td width="50%"><img src="docs/screenshots/04-paused.png" alt="Paused screen with the reason typed and a Resume button."><br><sub><b>4. The hour.</b> Pausing needs a reason; the hour clock stops until you resume.</sub></td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/05-hour-over.png" alt="Hour over: dials, conversations and the next callback that is due."><br><sub><b>5. Hour over.</b> Dials, conversations and the next callback that is due.</sub></td>
    <td width="50%"><img src="docs/screenshots/06-review.png" alt="Review: totals per ICP, the pause that was taken and the first card."><br><sub><b>6. Review.</b> Totals for the hour, then the cards one by one.</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/07-report.png" alt="Report: dials, answered, conversations and meetings, and the weak spots by week."><br><sub><b>7. Report.</b> Week, month or year: what converts, and which weak spots keep coming back.</sub></td>
  </tr>
</table>

<sub>All screenshots show invented data (Muster, Beispiel and example.com).</sub>

<!-- /SCREENSHOTS -->

## Why Powerhour

**You don't pick who to call, and you don't pick when.** A rule engine does, for 60 minutes. You talk.

**It dials from your own phone.** Windows Phone Link places the call, your Android SIM carries it, your headset hears it. No VoIP trunk, no dialer subscription.

**It records your voice, not theirs.** Your own microphone, by default. Recording the other side is an explicit opt-in, per session and per call.

**Every hour makes the next one better.** A briefing before, a role-play against the objections you actually heard, an AI review after with one *fix* sentence and your *worst moment* to replay.

**The AI is not allowed to invent.** Its output is checked in code: a quote that is not in the record, a tip that is not in your folder, or a number it made up and the whole answer is thrown away.

**It stays on your machine.** One SQLite file, WAV recordings on your disk, transcription on your own GPU. [What does leave](#data-and-privacy) is short and listed.

## How it works

```mermaid
flowchart LR
    S(["Start: pick ICPs"]) --> C{"Checks: phone, SIM,<br/>call audio, headset, disk"}
    C --> B["Briefing: today's fix,<br/>your reminders, tips"]
    B --> P["Practice: 5 min role-play<br/>vs objections you heard"]
    P --> H
    subgraph H["The hour: 60:00"]
        direction LR
        N["Pick next firm<br/>by the rules"] --> R["Card: 20 s read"] --> D["Dial via<br/>Phone Link"] --> T["Talk, your mic<br/>is recorded"] --> O["20 s spoken note"] --> N
    end
    H --> V["Review: local transcript,<br/>AI review, decision"]
    V --> W["Worst moment:<br/>replay it in role-play"]
    V --> F["Fix: opens the<br/>next day's briefing"]
    F -.-> B
```

## Features

| | |
|---|---|
| **Who is next** | Pure functions, no AI: German business days and calling hours (08:00 to 18:00 by default), at most 80 dials a day, two business days between tries on a number, a number is archived after 6 no-answers and may come back once after 90 days, about 40% new firms, mobile and direct lines before the switchboard, callbacks first. "Do not call" blocks the firm at once. |
| **The call card** | Written ahead for every firm: a glance line, an opener, likely objections with answers, gatekeeper words. Every quote is checked against the firm's record. You get 20 seconds to read it before the dial; Enter dials at once. |
| **The phone** | Phone Link presses *Call* only when its dialog shows exactly the number picked. `adb` watches the call state, hangs up, sends keypad digits and toggles mute. Start checks refuse a session unless the configured call SIM is the phone's default call SIM and in service. |
| **Guard rails** | German numbers only (`+49`), premium prefixes (`+49900`, `+49137`) refused, a lost phone pauses the hour and keeps every recording written so far. |
| **Inbound** | A call that rings in during the hour is detected and logged. A missed one from a number on your list becomes a callback. |
| **Recording** | Your microphone, plus a 20-second spoken note after each call. The other side only after you press *They agreed*, and only if you enabled it for that session. |
| **Transcripts** | Local `whisper.cpp`, German, after the call. |
| **AI review** | Structured: who you reached, gatekeeper, direct line, email, what they care about, objections and your answers, buying signals, what you did well, what to fix (each tied to a tip by name), a decision (`callback`, `email`, `meeting`, `not_interested`, `do_not_call`), an email draft that is never sent. |
| **Meetings** | A [Cal.com](https://cal.com) slot is held at review time. The invite goes out only when you tap it. |
| **Coaching** | Briefing (the day's fix, your own reminders, tips for the gatekeeper, opener and objection stages), role-play with a voice, and a replay of your worst moment against the real transcript. |
| **Report** | Per ICP, time of day, role, opener, industry, city, size and line dialed. Objections heard, weak spots, a flag when the pick-up rate collapses, and your down-tone rate measured from pitch (no AI). |
| **Import** | A call-list CSV (`;`, `,` or tab). ICPs are saved filters over it. |
| **Resilience** | The session is saved after every step and resumes after a crash. Daily database backups (14 kept). Failed AI jobs retry after 1, 5 and 30 minutes. |

> [!NOTE]
> **Language.** The interface is English. Everything said to or about a prospect is German: call cards, the spoken briefing, role-play, review text, email drafts. Your sales tips can stay in English; German output carries their meaning, not their words.

## Quick start in 60 seconds

The commands take about a minute once the [prerequisites](#prerequisites) are in place.

```powershell
git clone https://github.com/heman-B/powerhour.git
cd powerhour
npm ci
Copy-Item .env.example .env
npm start
```

Then open <http://127.0.0.1:4310/> in **Microsoft Edge**. `npm start` builds the browser bundle and starts the server, which listens on `127.0.0.1` only.

> [!TIP]
> Not sure which number is yours? Run `adb shell dumpsys isub` and look for your SIM's `carrierId`, then set `callSimCarrierId` in `powerhour.config.json`. If it is wrong, the start check lists the IDs it found.

### Prerequisites

| You need | Why |
|---|---|
| Windows 11 with **Phone Link**, linked to an Android phone | places the call and brings its sound to the laptop |
| `adb` (Android platform-tools), USB debugging on, **one** phone plugged in | call state, hang-up, keypad, call log |
| A SIM that can call, set as the phone's default call SIM | the only SIM a session may dial from |
| `whisper.cpp` (`whisper-cli`, `whisper-server`) and a model such as `ggml-large-v3-turbo.bin` | local German transcripts and local speech input |
| **Claude Code CLI**, installed and signed in | every AI job runs as `claude -p` |
| Node.js **24.12 or newer** | runs the TypeScript server directly |
| A wired headset | keeps the other side out of your recording |
| Microsoft Edge | the German voices and the audio share |

By default the config looks for `.tools/platform-tools/adb.exe` and `.tools/whisper/` inside the project folder (git-ignored). Put the binaries there, or point the paths in `powerhour.config.json` anywhere else.

> [!IMPORTANT]
> The shipped `knowledge/`, `founder.md`, `briefing.md` and ICP library are **invented samples** ("Muster Route GmbH"). Replace every line with your own facts before you call anyone.

All sample phone numbers are from the Bundesnetzagentur ranges reserved for film and TV, so they never ring a real person ([source](https://www.bundesnetzagentur.de/DE/Fachthemen/Telekommunikation/Nummerierung/DramaNumbers/artikel.html)).

## Configuration

**Environment** (`.env`, loaded by `npm start`; never commit it):

| Variable | Needed for | Effect |
|---|---|---|
| `CALCOM_API_KEY` | meeting invites | Empty is fine: the invite button then says no key is set. |
| `EVAL_MODEL` | live evals only | Run an eval on this model id instead of the job's configured one. |
| `EVAL_TIPS` | live evals only | `real` gives the eval cases your knowledge folder's tips. |

There is no AI key. Powerhour runs the `claude` CLI you are signed in with.

**Files you edit:**

| File | What it is |
|---|---|
| `powerhour.config.json` | model per job (`review`, `brief`, `prep`, `fix`, `worst`, `roleplay`), paths to `adb` and `whisper`, `callSimCarrierId`, `speechIn` (`edge` or `whisper`), the voice, the knowledge folder, and which CSV header means which field. Unknown or missing keys stop the start with a clear message. |
| `founder.md` | Who you are and what you sell. Passed to every AI job as plain facts, not a script. |
| `briefing.md` | Your own reminders, one per line starting with `- `. Shown first in the briefing. |
| `examples/knowledge/*.md` | Your sales tips. A tip is a `###` heading ending in ` — 3.5/5`, with a `Tags` line (`phone`, `meeting`, `email`). Score 2.5 or more is shown. Read on every call, so edits apply without a restart. |
| `examples/icp-library.md` | What you offer per ideal customer profile, read when a firm's card is written. |

Your data lives in `data/` (database, audio, backups, log), which is git-ignored.

<details>
<summary><b>Architecture</b></summary>

<br>

- **One process, built-ins first.** Node runs the TypeScript directly (`node src/server/main.ts`). `node:http` serves the API and the bundle, `node:sqlite` stores everything. The browser UI is React 19, bundled by esbuild. React (with `react-dom`) is the only runtime dependency.
- **The session is a pure state machine.** `next(state, event)` returns the new state plus a list of effects (dial, hang up, record, start a timer). The runner performs the effects and saves the state after every step, which is what makes crash recovery possible.
- **Rules are functions.** Who is next, what an outcome does to a number, calling hours and holidays: no clock, no database inside, tested directly.
- **AI jobs are one-shot `claude -p` calls** with a JSON schema and a code check on the answer. A failed check throws; the job queue retries. Role-play is one long-lived `claude` process per role-play.
- **The job queue** runs one job at a time: transcribe, review, prep, brief, fix, worst. A job stuck in `running` after a restart is requeued.
- **The phone layer** is a single file. `adb` reads `dumpsys` output (parsers are tested against captured dumps); a small PowerShell script drives Phone Link through UI Automation.

```
src/
  server/   state machine, rules, phone, audio, jobs, AI prompts and checks, Cal.com, SQLite
  web/      React screens (start, briefing, practice, call, review, report) and the mic capture
  shared/   types and the WAV format, imported by both sides
examples/   sample knowledge folder and ICP library
```

</details>

<details id="data-and-privacy">
<summary><b>Data and privacy</b></summary>

<br>

**Stays on your machine:** the database, every recording, the transcripts, your knowledge folder, `founder.md`. Transcription runs locally. The server binds to `127.0.0.1`.

**What recording does:** the browser captures your microphone, 16-bit PCM, in chunks. The other side is captured only when you ticked *Both-side recording possible today* on the start screen **and** press *They agreed* during that call; it needs Edge's system-audio share.

**What leaves the machine:**

| To | What | When |
|---|---|---|
| Anthropic, through your `claude` CLI | transcript text, firm facts, your `founder.md`, tip text | review, prep, brief, fix, worst, role-play, coaching |
| Cal.com | a slot hold (event type and time) at review; the invitee's name and email | the hold when a review decides on a meeting; the booking only when you tap the invite |
| Microsoft (Edge online voices) | the text being spoken in the briefing and role-play | when you press *Listen* or practice |
| Microsoft (Edge speech input) | your voice during role-play practice | only with `"speechIn": "edge"`; set `"whisper"` to keep it local |

Call audio itself goes through your phone and Phone Link, as it would for any call you place from the laptop.

**Defaults to check before your first session:**

- **Practice speech input sends audio to Microsoft.** The shipped `powerhour.config.json` has `"speechIn": "edge"`, so in role-play practice your voice is recognized by Microsoft's online speech service through Edge. To keep practice audio on your machine, set `"speechIn": "whisper"` (local `whisper.cpp`, paths in the same file). With `"edge"`, a failing Edge recognizer falls back to local whisper.
- **Public holidays default to Saxony (Germany).** `holidays()` in `src/server/days.ts` lists the national holidays plus Reformationstag (31 Oct) and Buß- und Bettag, and drives which days count as business days. There is no config key: edit that function for your federal state, and update the tests that pin those dates (`src/server/days.test.ts`, `src/server/rules.test.ts`).
- **Recording both sides exists but is off by default.** The start screen's *Both-side recording possible today* box is unticked, and even when ticked the other side is recorded only after you press *They agreed* in that call. Get the other party's consent first; Powerhour cannot do that for you (see [Responsible use](#responsible-use)).

</details>

<details>
<summary><b>FAQ</b></summary>

<br>

**Does it need an Anthropic API key?** No. It runs the `claude` CLI you are signed in with and removes `ANTHROPIC_*` variables from the child process so the CLI stays on your login. Check that your plan's terms cover this kind of use.

**Which models?** `claude-sonnet-5-5` for review and brief, `claude-haiku-5-5` for prep, fix, worst and role-play. Change them per job in `powerhour.config.json`.

**Will it call without me?** No. You start the session, read the briefing, and press Enter to start the hour. From then on it dials the next firm after each call until the hour is up. `P` pauses; the clock stops while paused.

**Mac, Linux or iPhone?** No. It needs Windows Phone Link and Android `adb`.

**Other countries?** Not yet. Numbers must be `+49`, business days and holidays are German, and the AI jobs write German.

**Where do the call lists come from?** You import a CSV (company name and at least one phone column; headers are mapped in `csvColumns`). Powerhour does not source leads.

**The phone drops out mid-call?** The hour pauses, recordings written so far are kept, and the open call is closed from the phone's call log once it is back.

**How do I check the AI jobs?** Live evals exist for review, fix, worst, coach, prep and brief: `node src/server/ai.eval.run.ts <job> [repeats]`. They call the model, so they are not part of `npm test`.

</details>

## Responsible use

> [!WARNING]
> **You are responsible for complying with the law where you call and record.** That includes consent rules for B2B cold calls (in Germany, for example, the UWG rules on unsolicited calls) and rules on recording and storing calls and personal data (GDPR). Powerhour records only your side by default, honours "do not call", and keeps data local, but it cannot decide what is lawful for you. This is not legal advice. Ask a lawyer if you are unsure.

<details>
<summary><b>Auf Deutsch</b></summary>

<br>

**Powerhour** ist eine lokale Windows-App für Gründer, die kalt akquirieren. Sie öffnen sie, und sie wählt eine Stunde lang konzentriert Ihre deutsche B2B-Anrufliste, über Windows Phone Link und Ihr Android-Handy. Wen und wann, entscheidet eine Regel-Engine, nicht Sie.

- **Nur Ihr Mikrofon.** Aufgenommen wird standardmäßig nur Ihre Seite. Die Gegenseite nur, wenn Sie es für die Sitzung aktiviert haben und im Gespräch auf *They agreed* drücken.
- **Coaching drumherum:** Briefing vorher, Rollenspiel gegen die Einwände, die Sie wirklich gehört haben, danach eine KI-Auswertung mit einem Verbesserungssatz und dem schlechtesten Moment zum Nachspielen.
- **Nur Ihr Wissen.** Das Coaching nutzt ausschließlich Ihren eigenen Ordner mit Verkaufstipps. Die KI darf keine Fakten erfinden: Zitate, Tipp-Namen und Zahlen werden im Code geprüft.
- **Lokal.** Datenbank, Aufnahmen und Transkription bleiben auf Ihrem Rechner. Die KI-Aufrufe laufen über Ihre angemeldete Claude-Code-CLI, Termine über Cal.com nur auf Ihren Tipp.
- **Oberfläche auf Englisch**, alles zum Gesprächspartner auf Deutsch.

Rechtlich verantwortlich sind Sie selbst: Beachten Sie die Regeln zu Telefonwerbung im B2B-Bereich (UWG), zur Gesprächsaufzeichnung und zur DSGVO. Das ist keine Rechtsberatung.

</details>

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md); the gates are `npm ci`, `npm run build`, `npm test` and `npx tsc --noEmit`. Please read the [Code of Conduct](CODE_OF_CONDUCT.md), and report security problems privately as described in [SECURITY.md](SECURITY.md). Changes are listed in the [changelog](CHANGELOG.md).

## License

[MIT](LICENSE), Copyright (c) 2026 Heman Bonjaq and SATZ Systems.

## Star history

[![Star History Chart](https://api.star-history.com/svg?repos=heman-B/powerhour&type=Date)](https://star-history.com/#heman-B/powerhour&Date)

<br>

<p align="center">
  <a href="https://satzsystems.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/satz-lockup-light.svg">
      <img src="docs/assets/satz-lockup-dark.svg" alt="SATZ Systems" height="22">
    </picture>
  </a>
  <br>
  <sub><b>Built by <a href="https://github.com/heman-B">Heman Bonjaq</a> · A product by <a href="https://satzsystems.com">SATZ Systems</a></b></sub>
  <br>
  <sub>SATZ Systems builds AI into your teams' daily work, on your own data, systems and rules.</sub>
</p>
