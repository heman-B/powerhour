import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WAV_HEADER_BYTES, wavHeader, wavProblem } from "../shared/wav.ts";
import {
  END_QUIET_MS, IDLE_CUT, MAX_TURN_MS, MIN_SPEECH_MS, PRE_ROLL_MS, QUIET_LEVEL, START_LEVEL, createTurnCutter, cutStep, transcribeTurn,
} from "./listen-whisper.ts";
import type { CutEvent, CutState } from "./listen-whisper.ts";
import { floatToInt16 } from "./pcm.ts";

const FRAME_MS = 10; // 160 samples at 16 kHz
const FRAME_SAMPLES = 160;
const LOUD = 0.3;
const QUIET = 0.001;

// Feeds the same peak level `count` times; returns every event and the state after.
function feed(start: CutState, peak: number, count: number): { state: CutState; events: CutEvent[] } {
  let state = start;
  const events: CutEvent[] = [];
  for (let index = 0; index < count; index += 1) {
    const step = cutStep(state, peak, FRAME_MS);
    state = step.state;
    events.push(step.event);
  }
  return { state, events };
}

const frameOf = (level: number): Float32Array => new Float32Array(FRAME_SAMPLES).fill(level);

describe("silence cut constants", () => {
  it("keeps the levels and times it was tuned with", () => {
    assert.equal(START_LEVEL, 0.04);
    assert.equal(QUIET_LEVEL, 0.02);
    assert.equal(END_QUIET_MS, 700);
    assert.equal(PRE_ROLL_MS, 300);
    assert.equal(MIN_SPEECH_MS, 300);
    assert.equal(MAX_TURN_MS, 30_000);
  });
});

describe("cutStep", () => {
  it("does nothing while it stays quiet", () => {
    const { state, events } = feed(IDLE_CUT, QUIET, 500);
    assert.deepEqual(state, IDLE_CUT);
    assert.ok(events.every((event) => event === "none"));
  });

  it("starts a turn at the first frame at the start level, and not at one just under it", () => {
    assert.equal(cutStep(IDLE_CUT, START_LEVEL - 0.001, FRAME_MS).event, "none");
    assert.equal(cutStep(IDLE_CUT, START_LEVEL, FRAME_MS).event, "start");
  });

  it("sends the turn on the frame that completes the quiet run, not one before", () => {
    const speech = feed(IDLE_CUT, LOUD, 50);
    const quietFrames = END_QUIET_MS / FRAME_MS;
    const almost = feed(speech.state, QUIET, quietFrames - 1);
    assert.ok(almost.events.every((event) => event === "none"));
    assert.equal(cutStep(almost.state, QUIET, FRAME_MS).event, "send");
  });

  it("goes back to idle after a send, so the next loud frame starts a new turn", () => {
    const sent = feed(feed(IDLE_CUT, LOUD, 50).state, QUIET, END_QUIET_MS / FRAME_MS);
    assert.deepEqual(sent.state, IDLE_CUT);
    assert.equal(cutStep(sent.state, LOUD, FRAME_MS).event, "start");
  });

  it("keeps the turn open through a pause shorter than the quiet run", () => {
    const speech = feed(IDLE_CUT, LOUD, 50).state;
    const pause = feed(speech, QUIET, END_QUIET_MS / FRAME_MS - 1);
    const again = feed(pause.state, LOUD, 1);
    assert.equal(again.state.quietMs, 0);
    assert.equal(again.state.speaking, true);
    assert.ok(again.events.every((event) => event === "none"));
  });

  it("counts a frame between the quiet and the start level as speech once the turn is open", () => {
    const between = (START_LEVEL + QUIET_LEVEL) / 2;
    assert.equal(cutStep(IDLE_CUT, between, FRAME_MS).event, "none");
    const open = feed(IDLE_CUT, LOUD, 5).state;
    assert.equal(cutStep(open, between, FRAME_MS).state.quietMs, 0);
  });

  it("drops a blip shorter than the minimum speech", () => {
    const blip = feed(feed(IDLE_CUT, LOUD, MIN_SPEECH_MS / FRAME_MS - 1).state, QUIET, END_QUIET_MS / FRAME_MS);
    assert.equal(blip.events.at(-1), "drop");
  });

  it("sends a turn with exactly the minimum speech", () => {
    const turn = feed(feed(IDLE_CUT, LOUD, MIN_SPEECH_MS / FRAME_MS).state, QUIET, END_QUIET_MS / FRAME_MS);
    assert.equal(turn.events.at(-1), "send");
  });

  it("sends a turn that reaches the maximum length while still speaking, and starts the next on the next loud frame", () => {
    const frames = MAX_TURN_MS / FRAME_MS;
    const run = feed(IDLE_CUT, LOUD, frames);
    assert.equal(run.events.filter((event) => event === "send").length, 1);
    assert.equal(run.events.at(-1), "send");
    assert.equal(feed(IDLE_CUT, LOUD, frames - 1).events.includes("send"), false);
    assert.equal(cutStep(run.state, LOUD, FRAME_MS).event, "start");
  });
});

describe("createTurnCutter", () => {
  function collect(): { turns: Int16Array<ArrayBuffer>[]; cutter: ReturnType<typeof createTurnCutter> } {
    const turns: Int16Array<ArrayBuffer>[] = [];
    return { turns, cutter: createTurnCutter((pcm) => void turns.push(pcm)) };
  }
  const pushMany = (cutter: ReturnType<typeof createTurnCutter>, level: number, count: number): void => {
    for (let index = 0; index < count; index += 1) cutter.push(frameOf(level));
  };

  it("emits no turn for quiet only", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, QUIET, 1000);
    assert.equal(turns.length, 0);
  });

  it("emits one turn for speech then a quiet run: the pre-roll, the speech and the quiet that ended it", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, 0.002, 70); // older quiet: out of the pre-roll
    pushMany(cutter, QUIET, 40); // the last 30 of these are the pre-roll
    pushMany(cutter, LOUD, 50);
    pushMany(cutter, QUIET, END_QUIET_MS / FRAME_MS);
    assert.equal(turns.length, 1);
    const preRollFrames = PRE_ROLL_MS / FRAME_MS;
    const turn = turns[0] as Int16Array;
    assert.equal(turn.length, (preRollFrames + 50 + END_QUIET_MS / FRAME_MS) * FRAME_SAMPLES);
    assert.equal(turn[0], (floatToInt16(frameOf(QUIET)) as Int16Array)[0]);
    assert.equal(turn[preRollFrames * FRAME_SAMPLES], (floatToInt16(frameOf(LOUD)) as Int16Array)[0]);
  });

  it("keeps less pre-roll when the quiet before the speech was short", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, QUIET, 5);
    pushMany(cutter, LOUD, 50);
    pushMany(cutter, QUIET, END_QUIET_MS / FRAME_MS);
    assert.equal((turns[0] as Int16Array).length, (5 + 50 + END_QUIET_MS / FRAME_MS) * FRAME_SAMPLES);
  });

  it("drops a blip", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, LOUD, 2);
    pushMany(cutter, QUIET, END_QUIET_MS / FRAME_MS + 10);
    assert.equal(turns.length, 0);
  });

  it("sends a turn that is over the maximum length, and a second one after it", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, LOUD, MAX_TURN_MS / FRAME_MS);
    assert.equal(turns.length, 1);
    assert.equal((turns[0] as Int16Array).length, (MAX_TURN_MS / 1000) * 16_000);
    pushMany(cutter, LOUD, 50);
    pushMany(cutter, QUIET, END_QUIET_MS / FRAME_MS);
    assert.equal(turns.length, 2);
  });

  it("forgets a half-heard turn on reset", () => {
    const { turns, cutter } = collect();
    pushMany(cutter, LOUD, 50);
    cutter.reset();
    pushMany(cutter, QUIET, END_QUIET_MS / FRAME_MS + 10);
    assert.equal(turns.length, 0);
  });
});

describe("transcribeTurn", () => {
  const pcm = Int16Array.from([1, -2, 3, -4]);

  it("posts a WAV the server accepts, holding exactly the turn's samples, and returns the text", async () => {
    let sent: Uint8Array | null = null;
    const text = await transcribeTurn(pcm, async (wav) => {
      sent = wav;
      return new Response('{"text":"Guten Tag"}');
    });
    assert.equal(text, "Guten Tag");
    const wav = sent as unknown as Uint8Array;
    assert.equal(wavProblem(wav), null);
    assert.deepEqual(wav.subarray(0, WAV_HEADER_BYTES), wavHeader(8));
    assert.deepEqual(new Int16Array(wav.slice(WAV_HEADER_BYTES).buffer), pcm);
  });

  it("returns an empty text as it is", async () => {
    assert.equal(await transcribeTurn(pcm, async () => new Response('{"text":""}')), "");
  });

  it("throws the server's reason when it refuses", async () => {
    await assert.rejects(
      transcribeTurn(pcm, async () => new Response('{"reason":"whisper-server was not ready after 120 s"}', { status: 502 })),
      /whisper-server was not ready after 120 s/,
    );
  });

  it("throws when the answer has no text", async () => {
    await assert.rejects(transcribeTurn(pcm, async () => new Response("{}")), /no text/);
  });

  it("lets a network failure through", async () => {
    await assert.rejects(transcribeTurn(pcm, () => Promise.reject(new TypeError("Failed to fetch"))), /Failed to fetch/);
  });
});
