import type { SpeechInText } from "../shared/types.ts";
import { SAMPLE_RATE, WAV_HEADER_BYTES, wavHeader } from "../shared/wav.ts";
import { readReason } from "./http.ts";
import { stopStream } from "./mic.ts";
import { WORKLET_NAME, workletModuleUrl } from "./mic-worklet.ts";
import { floatToInt16, peakLevel } from "./pcm.ts";
import type { Listener } from "./speech.ts";

// Speech in through the local whisper-server: the browser cuts the microphone into turns by silence
// and POSTs each as a WAV. Levels are a frame's loudest sample, 0..1.

export const START_LEVEL = 0.04; // a frame this loud starts a turn
export const QUIET_LEVEL = 0.02; // below this a frame is quiet (lower than the start level, so a fading word does not end the turn)
export const END_QUIET_MS = 700; // this much quiet in a row ends the turn
export const PRE_ROLL_MS = 300; // kept from before the first loud frame, so the first word is not clipped
export const MIN_SPEECH_MS = 300; // a turn with less speech than this (a click, a cough) is dropped
export const MAX_TURN_MS = 30_000; // a longer turn is sent anyway

export interface CutState {
  speaking: boolean;
  turnMs: number; // since the first loud frame
  voicedMs: number; // up to the last frame that was not quiet
  quietMs: number; // the quiet run at the end
}

export type CutEvent = "none" | "start" | "send" | "drop";

export const IDLE_CUT: CutState = { speaking: false, turnMs: 0, voicedMs: 0, quietMs: 0 };

// One frame in, the next state and what it means for the turn (pure: the levels decide, never the audio itself).
export function cutStep(state: CutState, peak: number, frameMs: number): { state: CutState; event: CutEvent } {
  if (!state.speaking) {
    if (peak < START_LEVEL) return { state, event: "none" };
    return { state: { speaking: true, turnMs: frameMs, voicedMs: frameMs, quietMs: 0 }, event: "start" };
  }
  const turnMs = state.turnMs + frameMs;
  const quiet = peak < QUIET_LEVEL;
  const voicedMs = quiet ? state.voicedMs : turnMs;
  const quietMs = quiet ? state.quietMs + frameMs : 0;
  if (quietMs >= END_QUIET_MS) return { state: IDLE_CUT, event: voicedMs >= MIN_SPEECH_MS ? "send" : "drop" };
  if (turnMs >= MAX_TURN_MS) return { state: IDLE_CUT, event: "send" };
  return { state: { speaking: true, turnMs, voicedMs, quietMs }, event: "none" };
}

export interface TurnCutter {
  push(frame: Float32Array): void;
  reset(): void; // forgets a half-heard turn and the pre-roll
}

function joined(parts: Int16Array[]): Int16Array<ArrayBuffer> {
  const out = new Int16Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

// Frames in; each finished turn out as PCM: the pre-roll, the speech and the quiet that ended it.
export function createTurnCutter(onTurn: (pcm: Int16Array<ArrayBuffer>) => void): TurnCutter {
  const preRollSamples = (PRE_ROLL_MS / 1000) * SAMPLE_RATE;
  let state = IDLE_CUT;
  let preRoll: Int16Array[] = [];
  let preRollLength = 0;
  let turn: Int16Array[] = [];

  return {
    push(frame) {
      const samples = floatToInt16(frame);
      const wasSpeaking = state.speaking;
      const step = cutStep(state, peakLevel(frame), (frame.length / SAMPLE_RATE) * 1000);
      state = step.state;
      if (wasSpeaking) {
        turn.push(samples);
      } else if (step.event === "start") {
        turn = [...preRoll, samples];
        preRoll = [];
        preRollLength = 0;
      } else {
        preRoll.push(samples);
        preRollLength += samples.length;
        while (preRollLength - (preRoll[0]?.length ?? 0) >= preRollSamples) preRollLength -= preRoll.shift()?.length ?? 0;
      }
      if (step.event === "send") onTurn(joined(turn));
      if (step.event === "send" || step.event === "drop") turn = [];
    },
    reset() {
      state = IDLE_CUT;
      preRoll = [];
      preRollLength = 0;
      turn = [];
    },
  };
}

export type SendWav = (wav: Uint8Array<ArrayBuffer>) => Promise<Response>;

// One turn to text. A refusal or a broken answer throws an Error carrying the reason.
export async function transcribeTurn(pcm: Int16Array<ArrayBuffer>, send: SendWav): Promise<string> {
  const wav = new Uint8Array(WAV_HEADER_BYTES + pcm.byteLength);
  wav.set(wavHeader(pcm.byteLength), 0);
  wav.set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), WAV_HEADER_BYTES);
  const response = await send(wav);
  if (!response.ok) throw new Error(await readReason(response));
  const answer = (await response.json()) as Partial<SpeechInText>;
  if (typeof answer.text !== "string") throw new Error("the server's speech-in answer had no text");
  return answer.text;
}

const postWav: SendWav = (wav) => fetch("/api/speech-in", { method: "POST", headers: { "content-type": "audio/wav" }, body: wav });

// Echo cancellation: the prospect's voice comes out of the same laptop that listens.
const MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false } };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface OpenMic {
  close(): void;
}

async function openMic(onFrame: (frame: Float32Array) => void, onEnded: () => void): Promise<OpenMic> {
  const stream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    await context.audioWorklet.addModule(workletModuleUrl());
  } catch (error) {
    stopStream(stream);
    void context.close();
    throw error;
  }
  void context.resume();
  const node = new AudioWorkletNode(context, WORKLET_NAME);
  node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
  const silent = context.createGain(); // pulls the graph without playing anything
  silent.gain.value = 0;
  context.createMediaStreamSource(stream).connect(node);
  node.connect(silent);
  silent.connect(context.destination);
  for (const track of stream.getAudioTracks()) track.addEventListener("ended", onEnded);
  return {
    close() {
      stopStream(stream);
      void context.close();
    },
  };
}

// Same contract as speech.ts createListener. The microphone opens on the first start() and closes on stop();
// between turns it stays open but is not listened to. An empty text from whisper is a silent round: it keeps listening.
export function createWhisperListener(onText: (text: string) => void, onProblem: (text: string) => void): Listener {
  let wanted = false;
  let mic: Promise<OpenMic> | null = null;
  let epoch = 0; // stop() moves it on, so an answer that arrives after it is dropped

  const cutter = createTurnCutter((pcm) => void finishTurn(pcm));

  async function finishTurn(pcm: Int16Array<ArrayBuffer>): Promise<void> {
    wanted = false;
    const turnEpoch = epoch;
    let text: string;
    try {
      text = await transcribeTurn(pcm, postWav);
    } catch (error) {
      if (turnEpoch === epoch) onProblem(`Local whisper speech-in failed: ${describe(error)}`);
      return;
    }
    if (turnEpoch !== epoch) return;
    if (text === "") {
      cutter.reset();
      wanted = true;
      return;
    }
    onText(text);
  }

  return {
    start() {
      wanted = true;
      cutter.reset();
      if (mic !== null) return;
      const opening = openMic(
        (frame) => {
          if (wanted) cutter.push(frame);
        },
        () => onProblem("Microphone stopped: local whisper speech-in cannot hear you."),
      );
      mic = opening;
      opening.catch((error: unknown) => {
        if (mic !== opening) return;
        mic = null;
        wanted = false;
        onProblem(`Local whisper speech-in could not open the microphone: ${describe(error)}`);
      });
    },
    stop() {
      wanted = false;
      epoch += 1;
      const closing = mic;
      mic = null;
      closing?.then((open) => open.close(), () => undefined); // an open that failed was already reported by start()
    },
  };
}
