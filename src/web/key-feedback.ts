import type { KeyBody } from "../shared/types.ts";

// What the call screen shows after the server accepted a key: a flash on that key (seq restarts it on a repeat press)
// and the digits sent on the current call.
export interface KeyFeedback {
  pressed: { key: KeyBody["key"]; seq: number } | null;
  digits: { callId: number | null; sent: string };
}

export function accepted(known: KeyFeedback, body: KeyBody, callId: number | null): KeyFeedback {
  const pressed = { key: body.key, seq: (known.pressed?.seq ?? 0) + 1 };
  if (body.key !== "digit") return { ...known, pressed };
  const before = known.digits.callId === callId ? known.digits.sent : "";
  return { pressed, digits: { callId, sent: before + body.value } };
}

export function digitsFor(feedback: KeyFeedback, callId: number): string {
  return feedback.digits.callId === callId ? feedback.digits.sent : "";
}
