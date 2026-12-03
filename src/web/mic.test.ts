import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallView, Screen, ViewState } from "../shared/types.ts";
import { MIC_CONSTRAINTS, looksBuiltIn, targetsFor } from "./mic.ts";

const CALL_ID = 7;

function callView(overrides: Partial<CallView> = {}): CallView {
  return {
    id: CALL_ID,
    e164: "+4917604069011",
    known: true,
    card: { who: null, basics: null, fact: null, reason: null },
    history: [],
    calling: false,
    ringingSince: "2026-11-28T10:00:00Z",
    answeredAt: null,
    gapEndsAt: null,
    dialAt: null,
    muted: false,
    recordingOther: false,
    prep: null,
    openerTip: null,
    proofUrl: null,
    askFor: [],
    sharedLine: false,
    ...overrides,
  };
}

function viewOf(screen: Screen, call: CallView | null): ViewState {
  return {
    screen,
    checks: [],
    hour: null,
    phone: { ok: true, text: "connected" },
    call,
    pause: null,
    bothSides: false,
    alert: null,
    offlineJobs: 0,
    pendingPause: null,
    hourEndsAfterCall: false,
    preparing: null,
    stats: null,
    ready: null,
    over: null,
    reviewSessionId: null,
  };
}

test("MIC_CONSTRAINTS is exactly plan section 5: echo cancellation on, noise suppression and gain control off", () => {
  assert.deepEqual(MIC_CONSTRAINTS, {
    audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
  });
});

test("looksBuiltIn flags the laptop's own microphone labels", () => {
  const builtIn = [
    "Default - Microphone Array (Intel® Smart Sound Technology for Digital Microphones)",
    "Microphone Array (Realtek(R) Audio)",
    "Internal Microphone",
    "Built-in Microphone",
    "Integrated Webcam Mic",
    "Mikrofonarray (Realtek)",
    "Interne Mikrofon",
    "Eingebautes Mikrofon",
  ];
  for (const label of builtIn) assert.equal(looksBuiltIn(label), true, label);
});

test("looksBuiltIn accepts headset labels", () => {
  const headsets = [
    "Default - Headset Microphone (Jabra Evolve 40)",
    "Headset (USB Audio Device)",
    "Logitech USB Headset",
    "Internet Phone Handset",
  ];
  for (const label of headsets) assert.equal(looksBuiltIn(label), false, label);
});

test("targetsFor sends nothing without a call", () => {
  assert.deepEqual(targetsFor(viewOf("talking", null)), { mic: null, other: null });
});

test("targetsFor records nothing in the preview, while ringing, paused or on the start screens", () => {
  for (const screen of ["start", "checking", "preview", "ringing", "paused"] as const) {
    assert.deepEqual(targetsFor(viewOf(screen, callView({ recordingOther: true }))), { mic: null, other: null }, screen);
  }
});

test("targetsFor feeds the mic track while talking, and no other track before they agreed", () => {
  assert.deepEqual(targetsFor(viewOf("talking", callView())), {
    mic: { callId: CALL_ID, track: "mic" },
    other: null,
  });
});

test("targetsFor adds the other track while talking once the server records both sides", () => {
  assert.deepEqual(targetsFor(viewOf("talking", callView({ recordingOther: true }))), {
    mic: { callId: CALL_ID, track: "mic" },
    other: { callId: CALL_ID, track: "other" },
  });
});

test("targetsFor feeds the note track in the gap and stops the other track", () => {
  assert.deepEqual(targetsFor(viewOf("gap", callView({ recordingOther: true }))), {
    mic: { callId: CALL_ID, track: "note" },
    other: null,
  });
});
