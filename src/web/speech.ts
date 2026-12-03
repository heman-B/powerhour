// Edge's speech in and out. Speech out = speechSynthesis with an "Online (Natural)" voice;
// speech in = SpeechRecognition, Microsoft's online service (only my practice voice goes there).

import type { SpeechIn } from "../shared/types.ts";

// --- speech out ---

export interface VoiceLike {
  name: string;
  lang: string;
}

// The voice for a locale: that locale before another one of the same language, "Natural" before the rest; none = null.
export function pickVoice<T extends VoiceLike>(voices: readonly T[], locale: string): T | null {
  const language = locale.slice(0, 2).toLowerCase();
  const rank = (voice: T): number => (voice.lang === locale ? 0 : 2) + (voice.name.includes("Natural") ? 0 : 1);
  const sameLanguage = voices.filter((voice) => voice.lang.slice(0, 2).toLowerCase() === language);
  return sameLanguage.sort((first, second) => rank(first) - rank(second))[0] ?? null;
}

const VOICES_WAIT_MS = 3000;

// Edge fills the voice list after the page loads: wait for it, but not forever.
function loadVoices(): Promise<SpeechSynthesisVoice[]> {
  const known = speechSynthesis.getVoices();
  if (known.length > 0) return Promise.resolve(known);
  return new Promise((resolve) => {
    const done = (): void => {
      speechSynthesis.removeEventListener("voiceschanged", done);
      resolve(speechSynthesis.getVoices());
    };
    speechSynthesis.addEventListener("voiceschanged", done);
    setTimeout(done, VOICES_WAIT_MS);
  });
}

export interface Speaker {
  say(sentence: string): void; // queued behind what is still being spoken
  idle(): Promise<void>; // resolves when everything said has been spoken
  stop(): void; // drops the queue and goes silent
}

export async function createSpeaker(locale: string, onProblem: (text: string) => void): Promise<Speaker> {
  const voice = pickVoice(await loadVoices(), locale);
  if (voice === null) throw new Error(`This browser has no ${locale} voice, so nothing can be spoken. Edge on Windows 11 has the "Online (Natural)" ones.`);
  let pending = 0;
  let waiting: (() => void)[] = [];

  function spoken(): void {
    pending = Math.max(0, pending - 1);
    if (pending > 0) return;
    const release = waiting;
    waiting = [];
    for (const resolve of release) resolve();
  }

  return {
    say(sentence) {
      const utterance = new SpeechSynthesisUtterance(sentence);
      utterance.voice = voice;
      utterance.lang = voice.lang;
      utterance.onend = spoken;
      utterance.onerror = (event) => {
        if (event.error !== "canceled" && event.error !== "interrupted") onProblem(`Speech output failed (${event.error}).`);
        spoken();
      };
      pending += 1;
      speechSynthesis.speak(utterance);
    },
    idle: () => (pending === 0 ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve))),
    stop() {
      speechSynthesis.cancel();
      pending = 0;
      spoken();
    },
  };
}

// --- speech in ---

// The browser's recognizer is not in TypeScript's DOM types; only the parts used here.
interface Recognizer {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEvent) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  abort(): void;
}

function recognizerConstructor(): (new () => Recognizer) | null {
  const scope = window as unknown as { SpeechRecognition?: new () => Recognizer; webkitSpeechRecognition?: new () => Recognizer };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null;
}

// "no-speech" and "aborted" only end a round (the listener starts the next one); everything else is shown and stops it.
const ROUND_ENDS: readonly string[] = ["no-speech", "aborted"];
const RECOGNITION_PROBLEMS: Record<string, string> = {
  network: "Edge's speech service could not be reached (network error). Check the connection: that service has had outages.",
  "not-allowed": "Edge blocked the microphone for speech recognition. Allow the microphone for this page.",
  "service-not-allowed": "Edge's speech recognition is switched off.",
  "audio-capture": "Edge found no microphone for speech recognition.",
  "language-not-supported": "Edge has no German (de-DE) speech recognition here.",
};

export function recognitionProblem(code: string): string | null {
  if (ROUND_ENDS.includes(code)) return null;
  return RECOGNITION_PROBLEMS[code] ?? `Speech recognition failed (${code}).`;
}

// Edge failures that are not the service's: whisper needs the same microphone, so switching would not help.
const MIC_CODES: readonly string[] = ["not-allowed", "audio-capture"];
export const NO_RECOGNIZER = "no-recognizer"; // createListener's own code: this browser has no recognizer constructor
const START_FAILED = "start-failed";

// Which listener to use: "whisper" configured → whisper from the start; "edge" → Edge, and after an Edge failure
// (its code) whisper, unless the failure is the microphone's: then "stop".
export function pickListener(speechIn: SpeechIn, edgeFailure: string | null): "edge" | "whisper" | "stop" {
  if (speechIn === "whisper") return "whisper";
  if (edgeFailure === null) return "edge";
  return MIC_CODES.includes(edgeFailure) ? "stop" : "whisper";
}

const RESTART_MS = 300;

export interface Listener {
  start(): void; // listens for one spoken turn, and again after a silent round, until a turn is heard or stop()
  stop(): void;
}

// onText gets each heard turn (the listener is then idle until start()); onProblem a failure that ends the listening,
// with the recognizer's error code. No recognizer in this browser throws an Error (pickListener's code for it: NO_RECOGNIZER).
export function createListener(onText: (text: string) => void, onProblem: (text: string, code: string) => void): Listener {
  const Recognition = recognizerConstructor();
  if (Recognition === null) throw new Error("This browser has no speech recognition. Use Edge.");
  const recognizer = new Recognition();
  recognizer.lang = "de-DE";
  recognizer.continuous = false;
  recognizer.interimResults = false;
  let wanted = false;

  function begin(): void {
    try {
      recognizer.start();
    } catch (error) {
      if (error instanceof DOMException && error.name === "InvalidStateError") return; // already listening
      wanted = false;
      onProblem(`Speech recognition could not start: ${String(error)}`, START_FAILED);
    }
  }

  recognizer.onresult = (event) => {
    for (let index = event.resultIndex; index < event.results.length; index += 1) {
      const result = event.results[index];
      if (result === undefined || !result.isFinal) continue;
      const text = (result[0]?.transcript ?? "").trim();
      if (text === "") continue; // an empty result is a silent round
      wanted = false;
      onText(text);
    }
  };
  recognizer.onerror = (event) => {
    const problem = recognitionProblem(event.error);
    if (problem === null) return;
    wanted = false;
    onProblem(problem, event.error);
  };
  recognizer.onend = () => {
    if (!wanted) return;
    setTimeout(() => {
      if (wanted) begin();
    }, RESTART_MS);
  };

  return {
    start() {
      wanted = true;
      begin();
    },
    stop() {
      wanted = false;
      recognizer.abort();
    },
  };
}
