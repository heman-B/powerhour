# Tips folder (synthetic test fixture)

Invented sample tips in the format Powerhour reads from its `knowledge` folder (`knowledge.ts`). Every `.md` file is scanned. A tip is a heading of three hashes whose text ends in a dash and a score out of five, for example "Name — 3.4/5"; its text runs to the next heading of any level. Under the heading come bullet lines: Source, Rating basis (not read by the code), Tags, How it works, Exact words, Field.

- A tip is shown on the phone when its Tags line has `phone` and its score is at least 2.5; `meeting` and `email` tags feed the brief and the email draft.
- A tip flagged as deception is never used.
- Lines that are not tip headings (like this file) are ignored.
- Everything in this folder is made up for the tests; no tip quotes a real person or a real source.
