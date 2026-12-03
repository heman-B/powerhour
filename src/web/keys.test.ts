import assert from "node:assert/strict";
import { test } from "node:test";
import type { Screen } from "../shared/types.ts";
import { keyAction, keyEventLike, pauseBody } from "./keys.ts";
import type { KeyEventLike } from "./keys.ts";

function press(key: string, overrides: Partial<KeyEventLike> = {}): KeyEventLike {
  return { key, ctrlKey: false, metaKey: false, altKey: false, repeat: false, target: null, ...overrides };
}

const SCREENS: Screen[] = [
  "start",
  "checking",
  "briefing",
  "practice",
  "ready",
  "picking",
  "preview",
  "ringing",
  "talking",
  "gap",
  "paused",
  "over",
  "review",
];

test("keyAction maps H M V A on a talking call to hangup, mute, voicemail, agreed", () => {
  assert.deepEqual(keyAction(press("h"), "talking"), { key: "hangup" });
  assert.deepEqual(keyAction(press("m"), "talking"), { key: "mute" });
  assert.deepEqual(keyAction(press("v"), "talking"), { key: "voicemail" });
  assert.deepEqual(keyAction(press("a"), "talking"), { key: "agreed" });
});

test("keyAction maps R to resume while paused", () => {
  assert.deepEqual(keyAction(press("r"), "paused"), { key: "resume" });
});

test("keyAction accepts capital letters", () => {
  assert.deepEqual(keyAction(press("H"), "talking"), { key: "hangup" });
});

test("keyAction sends 0-9, * and # as digits while talking", () => {
  for (const digit of ["0", "1", "5", "9", "*", "#"]) {
    assert.deepEqual(keyAction(press(digit), "talking"), { key: "digit", value: digit });
  }
});

test("keyAction ignores digit keys on every screen except talking", () => {
  for (const screen of SCREENS.filter((name) => name !== "talking")) {
    assert.equal(keyAction(press("5"), screen), null, screen);
    assert.equal(keyAction(press("#"), screen), null, screen);
  }
});

test("keyAction opens the reason field for P on preview, ringing, talking and gap", () => {
  for (const screen of ["preview", "ringing", "talking", "gap"] as const) {
    assert.equal(keyAction(press("p"), screen), "askPause", screen);
  }
});

test("keyAction ignores P where a pause makes no sense", () => {
  for (const screen of ["start", "checking", "briefing", "practice", "ready", "picking", "paused", "over"] as const) {
    assert.equal(keyAction(press("p"), screen), null, screen);
  }
});

test("keyAction ignores every key while a text field has focus, the reason field included", () => {
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
    assert.equal(keyAction(press("h", { target: { tagName } }), "talking"), null, tagName);
    assert.equal(keyAction(press("p", { target: { tagName } }), "gap"), null, tagName);
  }
  assert.equal(keyAction(press("h", { target: { tagName: "DIV", isContentEditable: true } }), "talking"), null);
});

test("keyAction acts when focus is on a non-text element", () => {
  assert.deepEqual(keyAction(press("h", { target: { tagName: "BUTTON" } }), "talking"), { key: "hangup" });
});

test("keyAction ignores browser shortcuts and key auto-repeat", () => {
  assert.equal(keyAction(press("r", { ctrlKey: true }), "paused"), null);
  assert.equal(keyAction(press("r", { metaKey: true }), "paused"), null);
  assert.equal(keyAction(press("h", { altKey: true }), "talking"), null);
  assert.equal(keyAction(press("h", { repeat: true }), "talking"), null);
});

test("keyAction ignores letters on screens that do not use them", () => {
  assert.equal(keyAction(press("h"), "gap"), null);
  assert.equal(keyAction(press("h"), "start"), null);
  assert.equal(keyAction(press("m"), "ringing"), null);
  assert.equal(keyAction(press("r"), "talking"), null);
  assert.equal(keyAction(press("Enter"), "talking"), null);
  assert.equal(keyAction(press("F5"), "talking"), null);
});

test("keyAction sends next for Enter on briefing, ready and over", () => {
  for (const screen of ["briefing", "ready", "over"] as const) {
    assert.deepEqual(keyAction(press("Enter"), screen), { key: "next" }, screen);
  }
});

test("keyAction sends back for Escape on ready only", () => {
  assert.deepEqual(keyAction(press("Escape"), "ready"), { key: "back" });
  for (const screen of ["briefing", "practice", "preview", "ringing", "talking", "gap", "paused", "over"] as const) {
    assert.equal(keyAction(press("Escape"), screen), null, screen);
  }
});

test("keyAction on the preview: Enter and E dial now (next), H sends nothing since no call is up", () => {
  assert.deepEqual(keyAction(press("Enter"), "preview"), { key: "next" });
  assert.deepEqual(keyAction(press("e"), "preview"), { key: "next" });
  assert.deepEqual(keyAction(press("E"), "preview"), { key: "next" });
  assert.equal(keyAction(press("h"), "preview"), null);
});

test("keyAction sends next for E and for Enter on practice", () => {
  assert.deepEqual(keyAction(press("e"), "practice"), { key: "next" });
  assert.deepEqual(keyAction(press("E"), "practice"), { key: "next" });
  assert.deepEqual(keyAction(press("Enter"), "practice"), { key: "next" });
});

test("keyAction maps L to listen and S to skipReading on the briefing, capitals too", () => {
  assert.equal(keyAction(press("l"), "briefing"), "listen");
  assert.equal(keyAction(press("L"), "briefing"), "listen");
  assert.equal(keyAction(press("s"), "briefing"), "skipReading");
  assert.equal(keyAction(press("S"), "briefing"), "skipReading");
});

test("keyAction ignores L and S on every screen except the briefing", () => {
  for (const screen of SCREENS.filter((name) => name !== "briefing")) {
    assert.equal(keyAction(press("l"), screen), null, screen);
    assert.equal(keyAction(press("s"), screen), null, screen);
  }
});

test("keyAction ignores L and S on the briefing while a text field has focus or a modifier is held", () => {
  assert.equal(keyAction(press("l", { target: { tagName: "INPUT" } }), "briefing"), null);
  assert.equal(keyAction(press("s", { ctrlKey: true }), "briefing"), null);
  assert.equal(keyAction(press("l", { repeat: true }), "briefing"), null);
});

test("keyAction sends nothing on picking, whatever is pressed", () => {
  for (const key of ["Enter", "e", "h", "p", "r", "5"]) {
    assert.equal(keyAction(press(key), "picking"), null, key);
  }
});

test("keyAction leaves Enter alone on start, checking and the call screens", () => {
  for (const screen of ["start", "checking", "ringing", "talking", "gap", "paused"] as const) {
    assert.equal(keyAction(press("Enter"), screen), null, screen);
  }
});

test("keyAction acts on no key on review, whose keys belong to Review.tsx", () => {
  for (const key of ["Enter", "c", "C", "n", "ArrowDown", "ArrowUp", "e", "h", "m", "v", "a", "p", "r", "5", "#"]) {
    assert.equal(keyAction(press(key), "review"), null, key);
  }
});

test("keyAction ignores E and the old call keys on the hour screens", () => {
  for (const screen of ["briefing", "ready", "over"] as const) {
    assert.equal(keyAction(press("e"), screen), null, screen);
    assert.equal(keyAction(press("h"), screen), null, screen);
    assert.equal(keyAction(press("r"), screen), null, screen);
  }
  assert.equal(keyAction(press("e"), "talking"), null);
  assert.equal(keyAction(press("e"), "ringing"), null);
});

test("keyAction sends no next while a text field has focus", () => {
  for (const tagName of ["INPUT", "TEXTAREA", "SELECT"]) {
    for (const screen of ["briefing", "practice", "ready", "over"] as const) {
      assert.equal(keyAction(press("Enter", { target: { tagName } }), screen), null, `${tagName} ${screen}`);
    }
    assert.equal(keyAction(press("e", { target: { tagName } }), "practice"), null, tagName);
  }
});

test("keyAction leaves Enter to a focused button or link so next is not sent twice", () => {
  assert.equal(keyAction(press("Enter", { target: { tagName: "BUTTON" } }), "ready"), null);
  assert.equal(keyAction(press("Enter", { target: { tagName: "A" } }), "over"), null);
  assert.deepEqual(keyAction(press("e", { target: { tagName: "BUTTON" } }), "practice"), { key: "next" });
});

// Node has no DOM: a stand-in HTMLElement lets the element check run.
class FakeElement extends EventTarget {
  tagName = "INPUT";
}

test("keyEventLike copies the keys, passes an element as the target and turns any other target into null", () => {
  Object.defineProperty(globalThis, "HTMLElement", { value: FakeElement, configurable: true });
  try {
    const field = new FakeElement();
    const typed = { key: "x", ctrlKey: true, metaKey: false, altKey: true, repeat: true };
    assert.deepEqual(keyEventLike({ ...typed, target: field }), { ...typed, target: field });
    assert.equal(keyEventLike({ ...typed, target: new EventTarget() }).target, null);
    assert.equal(keyEventLike({ ...typed, target: null }).target, null);
  } finally {
    Reflect.deleteProperty(globalThis, "HTMLElement");
  }
});

test("pauseBody refuses an empty reason and trims a real one", () => {
  assert.equal(pauseBody(""), null);
  assert.equal(pauseBody(" "), null);
  assert.deepEqual(pauseBody(" lunch "), { key: "pause", value: "lunch" });
});
