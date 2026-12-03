import assert from "node:assert/strict";
import { test } from "node:test";
import { accepted, digitsFor } from "./key-feedback.ts";
import type { KeyFeedback } from "./key-feedback.ts";

const NONE: KeyFeedback = { pressed: null, digits: { callId: null, sent: "" } };

test("each accepted key gets a new seq, so pressing the same key again flashes again", () => {
  const once = accepted(NONE, { key: "mute" }, 1);
  const twice = accepted(once, { key: "mute" }, 1);
  assert.deepEqual(once.pressed, { key: "mute", seq: 1 });
  assert.deepEqual(twice.pressed, { key: "mute", seq: 2 });
});

test("digits add up on one call and start over on the next", () => {
  let feedback = accepted(NONE, { key: "digit", value: "1" }, 7);
  feedback = accepted(feedback, { key: "hangup" }, 7);
  feedback = accepted(feedback, { key: "digit", value: "#" }, 7);
  assert.equal(digitsFor(feedback, 7), "1#");
  feedback = accepted(feedback, { key: "digit", value: "2" }, 8);
  assert.equal(digitsFor(feedback, 8), "2");
  assert.equal(digitsFor(feedback, 7), "");
});
