import { spawn } from "node:child_process";

// Speech in through a local whisper.cpp `whisper-server`: started on the first request, stopped when idle.

export const WHISPER_PORT = 8178; // not whisper's default 8080, a common dev port
export const START_POLL_MS = 250;
export const START_TIMEOUT_MS = 120_000; // loading large-v3-turbo onto the GPU
export const IDLE_STOP_MS = 90_000; // the 4 GB GPU also runs the `whisper-cli` transcribe jobs
export const INFERENCE_TIMEOUT_MS = 60_000;

const BASE_URL = `http://127.0.0.1:${WHISPER_PORT}`;

// Anything whisper-server did wrong; its message names whisper-server and becomes the 502's reason.
export class WhisperFailed extends Error {}

export function whisperArgs(model: string): string[] {
  return ["-m", model, "-l", "de", "--host", "127.0.0.1", "--port", String(WHISPER_PORT)];
}

// The child process, reduced to what is needed; onExit also reports a binary that could not start.
export interface ServerProcess {
  stop(): void;
  onExit(listener: (reason: string) => void): void;
}
export type SpawnServer = (command: string, args: string[]) => ServerProcess;
export type HttpFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface WhisperServerDeps {
  command: string;
  model: string;
  spawn: SpawnServer;
  fetch: HttpFetch;
  sleep: (ms: number) => Promise<void>;
  after: (ms: number, run: () => void) => () => void; // runs `run` later; the returned function cancels it
}

export interface WhisperServer {
  transcribe(wav: Uint8Array): Promise<string>; // trimmed text; "" = nothing heard
  warm(): Promise<void>; // load the model ahead of the first utterance; idles out like after a request
  stop(): void; // the program is exiting
}

export const nodeSpawnServer: SpawnServer = (command, args) => {
  const child = spawn(command, args, { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString()).slice(-300);
  });
  return {
    stop: () => void child.kill(),
    onExit(listener) {
      child.once("error", (error) => listener(`could not start: ${error.message}`));
      child.once("exit", (code, signal) => listener(`exited with ${String(code ?? signal)}: ${stderrTail.trim()}`));
    },
  };
};

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

// whisper.cpp b5907 examples/server/server.cpp: the error body is {"error": "..."}.
function serverError(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null && "error" in parsed && typeof parsed.error === "string") return parsed.error;
  } catch {
    // not JSON: the raw text is the reason
  }
  return body.trim().slice(0, 300);
}

export function createWhisperServer(deps: WhisperServerDeps): WhisperServer {
  interface Running {
    process: ServerProcess;
    ready: Promise<void>;
  }
  let running: Running | null = null;
  let inFlight = 0;
  let cancelIdle: (() => void) | null = null;

  async function waitUntilReady(exitReason: () => string | null): Promise<void> {
    for (let attempt = 0; attempt < START_TIMEOUT_MS / START_POLL_MS; attempt += 1) {
      const exited = exitReason();
      if (exited !== null) throw new WhisperFailed(`whisper-server stopped while starting: ${exited}`);
      try {
        // b5907 GET /health: 200 {"status":"ok"} once the model is loaded, 503 while loading.
        if ((await deps.fetch(`${BASE_URL}/health`)).ok) return;
      } catch {
        // not listening yet
      }
      await deps.sleep(START_POLL_MS);
    }
    throw new WhisperFailed(`whisper-server was not ready after ${START_TIMEOUT_MS / 1000} s: check whisperServer and whisperModel in powerhour.config.json`);
  }

  function launch(): Running {
    let exitReason: string | null = null;
    const child = deps.spawn(deps.command, whisperArgs(deps.model));
    const entry: Running = { process: child, ready: waitUntilReady(() => exitReason) };
    child.onExit((reason) => {
      exitReason = reason;
      if (running === entry) running = null; // died: the next request starts it again
    });
    running = entry;
    return entry;
  }

  async function ensureReady(): Promise<void> {
    const entry = running ?? launch();
    try {
      await entry.ready;
    } catch (error) {
      entry.process.stop();
      if (running === entry) running = null;
      throw error;
    }
  }

  async function infer(wav: Uint8Array): Promise<string> {
    // b5907 POST /inference: multipart, the audio in field "file", response_format "json" answers {"text": "..."}.
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "utterance.wav");
    form.set("response_format", "json");
    let response: Response;
    try {
      response = await deps.fetch(`${BASE_URL}/inference`, { method: "POST", body: form, signal: AbortSignal.timeout(INFERENCE_TIMEOUT_MS) });
    } catch (error) {
      throw new WhisperFailed(`whisper-server could not be reached: ${describe(error)}`);
    }
    const body = await response.text();
    if (!response.ok) throw new WhisperFailed(`whisper-server answered ${response.status}: ${serverError(body)}`);
    let text: unknown;
    try {
      text = (JSON.parse(body) as { text?: unknown }).text;
    } catch {
      text = undefined;
    }
    if (typeof text !== "string") throw new WhisperFailed("whisper-server answered without a text");
    return text.replace(/\s+/g, " ").trim(); // whisper ends each segment with "\n"; the role-play gets one line
  }

  function stop(): void {
    cancelIdle?.();
    cancelIdle = null;
    running?.process.stop();
    running = null;
  }

  return {
    async transcribe(wav) {
      cancelIdle?.();
      cancelIdle = null;
      inFlight += 1;
      try {
        await ensureReady();
        return await infer(wav);
      } finally {
        inFlight -= 1;
        if (inFlight === 0 && running !== null) cancelIdle = deps.after(IDLE_STOP_MS, stop);
      }
    },
    // A failed warm-up is not reported here: the first utterance starts the server again and shows that failure.
    async warm() {
      if (running !== null) return;
      try {
        await ensureReady();
      } catch {
        return;
      }
      if (inFlight === 0 && cancelIdle === null && running !== null) cancelIdle = deps.after(IDLE_STOP_MS, stop);
    },
    stop,
  };
}
