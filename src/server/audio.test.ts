import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MIC_STALL_MS, MIN_FREE_BYTES, TAIL_GRACE_MS, TrackClosedError, createAudioStore, diskCheck, freeDiskBytes, wavHeader } from "./audio.ts";

// The header's own bytes are tested in shared/wav.test.ts; here only that the store writes it.
describe("disk check", () => {
  it("uses a 2 GB threshold", () => {
    assert.equal(MIN_FREE_BYTES, 2 * 1024 ** 3);
  });

  it("warns just under 2 GB free", () => {
    const check = diskCheck(MIN_FREE_BYTES - 1);
    assert.equal(check.status, "warn");
    assert.match(check.text, /only 2\.0 GB free/);
  });

  it("is ok at exactly 2 GB free", () => {
    assert.equal(diskCheck(MIN_FREE_BYTES).status, "ok");
  });
});

describe("audio store", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "powerhour-audio-"));
  });
  after(async () => {
    await rm(dir, { recursive: true });
  });

  const chunk = (value: number, samples = 4): Buffer => Buffer.alloc(samples * 2, value);

  it("appends chunks and wraps them into a WAV on close, replacing the PCM file", async () => {
    const store = createAudioStore(dir);
    await store.open(1, "mic", 1000);
    assert.equal(await store.append(1, "mic", 0, chunk(1), 2000), "written");
    assert.equal(await store.append(1, "mic", 1, chunk(2), 3000), "written");
    const wavPath = await store.close(1, "mic");
    const wav = await readFile(wavPath);
    assert.equal(wavPath, join(dir, "1-mic.wav"));
    assert.deepEqual(wav.subarray(0, 44), Buffer.from(wavHeader(16)));
    assert.deepEqual(wav.subarray(44), Buffer.concat([chunk(1), chunk(2)]));
    assert.ok(!(await readdir(dir)).includes("1-mic.pcm"));
  });

  it("writes a valid empty WAV for a track that got no audio", async () => {
    const store = createAudioStore(dir);
    await store.open(2, "note", 0);
    const wav = await readFile(await store.close(2, "note"));
    assert.deepEqual(wav, Buffer.from(wavHeader(0)));
  });

  it("ignores a repeated seq", async () => {
    const store = createAudioStore(dir);
    await store.open(3, "mic", 0);
    assert.equal(await store.append(3, "mic", 0, chunk(7), 1), "written");
    assert.equal(await store.append(3, "mic", 0, chunk(9), 2), "duplicate");
    const wav = await readFile(await store.close(3, "mic"));
    assert.deepEqual(wav.subarray(44), chunk(7));
  });

  it("ignores a seq repeated while its first write is still running", async () => {
    const store = createAudioStore(dir);
    await store.open(4, "mic", 0);
    const results = await Promise.all([store.append(4, "mic", 5, chunk(1), 1), store.append(4, "mic", 5, chunk(1), 1)]);
    assert.deepEqual(results.toSorted(), ["duplicate", "written"]);
    assert.equal((await readFile(await store.close(4, "mic"))).length, 44 + chunk(1).length);
  });

  it("refuses a chunk for a call whose track was never opened", async () => {
    const store = createAudioStore(dir);
    await assert.rejects(store.append(5, "mic", 0, chunk(1), 0), TrackClosedError);
  });

  it("refuses a chunk for a closed call", async () => {
    const store = createAudioStore(dir);
    await store.open(6, "mic", 0);
    await store.close(6, "mic");
    await assert.rejects(store.append(6, "mic", 0, chunk(1), 0), TrackClosedError);
  });

  it("refuses to close a track that is not open", async () => {
    await assert.rejects(createAudioStore(dir).close(7, "mic"), TrackClosedError);
  });

  it("refuses to open a track twice", async () => {
    const store = createAudioStore(dir);
    await store.open(8, "mic", 0);
    await assert.rejects(store.open(8, "mic", 0), /already open/);
    await store.close(8, "mic");
  });

  it("keeps the tracks of one call apart", async () => {
    const store = createAudioStore(dir);
    await store.open(9, "mic", 0);
    await assert.rejects(store.append(9, "note", 0, chunk(1), 0), TrackClosedError);
    await store.close(9, "mic");
  });

  it("lets the same seq be sent again after its write failed", async () => {
    const lostDir = join(dir, "vanishing");
    const store = createAudioStore(lostDir);
    await store.open(10, "mic", 0);
    await rm(lostDir, { recursive: true });
    await assert.rejects(store.append(10, "mic", 0, chunk(1), 1));
    await mkdir(lostDir);
    assert.equal(await store.append(10, "mic", 0, chunk(1), 2), "written");
  });

  it("measures how long a track has been silent, from its opening until the first chunk", async () => {
    assert.equal(MIC_STALL_MS, 3000);
    assert.equal(TAIL_GRACE_MS, 3000);
    const store = createAudioStore(dir);
    await store.open(11, "mic", 1000);
    assert.equal(store.silentMs(11, "mic", 3500), 2500);
    await store.append(11, "mic", 0, chunk(1), 4000);
    assert.equal(store.silentMs(11, "mic", 6000), 2000);
    await store.close(11, "mic");
    assert.equal(store.silentMs(11, "mic", 6000), null);
  });
});

describe("free disk", () => {
  it("reports a positive number of free bytes and creates the folder", async () => {
    const base = await mkdtemp(join(tmpdir(), "powerhour-free-"));
    try {
      assert.ok((await freeDiskBytes(join(base, "audio"))) > 0);
    } finally {
      await rm(base, { recursive: true });
    }
  });
});
