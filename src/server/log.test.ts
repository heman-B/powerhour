import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// A child process: the hooks are global and the crash must really end a process.
function runLogged(file: string, body: string) {
  const script = `import { logToFile } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "log.ts")).href)};
logToFile(${JSON.stringify(file)});
${body}`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
}

describe("logToFile", () => {
  it("writes every console line to the file with a Berlin timestamp and the level, and still to the terminal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "powerhour-log-"));
    try {
      const file = join(dir, "data", "server.log");
      const run = runLogged(file, `console.log("Powerhour on", 4310); console.error("phone lost: %s", "device offline");`);
      assert.equal(run.status, 0);
      assert.match(run.stdout, /Powerhour on 4310/);
      assert.match(run.stderr, /phone lost: device offline/);
      const lines = readFileSync(file, "utf8").trimEnd().split("\n");
      assert.equal(lines.length, 2);
      assert.match(lines[0] ?? "", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} log Powerhour on 4310$/);
      assert.match(lines[1] ?? "", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} error phone lost: device offline$/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("appends a crash with its stack, and the process still crashes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "powerhour-log-"));
    try {
      const file = join(dir, "server.log");
      runLogged(file, `console.log("first run");`);
      const run = runLogged(file, `setTimeout(() => { throw new Error("database is locked"); });`);
      assert.notEqual(run.status, 0);
      assert.match(run.stderr, /database is locked/);
      const log = readFileSync(file, "utf8");
      assert.match(log, /log first run\n/);
      assert.match(log, /crash \(uncaughtException\) Error: database is locked\n {4}at /);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
