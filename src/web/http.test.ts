import assert from "node:assert/strict";
import { test } from "node:test";
import { getJson, readReason, reasonOf, sendJson } from "./http.ts";

interface SeenCall {
  url: string;
  init: RequestInit | undefined;
}

// The one process edge here is the global fetch: a fake answers, and the original comes back after.
async function withFetch<T>(answer: () => Response, run: (seen: SeenCall[]) => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const seen: SeenCall[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    seen.push({ url, init });
    return Promise.resolve(answer());
  }) as typeof fetch;
  try {
    return await run(seen);
  } finally {
    globalThis.fetch = original;
  }
}

test("reasonOf takes the reason from the server's JSON, else the raw text, else the status", () => {
  assert.equal(reasonOf('{"reason":"a callback needs a time"}', 400), "a callback needs a time");
  assert.equal(reasonOf("plain words", 500), "plain words");
  assert.equal(reasonOf('{"other":1}', 400), '{"other":1}');
  assert.equal(reasonOf("", 404), "the server answered 404");
});

test("readReason reads a refused response's JSON reason, and falls back to its status", async () => {
  assert.equal(await readReason(Response.json({ reason: "a turn is already running" }, { status: 409 })), "a turn is already running");
  assert.equal(await readReason(new Response("", { status: 502 })), "the server answered 502");
});

for (const method of ["POST", "PUT", "DELETE"] as const) {
  test(`sendJson ${method} sends the method, the body as JSON and the signal`, async () => {
    const abort = new AbortController();
    await withFetch(
      () => new Response(null, { status: 204 }),
      async (seen) => {
        const response = await sendJson(method, "/api/key", { key: "next" }, abort.signal);
        assert.equal(response.status, 204);
        assert.equal(seen.length, 1);
        assert.equal(seen[0]?.url, "/api/key");
        assert.equal(seen[0]?.init?.method, method);
        assert.deepEqual(seen[0]?.init?.headers, { "content-type": "application/json" });
        assert.equal(seen[0]?.init?.body, '{"key":"next"}');
        assert.equal(seen[0]?.init?.signal, abort.signal);
      },
    );
  });
}

test("getJson returns the parsed body of an answered GET", async () => {
  const answer = await withFetch(
    () => Response.json({ goal: 3 }),
    () => getJson<{ goal: number }>("/api/briefing"),
  );
  assert.deepEqual(answer, { goal: 3 });
});

test("getJson throws the server's reason when the GET is refused", async () => {
  await withFetch(
    () => Response.json({ reason: "internal error" }, { status: 500 }),
    async () => {
      await assert.rejects(getJson("/api/briefing"), /internal error/);
    },
  );
});
