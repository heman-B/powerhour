import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { CHAT_TIMEOUT_MS, CLAUDE_TIMEOUT_MS, ChatBusy, ChatFailed, chatArgs, chatSpawnOptions, createAsk, createChat } from "./claude.ts";
import type { Chat, ChatEvents, Spawn, SpawnOptions, SpawnResult, StartChat } from "./claude.ts";

const MODEL = "claude-sonnet-5-5";
const SCHEMA = { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] };

// What the CLI printed in the one real run, without the usage blocks.
const REAL_OUTPUT = JSON.stringify({
  duration_api_ms: 909, stop_reason: "tool_use", total_cost_usd: 0.0007871, permission_denials: [], terminal_reason: "completed",
  is_error: false, num_turns: 2, subtype: "success", api_error_status: null, result: '{"answer":"ok"}', structured_output: { answer: "ok" }, type: "result",
});

interface Seen {
  args: string[];
  options: SpawnOptions;
}

function fakeSpawn(result: SpawnResult | Error): { spawn: Spawn; seen: Seen[] } {
  const seen: Seen[] = [];
  const spawn: Spawn = async (args, options) => {
    seen.push({ args, options });
    if (result instanceof Error) throw result;
    return result;
  };
  return { spawn, seen };
}

const succeeded = (stdout: string): SpawnResult => ({ code: 0, stdout, stderr: "" });
const PARENT_ENV = { PATH: "C:\\bin", ANTHROPIC_API_KEY: "sk-secret", CLAUDECODE: "1", CLAUDECODE_ENTRYPOINT: "cli", HOME: "C:\\home\\x" };

describe("ask", () => {
  it("returns the CLI's structured_output", async () => {
    const { spawn } = fakeSpawn(succeeded(REAL_OUTPUT));
    assert.deepEqual(await createAsk(spawn, PARENT_ENV)(MODEL, "say ok", SCHEMA), { answer: "ok" });
  });

  it("starts `claude -p` with the flags, the model, the schema, and the prompt on stdin", async () => {
    const { spawn, seen } = fakeSpawn(succeeded(REAL_OUTPUT));
    await createAsk(spawn, PARENT_ENV)(MODEL, "Das Gespräch: …", SCHEMA);
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.args, [
      "-p", "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA), "--tools", "", "--no-session-persistence", "--setting-sources", "", "--model", MODEL,
    ]);
    assert.equal(seen[0]?.options.input, "Das Gespräch: …");
  });

  it("gives the child no API key and no CLAUDECODE* variable, and the two added ones", async () => {
    const { spawn, seen } = fakeSpawn(succeeded(REAL_OUTPUT));
    await createAsk(spawn, { ...PARENT_ENV, anthropic_api_key: "sk-lower", ANTHROPIC_AUTH_TOKEN: "t", Anthropic_Base_Url: "https://x", ClaudeCode_Foo: "x", CLAUDE_CODE_ENTRYPOINT: "cli", EMPTY: undefined })(MODEL, "p", SCHEMA);
    assert.deepEqual(seen[0]?.options.env, {
      PATH: "C:\\bin",
      HOME: "C:\\home\\x",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ENABLE_CLAUDEAI_MCP_SERVERS: "false",
    });
  });

  it("allows 120 s", async () => {
    const { spawn, seen } = fakeSpawn(succeeded(REAL_OUTPUT));
    await createAsk(spawn, PARENT_ENV)(MODEL, "p", SCHEMA);
    assert.equal(seen[0]?.options.timeoutMs, 120_000);
    assert.equal(CLAUDE_TIMEOUT_MS, 120_000);
  });

  it("throws when the output is not JSON", async () => {
    const { spawn } = fakeSpawn(succeeded("Sorry, something went wrong"));
    await assert.rejects(createAsk(spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /printed no JSON: Sorry/);
  });

  it("throws when the JSON has no structured_output, naming the subtype", async () => {
    const { spawn } = fakeSpawn(succeeded(JSON.stringify({ is_error: false, subtype: "success", result: "ok" })));
    await assert.rejects(createAsk(spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /no structured_output \(success\)/);
  });

  it("throws on a JSON array or null, which carry no result either", async () => {
    await assert.rejects(createAsk(fakeSpawn(succeeded("null")).spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /no structured_output/);
    await assert.rejects(createAsk(fakeSpawn(succeeded("[]")).spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /no structured_output/);
  });

  it("throws when the CLI reports an error, with its subtype", async () => {
    const stdout = JSON.stringify({ is_error: true, subtype: "error_max_structured_output_retries", result: "could not satisfy the schema", structured_output: { answer: "x" } });
    await assert.rejects(createAsk(fakeSpawn(succeeded(stdout)).spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /error_max_structured_output_retries.*could not satisfy/);
  });

  it("throws on a non-zero exit, with the CLI's stderr", async () => {
    const { spawn } = fakeSpawn({ code: 1, stdout: "", stderr: "Not logged in · Please run /login" });
    await assert.rejects(createAsk(spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /exited with 1: Not logged in/);
  });

  it("passes on the spawn's own failure (timeout, binary missing)", async () => {
    const { spawn } = fakeSpawn(new Error("claude did not finish within 120 s"));
    await assert.rejects(createAsk(spawn, PARENT_ENV)(MODEL, "p", SCHEMA), /within 120 s/);
  });
});

// --- the role-play chat ---

// The lines the CLI printed in the one real two-turn run, without the usage fields.
const delta = (text: string): string => JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
const finished = (text: string): string => JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text });
const NOISE = [
  JSON.stringify({ type: "system", subtype: "init" }),
  JSON.stringify({ type: "stream_event", event: { type: "message_start" } }),
  JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Guten Tag" }] } }),
  JSON.stringify({ type: "rate_limit_event" }),
];

interface Started {
  args: string[];
  env: Record<string, string>;
  events: ChatEvents;
  sent: string[];
  killed: boolean;
}

function fakeChatStart(): { start: StartChat; started: Started[] } {
  const started: Started[] = [];
  const start: StartChat = (args, env, events) => {
    const spawned: Started = { args, env, events, sent: [], killed: false };
    started.push(spawned);
    return { send: (line) => void spawned.sent.push(line), kill: () => void (spawned.killed = true) };
  };
  return { start, started };
}

const SYSTEM_PROMPT = "Du bist die Empfangsdame.\nAntworte kurz.";
const TIMEOUT_MS = 40;
const userLine = (text: string): string => JSON.stringify({ type: "user", message: { role: "user", content: text } });

describe("chat", () => {
  const chatOf = (start: StartChat, timeoutMs = CHAT_TIMEOUT_MS): Chat => createChat(start, PARENT_ENV, MODEL, SYSTEM_PROMPT, timeoutMs);

  it("starts `claude -p` with stream-json in and out, no tools, the model and the system prompt", () => {
    assert.deepEqual(chatArgs(MODEL, SYSTEM_PROMPT), [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
      "--tools", "", "--no-session-persistence", "--setting-sources", "", "--model", MODEL, "--system-prompt", SYSTEM_PROMPT,
    ]);
  });

  it("allows 60 s for a reply", () => {
    assert.equal(CHAT_TIMEOUT_MS, 60_000);
  });

  it("opens the process on the first reply with those args and no API key or CLAUDECODE* variable", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    assert.equal(started.length, 0, "nothing runs before the first turn");
    const reply = chat.reply("Guten Tag", () => undefined);
    assert.equal(started.length, 1);
    assert.deepEqual(started[0]?.args, chatArgs(MODEL, SYSTEM_PROMPT));
    assert.deepEqual(started[0]?.env, { PATH: "C:\\bin", HOME: "C:\\home\\x", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false" });
    started[0]?.events.line(finished("Ja?"));
    await reply;
  });

  it("sends my sentence as a stream-json user line, streams the deltas and resolves with the finished reply", async () => {
    const { start, started } = fakeChatStart();
    const heard: string[] = [];
    const reply = chatOf(start).reply("Worum geht's?", (text) => heard.push(text));
    assert.deepEqual(started[0]?.sent, [userLine("Worum geht's?")]);
    for (const line of [...NOISE, delta("Schulze "), delta("Haustechnik."), finished("Schulze Haustechnik.")]) started[0]?.events.line(line);
    assert.equal(await reply, "Schulze Haustechnik.");
    assert.deepEqual(heard, ["Schulze ", "Haustechnik."]);
  });

  it("goes on with the same process for the next turn", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const first = chat.reply("Eins", () => undefined);
    started[0]?.events.line(finished("A"));
    await first;
    const second = chat.reply("Zwei", () => undefined);
    started[0]?.events.line(finished("B"));
    assert.equal(await second, "B");
    assert.equal(started.length, 1);
    assert.deepEqual(started[0]?.sent, [userLine("Eins"), userLine("Zwei")]);
  });

  it("restarts a process that died between turns, on the next turn", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const first = chat.reply("Eins", () => undefined);
    started[0]?.events.line(finished("A"));
    await first;
    started[0]?.events.exit("claude exited with 1: crashed");
    const second = chat.reply("Zwei", () => undefined);
    assert.equal(started.length, 2);
    assert.deepEqual(started[1]?.args, chatArgs(MODEL, SYSTEM_PROMPT));
    assert.deepEqual(started[1]?.sent, [userLine("Zwei")]);
    started[1]?.events.line(finished("B"));
    assert.equal(await second, "B");
  });

  it("fails the reply a dying process was writing with its reason, and restarts on the turn after", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const lost = chat.reply("Eins", () => undefined);
    started[0]?.events.exit("claude exited with 1: Not logged in");
    await assert.rejects(lost, (error: unknown) => error instanceof ChatFailed && /exited with 1: Not logged in/.test(error.message));
    const again = chat.reply("Zwei", () => undefined);
    assert.equal(started.length, 2);
    started[1]?.events.line(finished("B"));
    assert.equal(await again, "B");
  });

  it("fails with the subtype when the CLI reports an error, and keeps the process for the next turn", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const failed = chat.reply("Eins", () => undefined);
    started[0]?.events.line(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "overloaded" }));
    await assert.rejects(failed, /error_during_execution.*overloaded/);
    assert.equal(started[0]?.killed, false);
    const next = chat.reply("Zwei", () => undefined);
    assert.equal(started.length, 1);
    started[0]?.events.line(finished("B"));
    await next;
  });

  it("fails when the CLI finishes with an empty reply", async () => {
    const { start, started } = fakeChatStart();
    const empty = chatOf(start).reply("Eins", () => undefined);
    started[0]?.events.line(finished("  "));
    await assert.rejects(empty, /answered with nothing/);
  });

  it("gives up on a reply that never comes: fails, kills the process and starts a new one on the next turn", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start, TIMEOUT_MS);
    await assert.rejects(chat.reply("Eins", () => undefined), /no answer within 0\.04 s/);
    assert.equal(started[0]?.killed, true);
    const again = chat.reply("Zwei", () => undefined);
    assert.equal(started.length, 2);
    started[1]?.events.line(finished("B"));
    assert.equal(await again, "B");
  });

  it("refuses a second reply while one is being written, and the first one still finishes", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const first = chat.reply("Eins", () => undefined);
    await assert.rejects(chat.reply("Zwei", () => undefined), ChatBusy);
    assert.deepEqual(started[0]?.sent, [userLine("Eins")]);
    started[0]?.events.line(finished("A"));
    assert.equal(await first, "A");
  });

  it("kills the process and fails the turn when the CLI prints something that is not JSON", async () => {
    const { start, started } = fakeChatStart();
    const failed = chatOf(start).reply("Eins", () => undefined);
    started[0]?.events.line("Error: something broke");
    await assert.rejects(failed, /printed no JSON: Error: something/);
    assert.equal(started[0]?.killed, true);
  });

  it("ignores what a killed process says after the next one has started", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start, TIMEOUT_MS);
    await assert.rejects(chat.reply("Eins", () => undefined), ChatFailed);
    const second = chat.reply("Zwei", () => undefined);
    started[0]?.events.line(finished("late answer to Eins"));
    started[0]?.events.exit("claude exited with 1");
    started[1]?.events.line(finished("B"));
    assert.equal(await second, "B");
  });

  it("close kills the process and fails a reply in flight", async () => {
    const { start, started } = fakeChatStart();
    const chat = chatOf(start);
    const open = chat.reply("Eins", () => undefined);
    chat.close();
    await assert.rejects(open, /chat was closed/);
    assert.equal(started[0]?.killed, true);
  });
});

describe("chat process options", () => {
  it("runs the chat in a fresh empty folder under the temp dir, a new one each time, with the env and a hidden window", () => {
    const env = { PATH: "C:\\bin" };
    const first = chatSpawnOptions(env);
    const second = chatSpawnOptions(env);
    try {
      assert.deepEqual([first.env, first.windowsHide], [env, true]);
      for (const options of [first, second]) {
        assert.equal(dirname(options.cwd), tmpdir());
        assert.ok(existsSync(options.cwd));
        assert.deepEqual(readdirSync(options.cwd), []);
      }
      assert.notEqual(first.cwd, second.cwd);
    } finally {
      rmSync(first.cwd, { recursive: true, force: true });
      rmSync(second.cwd, { recursive: true, force: true });
    }
  });
});
