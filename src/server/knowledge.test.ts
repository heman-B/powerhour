import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tip } from "../shared/types.ts";
import { MIN_TIP_SCORE, isEligible, parseTips, readMeetingTips, readTips, setFieldLine, setResultsRow, writeFieldLine, writeResultsRow } from "./knowledge.ts";

const TIPS_FOLDER = join(import.meta.dirname, "fixtures", "tips"); // a synthetic sample knowledge folder

const fixtureFile = (name: string): string => readFileSync(join(TIPS_FOLDER, name), "utf8");

// One item the way the real files write it, with the score and the Tags line as the knobs.
const item = (heading: string, tags: string): string =>
  `### ${heading}\n- **Source:** S1 Someone, T1\n- **Rating basis:** appeal 3\n- **Tags:** ${tags}\n- **How it works:** Ask first.\n- **Exact words:** "Hallo"\n- **Field:** untested\n`;

describe("parseTips on the sample folder", () => {
  it("finds the headings the sample folder counts: cold-calls 7, gatekeeper 7, openers 7, objections 9", () => {
    const counts = Object.fromEntries(["cold-calls.md", "gatekeeper.md", "openers.md", "objections.md"].map((file) => [file, parseTips(file, fixtureFile(file)).length]));
    assert.deepEqual(counts, { "cold-calls.md": 7, "gatekeeper.md": 7, "openers.md": 7, "objections.md": 9 });
  });

  it("reads the name, score and the item's lines of the hypothesis opener", () => {
    const tip = parseTips("openers.md", fixtureFile("openers.md")).find((candidate) => candidate.name.startsWith("Hypothesis opener"));
    assert.ok(tip !== undefined);
    assert.equal(tip.file, "openers.md");
    assert.equal(tip.score, 3.9);
    assert.match(tip.text, /^- \*\*Source:\*\*/);
    assert.match(tip.text, /- \*\*Tags:\*\* phone · /);
    assert.match(tip.text, /- \*\*Field:\*\* untested$/);
    assert.ok(!tip.text.includes("###"), "the next item starts a new tip");
  });

  it("keeps a name that itself contains the dash: the score is the last one", () => {
    const names = parseTips("openers.md", fixtureFile("openers.md")).map((tip) => tip.name);
    assert.ok(names.includes('Name, pause, then "I am calling to book a short meeting." — read the mood, then pitch or talk'));
  });

  it("does not take the README's format line as a tip", () => {
    assert.deepEqual(parseTips("README.md", fixtureFile("README.md")), []);
  });

  it("parses the heading that carries a note after the score, and hides it for its 2.4", () => {
    const softening = parseTips("discovery.md", fixtureFile("discovery.md")).find((tip) => tip.name === "Cushion line before a direct question");
    assert.equal(softening?.score, 2.4);
    assert.equal(isEligible(softening as Tip), false);
  });
});

describe("tips: what the call may show", () => {
  const parsed = (markdown: string): Tip => {
    const [tip] = parseTips("test.md", markdown);
    assert.ok(tip !== undefined);
    return tip;
  };

  it("hides 2.4 and shows 2.5 (the cut-off)", () => {
    assert.equal(MIN_TIP_SCORE, 2.5);
    assert.equal(isEligible(parsed(item("Tip — 2.4/5", "phone · any"))), false);
    assert.equal(isEligible(parsed(item("Tip — 2.5/5", "phone · any"))), true);
    assert.equal(isEligible(parsed(item("Tip — 5/5", "phone · any"))), true);
  });

  it("hides a tip flagged as deception, in its tags or in its heading", () => {
    assert.equal(isEligible(parsed(item("Tip — 3.5/5", "phone · ⚠ deception (Claude's opinion)"))), false);
    assert.equal(isEligible(parsed(item("Tip ⚠ deception — 3.5/5", "phone · any"))), false);
  });

  it("needs phone as one of the tags, not a word inside another", () => {
    assert.equal(isEligible(parsed(item("Tip — 3.5/5", "email · LinkedIn"))), false);
    assert.equal(isEligible(parsed(item("Tip — 3.5/5", "any · outbound · dispatch teams (phone-heavy)"))), false);
    assert.equal(isEligible(parsed(item("Tip — 3.5/5", "email · Phone · US B2B tech"))), true);
  });

  it("gives an item no Tags line is not eligible", () => {
    assert.equal(isEligible(parsed("### Tip — 3.5/5\n- **Source:** S1\n")), false);
  });

  it("ends an item at the next heading of any level, so a section note is not its text", () => {
    const tips = parseTips("t.md", `${item("One — 3.0/5", "phone")}\n## A section\n> Speaker: someone, phone\n\n${item("Two — 3.1/5", "phone")}`);
    assert.deepEqual(tips.map((tip) => tip.name), ["One", "Two"]);
    assert.ok(!(tips[0] as Tip).text.includes("Speaker"));
    assert.ok(!(tips[0] as Tip).text.includes("Two"));
  });

  it("reads every .md of the folder in name order, eligible tips only", () => {
    const tips = readTips(TIPS_FOLDER);
    assert.equal(tips.length, 43);
    assert.ok(tips.every((tip) => tip.score >= 2.5));
    const phoneFiles = tips.filter((tip) => ["cold-calls.md", "gatekeeper.md", "openers.md", "objections.md"].includes(tip.file));
    assert.equal(phoneFiles.length, 30); // 7 + 7 + 7 + 9: all four phone files' items are eligible
    assert.deepEqual([...new Set(tips.map((tip) => tip.file))], [...new Set(tips.map((tip) => tip.file))].sort());
    assert.ok(!tips.some((tip) => tip.text.includes("⚠ deception")));
  });

  it("ignores files that are not .md and reads a new tip the next time without a restart", async () => {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-tips-"));
    try {
      await writeFile(join(folder, "b.md"), item("Second — 3.0/5", "phone"));
      await writeFile(join(folder, "a.md"), item("First — 3.0/5", "phone"));
      await writeFile(join(folder, "c.ps1"), item("Script — 3.0/5", "phone"));
      assert.deepEqual(readTips(folder).map((tip) => tip.name), ["First", "Second"]);
      await writeFile(join(folder, "d.md"), item("Third — 3.0/5", "phone"));
      assert.deepEqual(readTips(folder).map((tip) => tip.name), ["First", "Second", "Third"]);
    } finally {
      await rm(folder, { recursive: true });
    }
  });

  it("fails loudly when the folder cannot be read", () => {
    assert.throws(() => readTips(join(TIPS_FOLDER, "nope")), /ENOENT/);
  });
});

describe("readMeetingTips: what the brief job may follow", () => {
  async function inFolder<T>(files: Record<string, string>, work: (folder: string) => T): Promise<T> {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-meeting-tips-"));
    try {
      for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
      return work(folder);
    } finally {
      await rm(folder, { recursive: true });
    }
  }
  const namesIn = (discovery: string): Promise<string[]> => inFolder({ "discovery.md": discovery }, (folder) => readMeetingTips(folder).map((tip) => tip.name));

  it("takes meeting as a whole tag, whatever else the tip is tagged", async () => {
    const markdown = [item("Whole — 3.5/5", "phone · meeting"), item("Only meeting — 3.5/5", "Meeting · enterprise"), item("Inside a word — 3.5/5", "phone · meeting-booking"), item("Other — 3.5/5", "email · LinkedIn")].join("\n");
    assert.deepEqual(await namesIn(markdown), ["Whole", "Only meeting"]);
  });

  it("hides 2.4 and shows 2.5, and hides a tip flagged as deception", async () => {
    const markdown = [
      item("Low — 2.4/5", "meeting"), item("Cut-off — 2.5/5", "meeting"), item("Flagged in its tags — 3.5/5", "meeting · ⚠ deception (Claude's opinion)"),
      item("Flagged in its heading ⚠ deception — 3.5/5", "meeting"),
    ].join("\n");
    assert.deepEqual(await namesIn(markdown), ["Cut-off"]);
  });

  it("leaves out a phone-only tip, and every file but discovery.md", async () => {
    await inFolder({ "discovery.md": item("Phone only — 3.5/5", "phone"), "meeting-booking.md": item("Other file — 3.5/5", "meeting") }, (folder) => {
      assert.deepEqual(readMeetingTips(folder), []);
    });
  });

  it("fails loudly when discovery.md is missing", async () => {
    await inFolder({ "openers.md": item("Opener — 3.5/5", "phone") }, (folder) => {
      assert.throws(() => readMeetingTips(folder), /ENOENT/);
    });
  });

  it("on the sample folder: the 6 eligible meeting tips of discovery.md, all of them as tagged; readTips still gives the phone ones only", () => {
    const meeting = readMeetingTips(TIPS_FOLDER);
    assert.equal(meeting.length, 6);
    assert.ok(meeting.every((tip) => tip.file === "discovery.md" && tip.score >= MIN_TIP_SCORE && /\*\*Tags:\*\*.*\bmeeting\b/.test(tip.text)));
    assert.ok(meeting.some((tip) => tip.name.startsWith("Meeting opener: restate")), "a meeting-only tip");
    assert.ok(!meeting.some((tip) => tip.name === "Cushion line before a direct question"), "2.4");
    const phone = readTips(TIPS_FOLDER);
    assert.equal(phone.length, 43);
    assert.ok(!phone.some((tip) => tip.name.startsWith("Meeting opener: restate")), "a meeting-only tip is no phone tip");
  });
});

describe("the Field line the write button replaces", () => {
  const TWO = `${item("Opener A — 3.5/5", "phone")}\n${item("Opener B — 3.1/5", "phone")}`;
  const FIELD = "- **Field:** untested";

  it("replaces the one Field line of the tip with that name, and no other byte", () => {
    const after = setFieldLine(TWO, "Opener A", "3 answered, 1 past 30 s (33%), 2026-12-01 to 12-07 (powerhour)");
    assert.equal(after, TWO.replace(FIELD, "- **Field:** 3 answered, 1 past 30 s (33%), 2026-12-01 to 12-07 (powerhour)")); // the first one: Opener A's
  });

  it("changes exactly one line of the sample openers.md, and the tip is still a tip afterwards", () => {
    const real = fixtureFile("openers.md");
    const name = parseTips("openers.md", real).find((tip) => tip.name.startsWith("Hypothesis opener"))?.name as string;
    const after = setFieldLine(real, name, "12 answered, 7 past 30 s (58%), 2026-12-01 to 12-07 (powerhour)") as string;
    const before = real.split("\n");
    const changed = after.split("\n").flatMap((line, index) => (line === before[index] ? [] : [line]));
    assert.deepEqual(changed, ["- **Field:** 12 answered, 7 past 30 s (58%), 2026-12-01 to 12-07 (powerhour)"]);
    assert.equal(after.split("\n").length, before.length);
    const again = parseTips("openers.md", after).find((tip) => tip.name === name);
    assert.match(again?.text ?? "", /- \*\*Field:\*\* 12 answered/);
  });

  it("finds a tip whose own name contains the dash", () => {
    const real = fixtureFile("openers.md");
    const name = parseTips("openers.md", real).map((tip) => tip.name).find((candidate) => candidate.includes(" — read the mood")) as string;
    assert.notEqual(setFieldLine(real, name, "x"), null);
  });

  it("answers null when no heading has that name, and when the name is only part of one", () => {
    assert.equal(setFieldLine(TWO, "Opener C", "x"), null);
    assert.equal(setFieldLine(TWO, "Opener", "x"), null);
    assert.equal(setFieldLine(TWO, "Opener A — 3.5/5", "x"), null);
  });

  it("answers null when the name is the heading of two tips, so nothing is guessed", () => {
    assert.equal(setFieldLine(`${TWO}\n${item("Opener A — 2.0/5", "phone")}`, "Opener A", "x"), null);
  });

  it("answers null when the tip has no Field line, and does not take the next tip's", () => {
    const withoutField = "### Opener A — 3.5/5\n- **Tags:** phone\n\n### Opener B — 3.1/5\n- **Field:** untested\n";
    assert.equal(setFieldLine(withoutField, "Opener A", "x"), null);
    assert.notEqual(setFieldLine(withoutField, "Opener B", "x"), null);
  });

  it("answers null when the tip has two Field lines", () => {
    assert.equal(setFieldLine(`${item("Opener A — 3.5/5", "phone")}- **Field:** tried once\n`, "Opener A", "x"), null);
  });

  it("does not read a Field line after a section heading as the tip's", () => {
    assert.equal(setFieldLine("### Opener A — 3.5/5\n- **Tags:** phone\n## Section\n- **Field:** untested\n", "Opener A", "x"), null);
  });

  it("keeps the line endings of the file", () => {
    const crlf = "### Opener A — 3.5/5\r\n- **Tags:** phone\r\n- **Field:** untested\r\n";
    assert.equal(setFieldLine(crlf, "Opener A", "x"), "### Opener A — 3.5/5\r\n- **Tags:** phone\r\n- **Field:** x\r\n");
  });
});

describe("the Results row the write button replaces", () => {
  const LIBRARY = [
    "# ICP Library", "", "## ICPs", "",
    "### ICP Handwerk: DE · Handwerk", "", "| Field | Value |", "|---|---|", "| Industry | Bau |", "| Results | Dials, conversations |", "",
    "### ICP Handwerk Nord: DE · Küste", "", "| Field | Value |", "|---|---|", "| Results | Dials, conversations |", "",
    "### ICP Steuerberater", "", "| Field | Value |", "|---|---|", "| Industry | Steuer |", "",
    "## Countries", "", "| Results | not an ICP's |", "",
  ].join("\n");

  it("replaces the Results row under the ICP's heading, the description after the colon allowed, and no other byte", () => {
    assert.equal(setResultsRow(LIBRARY, "Handwerk", "dials 4"), LIBRARY.replace("| Results | Dials, conversations |", "| Results | dials 4 |")); // the first one: Handwerk's
    assert.equal(setResultsRow(LIBRARY, "Handwerk Nord", "dials 4"), LIBRARY.replace(/(Nord[\s\S]*?)\| Results \| Dials, conversations \|/, "$1| Results | dials 4 |"));
  });

  it("does not take Handwerk for Handwerk Nord, nor the other way round", () => {
    const afterHandwerk = setResultsRow(LIBRARY, "Handwerk", "x") as string;
    assert.equal(afterHandwerk.split("\n").filter((line) => line === "| Results | Dials, conversations |").length, 1); // Nord's row is untouched
  });

  it("answers null for an ICP that is not there", () => {
    assert.equal(setResultsRow(LIBRARY, "Maler", "x"), null);
    assert.equal(setResultsRow(LIBRARY, "", "x"), null);
  });

  it("answers null for an ICP without a Results row, and does not run on into the next section", () => {
    assert.equal(setResultsRow(LIBRARY, "Steuerberater", "x"), null); // the row after `## Countries` is not its
  });

  it("goes on past a heading below level 3", () => {
    const deep = "### ICP Handwerk\n#### Personas\n| Results | old |\n";
    assert.equal(setResultsRow(deep, "Handwerk", "new"), "### ICP Handwerk\n#### Personas\n| Results | new |\n");
  });

  it("answers null for two headings of the ICP, and for two Results rows", () => {
    assert.equal(setResultsRow(`${LIBRARY}\n### ICP Handwerk\n| Results | y |\n`, "Handwerk", "x"), null);
    assert.equal(setResultsRow("### ICP Handwerk\n| Results | a |\n| Results | b |\n", "Handwerk", "x"), null);
  });

  it("keeps the line endings of the file", () => {
    assert.equal(setResultsRow("### ICP A\r\n| Results | old |\r\n", "A", "new"), "### ICP A\r\n| Results | new |\r\n");
  });
});

describe("writing the file", () => {
  async function inFolder(run: (folder: string) => Promise<void>): Promise<void> {
    const folder = await mkdtemp(join(tmpdir(), "powerhour-write-"));
    try {
      await run(folder);
    } finally {
      await rm(folder, { recursive: true });
    }
  }

  it("rewrites the temp copy when the line is found, and keeps a leading BOM", async () => {
    await inFolder(async (folder) => {
      const file = join(folder, "openers.md");
      await writeFile(file, `﻿# Openers\n${item("Opener A — 3.5/5", "phone")}`);
      assert.equal(writeFieldLine(file, "Opener A", "done"), "written");
      assert.equal(await readFile(file, "utf8"), `﻿# Openers\n${item("Opener A — 3.5/5", "phone").replace("untested", "done")}`);
    });
  });

  it("leaves the file byte for byte when the heading is missing, or the line is there twice", async () => {
    await inFolder(async (folder) => {
      const openers = join(folder, "openers.md");
      const library = join(folder, "icp-library.md");
      await writeFile(openers, item("Opener A — 3.5/5", "phone"));
      await writeFile(library, "### ICP A\n| Results | a |\n| Results | b |\n");
      const before = [await readFile(openers), await readFile(library)];
      assert.equal(writeFieldLine(openers, "Opener Z", "x"), "notFound");
      assert.equal(writeResultsRow(library, "A", "x"), "notFound"); // two rows
      assert.equal(writeResultsRow(library, "B", "x"), "notFound"); // no heading
      assert.deepEqual([await readFile(openers), await readFile(library)], before);
    });
  });

  it("answers notFound for a file that is not there, and writes none", async () => {
    await inFolder(async (folder) => {
      assert.equal(writeFieldLine(join(folder, "gone.md"), "A", "x"), "notFound");
      assert.equal(writeResultsRow(join(folder, "gone.md"), "A", "x"), "notFound");
      await assert.rejects(readFile(join(folder, "gone.md")), /ENOENT/);
    });
  });

  it("fails loudly when the path is a folder, not a missing file", async () => {
    await inFolder(async (folder) => {
      assert.throws(() => writeFieldLine(folder, "A", "x"), /EISDIR/);
    });
  });
});
