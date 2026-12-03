import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Ask } from "./ai.ts";
import { isObject } from "./ai-check.ts";

// Every one-shot job is `claude -p` on the installed CLI, on the subscription, never an API key.

export const CLAUDE_TIMEOUT_MS = 120_000;
const ERROR_HEAD_CHARS = 300;

// Any ANTHROPIC_* (API key, auth token, base URL) moves the CLI off the subscription; CLAUDECODE* is set when started from inside Claude Code.
const dropped = (name: string): boolean => {
  const upper = name.toUpperCase();
  return upper.startsWith("ANTHROPIC_") || upper.startsWith("CLAUDECODE");
};
const ADDED_ENV = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" };

export interface SpawnOptions {
  env: Record<string, string>;
  input: string; // stdin
  timeoutMs: number;
}

export interface SpawnResult {
  code: number;
  stdout: string;
  stderr: string;
}

// The `claude` binary with its name already bound; a binary that cannot start, or one killed at the timeout, rejects.
export type Spawn = (args: string[], options: SpawnOptions) => Promise<SpawnResult>;

export function childEnv(parent: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parent)) if (value !== undefined && !dropped(name)) env[name] = value;
  return { ...env, ...ADDED_ENV };
}

export const claudeArgs = (model: string, schema: object): string[] => [
  "-p", "--output-format", "json", "--json-schema", JSON.stringify(schema), "--tools", "", "--no-session-persistence", "--setting-sources", "", "--model", model,
];

// The CLI's JSON holds the schema-checked answer in `structured_output` (one real run).
function structuredOutput(stdout: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`claude printed no JSON: ${stdout.trim().slice(0, ERROR_HEAD_CHARS)}`);
  }
  const answer = (typeof parsed === "object" && parsed !== null ? parsed : {}) as { is_error?: unknown; subtype?: unknown; result?: unknown; structured_output?: unknown };
  if (answer.is_error === true) throw new Error(`claude reported an error (${String(answer.subtype)}): ${String(answer.result).slice(0, ERROR_HEAD_CHARS)}`);
  if (answer.structured_output === undefined || answer.structured_output === null) throw new Error(`claude gave no structured_output (${String(answer.subtype)})`);
  return answer.structured_output;
}

export function createAsk(spawnClaude: Spawn, parentEnv: NodeJS.ProcessEnv): Ask {
  return async (model, prompt, schema) => {
    const { code, stdout, stderr } = await spawnClaude(claudeArgs(model, schema), { env: childEnv(parentEnv), input: prompt, timeoutMs: CLAUDE_TIMEOUT_MS });
    if (code !== 0) throw new Error(`claude exited with ${code}: ${(stderr.trim() || stdout.trim()).slice(0, ERROR_HEAD_CHARS)}`);
    return structuredOutput(stdout);
  };
}

export function claudeSpawn(): Spawn {
  return (args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn("claude", args, { env: options.env, timeout: options.timeoutMs, windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
      child.on("error", reject);
      child.on("close", (code) => {
        if (code === null) reject(new Error(`claude did not finish within ${options.timeoutMs / 1000} s`));
        else resolve({ code, stdout, stderr });
      });
      child.stdin.on("error", () => undefined); // the child may exit before it reads; its exit code says why
      child.stdin.end(options.input);
    });
}

// --- the role-play chat: one long-lived `claude` process per role-play ---

export const CHAT_TIMEOUT_MS = 60_000;

export class ChatFailed extends Error {}
export class ChatBusy extends Error {}

// `--system-prompt` = "System prompt to use for the session" (`claude --help`, 2.1.332). Under `-p`, stream-json output needs `--verbose`,
// and `--include-partial-messages` gives the reply as it is written (https://code.claude.com/docs/en/headless, "Stream responses").
export const chatArgs = (model: string, systemPrompt: string): string[] => [
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
  "--tools", "", "--no-session-persistence", "--setting-sources", "", "--model", model, "--system-prompt", systemPrompt,
];

export interface ChatProcess {
  send(line: string): void; // one JSON line on stdin
  kill(): void;
}

// What the process reports: one stdout line at a time, and its end (also when it could not start).
export interface ChatEvents {
  line(text: string): void;
  exit(reason: string): void;
}

// The `claude` binary with its name already bound.
export type StartChat = (args: string[], env: Record<string, string>, events: ChatEvents) => ChatProcess;

export interface Chat {
  reply(text: string, onText: (delta: string) => void): Promise<string>; // resolves with the whole reply; rejects ChatFailed / ChatBusy
  close(): void;
}

// The CLI puts its working directory into what the model sees: Powerhour's own folder would leak into the persona,
// so the chat runs in a fresh empty one (`mkdtempSync` makes it: node_modules/@types/node/fs.d.ts:2221).
export function chatSpawnOptions(env: Record<string, string>): { env: Record<string, string>; cwd: string; windowsHide: true } {
  return { env, cwd: mkdtempSync(join(tmpdir(), "powerhour-chat-")), windowsHide: true };
}

export function claudeChatStart(): StartChat {
  return (args, env, events) => {
    const options = chatSpawnOptions(env);
    const child = spawn("claude", args, options);
    // An empty temp folder left behind by a failed delete is harmless, so the delete's own failure is not reported.
    const removeWorkingDir = (): void => void rm(options.cwd, { recursive: true, force: true }).catch(() => undefined);
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-ERROR_HEAD_CHARS)));
    createInterface({ input: child.stdout }).on("line", events.line);
    child.on("error", (error) => {
      removeWorkingDir();
      events.exit(`claude could not start: ${error.message}`);
    });
    child.on("close", (code) => {
      removeWorkingDir();
      events.exit(`claude exited with ${String(code)}: ${stderr.trim()}`);
    });
    child.stdin.on("error", () => undefined); // the child may be gone already; its exit says why
    return { send: (line) => void child.stdin.write(`${line}\n`), kill: () => void child.kill() };
  };
}

interface PendingReply {
  onText: (delta: string) => void;
  resolve: (reply: string) => void;
  reject: (error: ChatFailed) => void;
  timer: NodeJS.Timeout;
}

const textDelta = (event: Record<string, unknown>): string | null => {
  const inner = event.type === "stream_event" && isObject(event.event) ? event.event : null;
  const delta = inner !== null && isObject(inner.delta) ? inner.delta : null;
  return delta !== null && delta.type === "text_delta" && typeof delta.text === "string" ? delta.text : null;
};

function replyOf(result: Record<string, unknown>): { reply: string } | { error: ChatFailed } {
  if (result.is_error === true) return { error: new ChatFailed(`claude reported an error (${String(result.subtype)}): ${String(result.result).slice(0, ERROR_HEAD_CHARS)}`) };
  const reply = typeof result.result === "string" ? result.result.trim() : "";
  return reply === "" ? { error: new ChatFailed("claude answered with nothing") } : { reply };
}

// A process that is not running is started by the next reply, so one that died costs only its own turn.
export function createChat(start: StartChat, parentEnv: NodeJS.ProcessEnv, model: string, systemPrompt: string, timeoutMs: number): Chat {
  let running: ChatProcess | null = null;
  let generation = 0; // events of an older process are ignored
  let pending: PendingReply | null = null;

  function settle(outcome: { reply: string } | { error: ChatFailed }): void {
    if (pending === null) return;
    const done = pending;
    pending = null;
    clearTimeout(done.timer);
    if ("error" in outcome) done.reject(outcome.error);
    else done.resolve(outcome.reply);
  }

  // A turn that ends any way but its own `result` leaves the process unsure whose answer comes next: it goes.
  function abandon(error: ChatFailed): void {
    running?.kill();
    running = null;
    settle({ error });
  }

  function onLine(text: string): void {
    if (pending === null || text.trim() === "") return;
    let event: unknown;
    try {
      event = JSON.parse(text);
    } catch {
      abandon(new ChatFailed(`claude printed no JSON: ${text.trim().slice(0, ERROR_HEAD_CHARS)}`));
      return;
    }
    if (!isObject(event)) return;
    const delta = textDelta(event);
    if (delta !== null) pending.onText(delta);
    else if (event.type === "result") settle(replyOf(event));
  }

  function open(): ChatProcess {
    generation += 1;
    const mine = generation;
    running = start(chatArgs(model, systemPrompt), childEnv(parentEnv), {
      line: (text) => {
        if (mine === generation) onLine(text);
      },
      exit: (reason) => {
        if (mine !== generation) return;
        running = null;
        settle({ error: new ChatFailed(reason) });
      },
    });
    return running;
  }

  return {
    async reply(text, onText) {
      if (pending !== null) throw new ChatBusy("the last reply is still being written");
      const live = running ?? open();
      return new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => abandon(new ChatFailed(`claude gave no answer within ${timeoutMs / 1000} s`)), timeoutMs);
        pending = { onText, resolve, reject, timer };
        live.send(JSON.stringify({ type: "user", message: { role: "user", content: text } }));
      });
    },

    close() {
      abandon(new ChatFailed("the chat was closed"));
    },
  };
}
