import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Tip } from "../shared/types.ts";
import { fold, knownTip, outputCheck, tipBlock } from "./ai-check.ts";

const OPENER: Tip = {
  file: "openers.md",
  name: 'Hypothesis opener: "what I\'d guess about you"',
  score: 3.9,
  text: "- **Source:** (cut)\n- **Tags:** phone\n- **How it works:** Open with the pain you know.\n- **Exact words:** \"Tell me if that's irrelevant.\"",
};
const CLOSE: Tip = { file: "cold-calls.md", name: "Close: recap", score: 3, text: "- **How it works:** Recap what you heard." };

describe("fold", () => {
  it("ignores case, runs of spaces and quote marks", () => {
    assert.equal(fold("  Wir   HABEN „genug“ 'Aufträge' ‚x‘ ’y’ \"z\" «q» "), "wir haben genug aufträge x y z q");
  });

  it("makes two spellings of the same quote equal", () => {
    assert.equal(fold("Okay,\n dann „nicht“ weiter"), fold("okay, dann nicht   weiter"));
  });
});

describe("knownTip", () => {
  const tips = [OPENER, CLOSE];

  it("returns the exact name when it is one of the tips", () => {
    assert.equal(knownTip(tips, "Close: recap"), "Close: recap");
  });

  it("returns the tip's own spelling for another case or other quote marks", () => {
    assert.equal(knownTip(tips, "CLOSE:  RECAP"), "Close: recap");
    assert.equal(knownTip(tips, "Hypothesis opener: what I’d guess about you"), OPENER.name);
  });

  it("returns null for a name that is not in the list", () => {
    assert.equal(knownTip(tips, "Unlisted tip"), null);
  });

  it("returns the tip when only the part after the colon is reworded and one tip has that head", () => {
    assert.equal(knownTip(tips, "Close: sum up what they said, then ask for a date"), "Close: recap");
    assert.equal(knownTip(tips, "close"), "Close: recap");
  });

  it("returns null when two tips share the head before the colon", () => {
    const twoCloses = [...tips, { ...CLOSE, file: "email-writing.md", name: "Close: invite interest, skip the booking link" }];
    assert.equal(knownTip(twoCloses, "Close: something else"), null);
    assert.equal(knownTip(twoCloses, "Close: recap"), "Close: recap");
  });

  it("returns null for null", () => {
    assert.equal(knownTip(tips, null), null);
  });
});

describe("tipBlock", () => {
  it("keeps only the How it works and Exact words lines under the heading and the score line", () => {
    const block = tipBlock([OPENER], 500);
    assert.equal(
      block,
      `<tips>\n### ${OPENER.name}\n(openers.md, score 3.9/5)\n- **How it works:** Open with the pain you know.\n- **Exact words:** "Tell me if that's irrelevant."\n</tips>`,
    );
    assert.doesNotMatch(block, /Source|Tags/);
  });

  it("cuts each kept line at chars with an ellipsis and leaves a short line whole", () => {
    const tip: Tip = { file: "f.md", name: "T", score: 4, text: "- **How it works:** 0123456789ABCDEF\n- **Exact words:** short" };
    const lines = tipBlock([tip], 25).split("\n");
    assert.equal(lines[3], "- **How it works:** 01234 …");
    assert.equal(lines[4], "- **Exact words:** short");
  });

  it("keeps a line of exactly chars long without a cut", () => {
    const line = "- **How it works:** abcde";
    const tip: Tip = { file: "f.md", name: "T", score: 4, text: line };
    assert.equal(tipBlock([tip], line.length).split("\n")[3], line);
  });

  it("separates several tips with a blank line", () => {
    assert.match(tipBlock([OPENER, CLOSE], 500), /irrelevant\."\n\n### Close: recap\n\(cold-calls\.md, score 3\/5\)\n- \*\*How it works:\*\* Recap/);
  });

  it("says (none) for an empty list", () => {
    assert.equal(tipBlock([], 300), "<tips>\n(none)\n</tips>");
  });
});

describe("outputCheck", () => {
  it("starts every error with the job name and ' output: '", () => {
    const { str, list, object, strOrNull, objects, fail } = outputCheck("x");
    for (const run of [() => str("", "a"), () => list("no", "a"), () => object(null, "a"), () => strOrNull(3, "a"), () => objects([1], "a"), () => fail("why")]) {
      assert.throws(run, /^Error: x output: /);
    }
  });
});
