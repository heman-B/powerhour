# Sample knowledge folder

SAMPLE: replace every line with your own tips.

Point `knowledge` in `powerhour.config.json` at your own folder of the same shape. Powerhour reads every `.md` file here on each call, so a new tip shows up without a restart.

A tip is a `###` heading that ends in ` — <score>/5`; its text runs to the next heading. It is shown on the phone when its `Tags` line holds `phone` and its score is at least 2.5 (`meeting` feeds the meeting brief, `email` the email draft).

Powerhour reads six files: `gatekeeper.md` (reception), `openers.md` (first words), `cold-calls.md` and `objections.md` (the rest of the call), `discovery.md` (meeting tips) and `email-writing.md` (email tips). The tips here are short, invented examples.

`openers.md` carries a `- **Field:**` line per tip: the Report screen's "write" button replaces it with the opener test result.
