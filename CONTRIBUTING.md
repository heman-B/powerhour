# Contributing to Powerhour

Thanks for helping. Powerhour is a deliberately small app: one user, one laptop, one country, one provider each. A change that keeps it small is easier to merge than one that adds a framework.

## Setup

You need Windows, Node.js 24.12 or newer, and Git. You do **not** need a phone, `adb`, `whisper.cpp` or a Claude login to build and test: the tests use fakes and captured phone dumps.

```powershell
git clone https://github.com/heman-B/powerhour.git
cd powerhour
npm ci
```

Run the app with `npm start` (see the [README](README.md#quick-start-in-60-seconds) for the prerequisites it needs).

## The gates

A pull request must pass all four, in this order:

```powershell
npm ci
npm run build
npm test
npx tsc --noEmit
```

`npm run check` is the same type check as `npx tsc --noEmit`. CI runs the four gates on `windows-latest` with Node 24.

## Pull request rules

- **One concern per PR.** A bug fix does not carry a refactor.
- **Tests for rules.** Anything that decides who is called, when, what is archived, or what is recorded is a pure function with a test next to it (`*.test.ts`).
- **Plain functions and data.** No new class where a function does it, no interface with one implementation, no option nobody sets.
- **A new dependency needs a reason** in the PR description. The runtime dependency list is React and `react-dom`; keep it that way unless there is no built-in alternative.
- **Edge input is checked.** Anything that arrives from the browser, a CSV, the phone or the model is validated where it enters.
- **Comments say why**, not what. No history in comments.
- **No personal data.** Never commit a `.env`, a call list, a recording, a transcript, or a real phone number. Use invented firms (`*.example`) in fixtures.
- **AI prompts:** a change to what a model sees needs a case in the eval suite (`src/server/ai-jobs.eval.ts`). Live evals call a model, so run them on your own login and say what you ran.
- **Sales rules are the user's.** The prompts follow the user's knowledge folder; do not hard-code sales advice into a prompt.

## Commit messages

Imperative, subject under 50 characters, body only when the why is not obvious: `Refuse premium numbers in the dial check`.

## Reporting bugs and ideas

Use the issue forms. Redact phone numbers and names from any log you paste. For security problems, do not open an issue: see [SECURITY.md](SECURITY.md).

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE) and that you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
