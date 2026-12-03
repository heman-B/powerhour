import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  IDLE_STOP_MS, INFERENCE_TIMEOUT_MS, START_POLL_MS, START_TIMEOUT_MS, WHISPER_PORT, WhisperFailed, createWhisperServer, whisperArgs,
} from "./speech-in.ts";
import type { HttpFetch, SpawnServer, WhisperServer } from "./speech-in.ts";

const COMMAND = "C:/tools/whisper-server.exe";
const MODEL = "C:/tools/ggml-large-v3-turbo.bin";
const WAV = Uint8Array.from([1, 2, 3, 4]);

interface FakeChild {
  command: string;
  args: string[];
  stopped: boolean;
  die(reason: string): void;
}

interface IdleTimer {
  ms: number;
  run: () => void;
  cancelled: boolean;
}

// The process edges are fakes: no real whisper-server, no network. `unhealthyPolls` = /health answers 503 that many times first.
function world(options: { unhealthyPolls?: number; inference?: () => Promise<Response> } = {}) {
  const children: FakeChild[] = [];
  const idleTimers: IdleTimer[] = [];
  const requests: { url: string; init: RequestInit | undefined }[] = [];
  let unhealthyLeft = options.unhealthyPolls ?? 0;
  let sleeps = 0;

  const spawn: SpawnServer = (command, args) => {
    const exitListeners: ((reason: string) => void)[] = [];
    const child: FakeChild = { command, args, stopped: false, die: (reason) => exitListeners.forEach((listener) => listener(reason)) };
    children.push(child);
    return { stop: () => void (child.stopped = true), onExit: (listener) => void exitListeners.push(listener) };
  };
  const fetchFake: HttpFetch = async (url, init) => {
    requests.push({ url, init });
    if (url.endsWith("/health")) {
      if (unhealthyLeft > 0) {
        unhealthyLeft -= 1;
        return new Response('{"status":"loading model"}', { status: 503 });
      }
      return new Response('{"status":"ok"}');
    }
    return options.inference === undefined ? new Response('{"text":" Guten Tag. "}') : options.inference();
  };
  const server: WhisperServer = createWhisperServer({
    command: COMMAND,
    model: MODEL,
    spawn,
    fetch: fetchFake,
    sleep: async () => void (sleeps += 1),
    after: (ms, run) => {
      const timer: IdleTimer = { ms, run, cancelled: false };
      idleTimers.push(timer);
      return () => void (timer.cancelled = true);
    },
  });
  return { server, children, idleTimers, requests, sleeps: () => sleeps };
}

const inferenceRequests = (requests: { url: string }[]): number => requests.filter((request) => request.url.endsWith("/inference")).length;

describe("whisper-server process", () => {
  it("starts the server on the first request and reuses it for the second", async () => {
    const { server, children, requests } = world();
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(children.length, 1);
    assert.equal(inferenceRequests(requests), 2);
  });

  it("does not start anything before the first request", () => {
    const { children } = world();
    assert.equal(children.length, 0);
  });

  it("warm starts the server once, the next request reuses it, and it idles out like after a request", async () => {
    const { server, children, idleTimers, requests } = world();
    await server.warm();
    await server.warm();
    assert.equal(children.length, 1);
    assert.equal(inferenceRequests(requests), 0);
    assert.equal(idleTimers.length, 1);
    assert.equal(idleTimers[0]?.ms, IDLE_STOP_MS);
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(children.length, 1);
    assert.equal(idleTimers[0]?.cancelled, true);
  });

  it("a failed warm-up stays quiet and the first request starts the server again", async () => {
    const { server, children } = world({ unhealthyPolls: 1 }); // still loading when it dies
    const warming = server.warm();
    (children[0] as FakeChild).die("exit code 1");
    await warming;
    assert.equal((children[0] as FakeChild).stopped, true);
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(children.length, 2);
  });

  it("starts it with the model, German, 127.0.0.1 and the fixed port", async () => {
    const { server, children } = world();
    await server.transcribe(WAV);
    const child = children[0] as FakeChild;
    assert.equal(child.command, COMMAND);
    assert.deepEqual(child.args, ["-m", MODEL, "-l", "de", "--host", "127.0.0.1", "--port", String(WHISPER_PORT)]);
    assert.deepEqual(whisperArgs(MODEL), child.args);
  });

  it("waits until /health answers 200 before it sends the audio", async () => {
    const { server, requests } = world({ unhealthyPolls: 3 });
    await server.transcribe(WAV);
    assert.deepEqual(requests.map((request) => request.url.replace(/^.*:\d+/, "")), ["/health", "/health", "/health", "/health", "/inference"]);
  });

  it("sends the WAV as multipart field `file` with response_format json to /inference", async () => {
    const { server, requests } = world();
    await server.transcribe(WAV);
    const request = requests.find((one) => one.url.endsWith("/inference"));
    assert.equal(request?.url, `http://127.0.0.1:${WHISPER_PORT}/inference`);
    assert.equal(request?.init?.method, "POST");
    const form = request?.init?.body;
    assert.ok(form instanceof FormData);
    const file = form.get("file");
    assert.ok(file instanceof Blob);
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), WAV);
    assert.equal(form.get("response_format"), "json");
  });

  it("fails with a reason naming whisper-server when it is not ready in time, and starts a new one next time", async () => {
    const { server, children, requests, sleeps } = world({ unhealthyPolls: Number.POSITIVE_INFINITY });
    await assert.rejects(server.transcribe(WAV), (error: unknown) => error instanceof WhisperFailed && /whisper-server was not ready after 120 s/.test(error.message));
    assert.equal(sleeps(), START_TIMEOUT_MS / START_POLL_MS);
    assert.equal(inferenceRequests(requests), 0);
    assert.equal((children[0] as FakeChild).stopped, true);
    await assert.rejects(server.transcribe(WAV), WhisperFailed);
    assert.equal(children.length, 2);
  });

  it("fails at once, with the child's reason, when whisper-server stops while starting", async () => {
    const { server, children, sleeps } = world({ unhealthyPolls: Number.POSITIVE_INFINITY });
    const request = server.transcribe(WAV);
    (children[0] as FakeChild).die("could not start: spawn ENOENT");
    await assert.rejects(request, (error: unknown) => error instanceof WhisperFailed && /whisper-server stopped while starting: could not start: spawn ENOENT/.test(error.message));
    assert.ok(sleeps() < START_TIMEOUT_MS / START_POLL_MS);
  });

  it("stops the server after the idle timeout, and the next request starts it again", async () => {
    const { server, children, idleTimers } = world();
    await server.transcribe(WAV);
    assert.equal(idleTimers.length, 1);
    assert.equal((idleTimers[0] as IdleTimer).ms, IDLE_STOP_MS);
    assert.equal((children[0] as FakeChild).stopped, false);
    (idleTimers[0] as IdleTimer).run();
    assert.equal((children[0] as FakeChild).stopped, true);
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(children.length, 2);
  });

  it("cancels the idle timer when a request comes in", async () => {
    const { server, idleTimers } = world();
    await server.transcribe(WAV);
    await server.transcribe(WAV);
    assert.equal((idleTimers[0] as IdleTimer).cancelled, true);
    assert.equal(idleTimers.length, 2);
    assert.equal((idleTimers[1] as IdleTimer).cancelled, false);
  });

  it("counts the idle time from the last of two overlapping requests", async () => {
    const { server, children, idleTimers } = world();
    await Promise.all([server.transcribe(WAV), server.transcribe(WAV)]);
    assert.equal(children.length, 1);
    assert.equal(idleTimers.length, 1);
  });

  it("starts a new server when the old one died", async () => {
    const { server, children } = world();
    await server.transcribe(WAV);
    (children[0] as FakeChild).die("exited with 3221226505: crash");
    assert.equal(await server.transcribe(WAV), "Guten Tag.");
    assert.equal(children.length, 2);
  });

  it("stops the server when the program exits, and starts it again on a later request", async () => {
    const { server, children, idleTimers } = world();
    await server.transcribe(WAV);
    server.stop();
    assert.equal((children[0] as FakeChild).stopped, true);
    assert.equal((idleTimers[0] as IdleTimer).cancelled, true);
    await server.transcribe(WAV);
    assert.equal(children.length, 2);
  });

  it("stop with nothing running does nothing", () => {
    const { server, children } = world();
    server.stop();
    assert.equal(children.length, 0);
  });

  it("fails with whisper-server's status and its error text when it answers an error", async () => {
    const { server } = world({ inference: async () => new Response('{"error":"failed to read audio data"}', { status: 400 }) });
    await assert.rejects(server.transcribe(WAV), (error: unknown) => error instanceof WhisperFailed && /whisper-server answered 400: failed to read audio data/.test(error.message));
  });

  it("fails when whisper-server answers without a text", async () => {
    const { server } = world({ inference: async () => new Response('{"language":"de"}') });
    await assert.rejects(server.transcribe(WAV), /whisper-server answered without a text/);
  });

  it("fails when the connection to the running server breaks during the request", async () => {
    const { server } = world({ inference: async () => Promise.reject(new Error("fetch failed")) });
    await assert.rejects(server.transcribe(WAV), /whisper-server could not be reached: fetch failed/);
  });

  it("returns an empty text as it is", async () => {
    const { server } = world({ inference: async () => new Response('{"text":"  "}') });
    assert.equal(await server.transcribe(WAV), "");
  });

  it("folds whisper's segment line breaks into one line", async () => {
    // the shape b5907 answered live on 2026-11-29
    const { server } = world({ inference: async () => new Response('{"text":" Guten Tag.\\n Schicken Sie mir eine Mail.\\n"}') });
    assert.equal(await server.transcribe(WAV), "Guten Tag. Schicken Sie mir eine Mail.");
  });

  it("keeps its timing constants", () => {
    assert.equal(START_POLL_MS, 250);
    assert.equal(START_TIMEOUT_MS, 120_000);
    assert.equal(IDLE_STOP_MS, 90_000);
    assert.equal(INFERENCE_TIMEOUT_MS, 60_000);
    assert.equal(WHISPER_PORT, 8178);
  });
});
