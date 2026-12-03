import type { Digit, KeyBody, Screen } from "../shared/types.ts";

// The parts of a DOM KeyboardEvent the rules read, so tests need no browser.
export interface KeyEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  target: { tagName?: string; isContentEditable?: boolean } | null;
}

// The window's keydown event as the rules read it; a target that is no element (the window itself) counts as none.
export function keyEventLike(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "repeat" | "target">): KeyEventLike {
  return {
    key: event.key,
    ctrlKey: event.ctrlKey,
    metaKey: event.metaKey,
    altKey: event.altKey,
    repeat: event.repeat,
    target: event.target instanceof HTMLElement ? event.target : null,
  };
}

// P does not send anything itself: it opens the reason field, and pauseBody() builds the request.
// L and S are the briefing's reading aloud: the browser acts on them, the server never hears of them.
export type ReadingAction = "listen" | "skipReading";
export type KeyAction = KeyBody | "askPause" | ReadingAction;

// Which keys act on which screen, as lower-case `event.key` values; digits only while talking.
// Pause also works in the gap: the server flags it and pauses after the gap.
// Start has no key here: its Enter is the form's own submit (Start.tsx).
const KEYS_ON_SCREEN: Record<Screen, readonly string[]> = {
  start: [],
  checking: [],
  briefing: ["enter", "l", "s"],
  practice: ["e", "enter"],
  ready: ["enter", "escape"],
  picking: [],
  preview: ["enter", "e", "p"], // Enter dials at once; no call is up yet, so no hang-up
  ringing: ["h", "p"],
  talking: [..."hmvap0123456789*#"],
  gap: ["p"],
  paused: ["r"],
  over: ["enter"],
  review: [], // Review.tsx owns its keys (build 3b)
  inbound: [], // answered in Phone Link's pop-up
};

const DIGITS: readonly string[] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "#"];

function isDigit(key: string): key is Digit {
  return DIGITS.includes(key);
}

export function isTextField(target: KeyEventLike["target"]): boolean {
  if (target === null) return false;
  if (target.isContentEditable === true) return true;
  return target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";
}

export function isActivatable(target: KeyEventLike["target"]): boolean {
  return target !== null && (target.tagName === "BUTTON" || target.tagName === "A");
}

// An empty reason is refused: a pause always says why.
export function pauseBody(reason: string): KeyBody | null {
  const trimmed = reason.trim();
  if (trimmed === "") return null;
  return { key: "pause", value: trimmed };
}

export function keyAction(event: KeyEventLike, screen: Screen): KeyAction | null {
  if (event.repeat || event.ctrlKey || event.metaKey || event.altKey) return null;
  if (isTextField(event.target)) return null;
  const key = event.key.toLowerCase();
  if (!KEYS_ON_SCREEN[screen].includes(key)) return null;
  // A focused button or link activates itself on Enter; acting here too would send "next" twice.
  if (key === "enter" && isActivatable(event.target)) return null;
  if (isDigit(key)) return { key: "digit", value: key };
  switch (key) {
    case "enter":
    case "e":
      return { key: "next" };
    case "escape":
      return { key: "back" };
    case "h":
      return { key: "hangup" };
    case "m":
      return { key: "mute" };
    case "v":
      return { key: "voicemail" };
    case "a":
      return { key: "agreed" };
    case "r":
      return { key: "resume" };
    case "p":
      return "askPause";
    case "l":
      return "listen";
    case "s":
      return "skipReading";
    default:
      return null;
  }
}
