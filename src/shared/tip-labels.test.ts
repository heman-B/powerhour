import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { BRIEFING_LEFT_OUT, CALL_FILES } from "../server/briefing.ts";
import { readMeetingTips, readTips } from "../server/knowledge.ts";
import { TIP_GERMAN, tipBrief, tipLabel, tipWords } from "./tip-labels.ts";

const TIPS_FOLDER = join(import.meta.dirname, "..", "server", "fixtures", "tips"); // a synthetic sample knowledge folder

const shown = [...readTips(TIPS_FOLDER), ...readMeetingTips(TIPS_FOLDER)];

test("every label is keyed by a real tip heading: a typo would show the English heading", () => {
  const names = new Set(shown.map((tip) => tip.name));
  assert.deepEqual(Object.keys(TIP_GERMAN).filter((key) => !names.has(key)), []);
});

test("every phone and meeting tip of the folder copy has a German label", () => {
  assert.deepEqual(shown.map((tip) => tip.name).filter((name) => TIP_GERMAN[name] === undefined), []);
});

test("German words exist for openers.md tips only", () => {
  const openers = new Set(shown.filter((tip) => tip.file === "openers.md").map((tip) => tip.name));
  assert.deepEqual(Object.entries(TIP_GERMAN).filter(([name, german]) => german.words !== undefined && !openers.has(name)), []);
});

test("every call-file tip the briefing can show has a German brief, each line at most 120 characters", () => {
  const showable = shown.filter((tip) => CALL_FILES.includes(tip.file) && !BRIEFING_LEFT_OUT.includes(tip.name));
  assert.ok(showable.length > 0);
  assert.deepEqual(showable.map((tip) => tip.name).filter((name) => tipBrief(name) === null), []);
  for (const tip of showable) {
    const brief = tipBrief(tip.name);
    assert.ok((brief?.how.length ?? 0) > 0 && (brief?.how.length ?? 0) <= 120, `how of "${tip.name}": ${brief?.how.length}`);
    assert.ok((brief?.say.length ?? 0) > 0 && (brief?.say.length ?? 0) <= 120, `say of "${tip.name}": ${brief?.say.length}`);
  }
});

test("a tip without a brief gives null, never an English line", () => {
  assert.equal(tipBrief("Some new tip"), null);
  assert.equal(tipBrief("Let a poor fit go early"), null);
});

test("an unknown heading shows as it is and has no German words", () => {
  assert.equal(tipLabel("Some new tip"), "Some new tip");
  assert.equal(tipWords("Some new tip"), null);
  assert.equal(tipLabel("Let a poor fit go early"), "Aktiv aussortieren");
});
