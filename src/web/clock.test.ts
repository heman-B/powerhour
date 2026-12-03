import assert from "node:assert/strict";
import { test } from "node:test";
import { formatClock } from "./clock.ts";

test("formatClock pads minutes and seconds", () => {
  assert.equal(formatClock(0), "00:00");
  assert.equal(formatClock(83_000), "01:23");
  assert.equal(formatClock(600_000), "10:00");
});

test("formatClock rounds down to the whole second", () => {
  assert.equal(formatClock(59_999), "00:59");
});

test("formatClock shows the full hour as 60:00", () => {
  assert.equal(formatClock(3_600_000), "60:00");
});

test("formatClock shows 00:00 for a negative time", () => {
  assert.equal(formatClock(-5_000), "00:00");
});
