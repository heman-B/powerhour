import type { Check, Track, ViewState } from "../shared/types.ts";
import { WORKLET_NAME, workletModuleUrl } from "./mic-worklet.ts";
import { CHUNK_SAMPLES, SAMPLE_RATE, makeChunker, peakLevel } from "./pcm.ts";
import type { Chunker } from "./pcm.ts";

// Gain and noise processing off, so the pitch stays real for the down-tone measurement.
export const MIC_CONSTRAINTS: MediaStreamConstraints = {
  audio: { echoCancellation: true, noiseSuppression: false, autoGainControl: false },
};

const LEVEL_INTERVAL_MS = 100;

export function looksBuiltIn(label: string): boolean {
  return /array|built-?in|integrated|eingebaut|intern(al|e|es)?\b/i.test(label);
}

export function stopStream(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Start-screen check: the default mic must not be the laptop's own.
export async function checkHeadset(): Promise<Check> {
  const name = "Headset";
  try {
    stopStream(await navigator.mediaDevices.getUserMedia({ audio: true })); // permission, so labels are readable
  } catch (error) {
    return { name, status: "fail", text: `No microphone access: ${describe(error)}. Allow it for this page.` };
  }
  const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "audioinput");
  const chosen = inputs.find((device) => device.deviceId === "default") ?? inputs[0];
  if (chosen === undefined) return { name, status: "fail", text: "No microphone found." };
  if (looksBuiltIn(chosen.label)) {
    return {
      name,
      status: "warn",
      text: `Default mic looks built-in (${chosen.label}). Plug in the wired headset, or the other side leaks into the recording.`,
    };
  }
  return { name, status: "ok", text: chosen.label };
}

// Edge's system-audio share; needs a click, so the caller runs it inside the Start handler.
export async function shareSystemAudio(): Promise<MediaStream> {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 1 }, audio: true });
  if (stream.getAudioTracks().length === 0) {
    stopStream(stream);
    throw new Error("The share carries no audio: pick the whole screen and tick 'Share system audio'.");
  }
  return stream;
}

interface Target {
  callId: number;
  track: Track;
}

// Which call and track each source feeds right now: mic while talking, note in the gap,
// other only after "they agreed" with both sides on.
export function targetsFor(view: ViewState): { mic: Target | null; other: Target | null } {
  const call = view.call;
  if (call === null) return { mic: null, other: null };
  if (view.screen === "talking") {
    return {
      mic: { callId: call.id, track: "mic" },
      other: call.recordingOther ? { callId: call.id, track: "other" } : null,
    };
  }
  if (view.screen === "gap") return { mic: { callId: call.id, track: "note" }, other: null };
  return { mic: null, other: null };
}

interface Lane {
  target: Target | null;
  chunker: Chunker | null;
}

export interface CaptureOptions {
  share: MediaStream | null; // from shareSystemAudio(); null = both-side recording off
  post: (callId: number, track: Track, seq: number, pcm: Int16Array<ArrayBuffer>) => Promise<void>;
  onProblem: (text: string) => void;
  onLevel: (level: number) => void;
}

export interface Capture {
  follow(view: ViewState): void;
  stop(): void;
}

function tap(context: AudioContext, stream: MediaStream, onFrame: (frame: Float32Array) => void): void {
  const source = context.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(context, WORKLET_NAME);
  node.port.onmessage = (event: MessageEvent<Float32Array>) => onFrame(event.data);
  const silent = context.createGain(); // pulls the graph without playing anything
  silent.gain.value = 0;
  source.connect(node);
  node.connect(silent);
  silent.connect(context.destination);
}

function whenEnded(stream: MediaStream, report: () => void): void {
  for (const track of stream.getAudioTracks()) track.addEventListener("ended", report);
}

export async function startCapture(options: CaptureOptions): Promise<Capture> {
  const micStream = await navigator.mediaDevices.getUserMedia(MIC_CONSTRAINTS);
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    await context.audioWorklet.addModule(workletModuleUrl());
  } catch (error) {
    stopStream(micStream);
    void context.close();
    throw error;
  }
  const resume = (): void => void context.resume();
  resume();
  window.addEventListener("pointerdown", resume, { once: true });
  window.addEventListener("keydown", resume, { once: true });

  const micLane: Lane = { target: null, chunker: null };
  const otherLane: Lane = { target: null, chunker: null };

  function retarget(lane: Lane, next: Target | null): void {
    const current = lane.target;
    if (current?.callId === next?.callId && current?.track === next?.track) return;
    lane.chunker?.flush();
    lane.target = next;
    lane.chunker =
      next === null
        ? null
        : makeChunker(CHUNK_SAMPLES, (pcm, seq) => {
            options.post(next.callId, next.track, seq, pcm).catch((error: unknown) => {
              options.onProblem(`Recording chunk not saved (${next.track}): ${describe(error)}`);
            });
          });
  }

  let peak = 0;
  let reportedAt = 0;
  tap(context, micStream, (frame) => {
    peak = Math.max(peak, peakLevel(frame));
    const now = performance.now();
    if (now - reportedAt >= LEVEL_INTERVAL_MS) {
      options.onLevel(peak);
      peak = 0;
      reportedAt = now;
    }
    micLane.chunker?.push(frame);
  });
  whenEnded(micStream, () => options.onProblem("Microphone stopped. The call goes on; its recording is partial."));

  if (options.share !== null) {
    tap(context, new MediaStream(options.share.getAudioTracks()), (frame) => otherLane.chunker?.push(frame));
    whenEnded(options.share, () => options.onProblem("Audio share stopped. The other side is no longer recorded."));
  }

  return {
    follow(view) {
      const targets = targetsFor(view);
      retarget(micLane, targets.mic);
      retarget(otherLane, targets.other);
    },
    stop() {
      retarget(micLane, null);
      retarget(otherLane, null);
      stopStream(micStream);
      if (options.share !== null) stopStream(options.share);
      void context.close();
    },
  };
}
