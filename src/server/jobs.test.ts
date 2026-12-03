import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { BriefOutput, FixInput, FixOutput, JobRow, PrepInput, PrepOutput, ReviewInput, ReviewOutput, SessionRow, Tip, WorstInput, WorstOutput } from "../shared/types.ts";
import { wavHeader } from "./audio.ts";
import type { Calcom } from "./calcom.ts";
import { openDb } from "./db.ts";
import { createIcp } from "./icp.ts";
import {
  RETRY_DELAYS_MINUTES, STALE_RUNNING_MS, createJobHandlers, enqueueJob, enqueueSessionJob, enqueueTalkedCalls, enqueueWorstWhenReviewed, meFixNotes, offlineJobs,
  requeueStaleJobs, retryJob, runDueJobs, runNextJob, startSessionJobs,
} from "./jobs.ts";
import type { JobHandlers } from "./jobs.ts";
import { selectAll, selectOne } from "./picks.ts";
import { enqueuePrepJob, topUpPreps } from "./prep.ts";
import type { WhisperRun } from "./whisper.ts";

const T0 = "2026-12-02T09:00:00.000Z"; // Wednesday 10:00 Berlin
const MINUTE = 60_000;
const at = (ms: number): string => new Date(Date.parse(T0) + ms).toISOString();

function insert(db: DatabaseSync, table: string, values: Record<string, SQLInputValue>): number {
  const columns = Object.keys(values);
  return Number(db.prepare(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...Object.values(values)).lastInsertRowid);
}

const job = (db: DatabaseSync, id: number): JobRow => {
  const row = selectOne<JobRow>(db, "SELECT * FROM job WHERE id = ?", id);
  assert.ok(row !== undefined);
  return { ...row };
};

// Calls belong to one session (id 1, made on first use); a call outside a session says `session_id: null`.
function sessionId(db: DatabaseSync): number {
  db.prepare("INSERT OR IGNORE INTO session (id, started_at, icps, both_sides, state) VALUES (1, ?, '[]', 0, '{}')").run(T0);
  return 1;
}

const talkedCall = (db: DatabaseSync, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "call", {
    session_id: sessionId(db), e164: "+493023125678", direction: "out", started_at: "2026-12-01T09:00:00.000Z", answered_at: "2026-12-01T09:00:10.000Z",
    ended_at: "2026-12-01T09:03:40.000Z", result: "talked", ...over,
  });

const failing = (message: string): JobHandlers => ({
  transcribe: async () => Promise.reject(new Error(message)),
  review: async () => Promise.reject(new Error(message)),
  fix: async () => Promise.reject(new Error(message)),
  worst: async () => Promise.reject(new Error(message)),
  prep: async () => Promise.reject(new Error(message)),
  brief: async () => Promise.reject(new Error(message)),
});
const succeeding: JobHandlers = {
  transcribe: async () => undefined, review: async () => undefined, fix: async () => undefined, worst: async () => undefined, prep: async () => undefined, brief: async () => undefined,
};

describe("queue: retries", () => {
  it("retries a failing job after 1, 5 and 30 minutes, then marks it failed on the 4th failure", async () => {
    const db = openDb(":memory:");
    const callId = talkedCall(db);
    enqueueJob(db, "transcribe", callId, T0);
    let clock = T0;
    const now = (): string => clock;
    const handlers = failing("whisper exploded");

    assert.equal(await runNextJob(db, handlers, now), true);
    assert.deepEqual(job(db, 1), { ...job(db, 1), status: "queued", attempts: 1, next_at: at(1 * MINUTE), error: "whisper exploded" });

    clock = at(1 * MINUTE - 1);
    assert.equal(await runNextJob(db, handlers, now), false); // not due yet
    clock = at(1 * MINUTE);
    assert.equal(await runNextJob(db, handlers, now), true);
    assert.deepEqual([job(db, 1).status, job(db, 1).attempts, job(db, 1).next_at], ["queued", 2, at(1 * MINUTE + 5 * MINUTE)]);

    clock = at(6 * MINUTE);
    await runNextJob(db, handlers, now);
    assert.deepEqual([job(db, 1).status, job(db, 1).attempts, job(db, 1).next_at], ["queued", 3, at(6 * MINUTE + 30 * MINUTE)]);

    clock = at(36 * MINUTE);
    await runNextJob(db, handlers, now);
    assert.deepEqual([job(db, 1).status, job(db, 1).attempts, job(db, 1).next_at, job(db, 1).error], ["failed", 4, null, "whisper exploded"]);
    clock = at(24 * 60 * MINUTE);
    assert.equal(await runNextJob(db, handlers, now), false); // a failed job waits for the button
  });

  it("holds the retry delays the plan names", () => {
    assert.deepEqual([...RETRY_DELAYS_MINUTES], [1, 5, 30]);
  });

  it("stores a thrown non-Error as its text", async () => {
    const db = openDb(":memory:");
    enqueueJob(db, "transcribe", talkedCall(db), T0);
    await runNextJob(db, { ...succeeding, transcribe: async () => Promise.reject("plain text") }, () => T0);
    assert.equal(job(db, 1).error, "plain text");
  });

  it("marks a job done on success and clears next_at", async () => {
    const db = openDb(":memory:");
    enqueueJob(db, "transcribe", talkedCall(db), T0);
    await runNextJob(db, succeeding, () => at(5_000));
    assert.deepEqual([job(db, 1).status, job(db, 1).next_at, job(db, 1).error, job(db, 1).started_at], ["done", null, null, at(5_000)]);
  });

  it("fails a job that has no call, loudly, instead of running a handler on null", async () => {
    const db = openDb(":memory:");
    const session = insert(db, "session", { started_at: T0, icps: "[]", both_sides: 0, state: "{}" });
    insert(db, "job", { kind: "transcribe", session_id: session, next_at: T0 });
    await runNextJob(db, succeeding, () => T0);
    assert.match(job(db, 1).error ?? "", /has no call/);
  });
});

describe("queue: retry button", () => {
  it("queues a failed job again with its attempts reset and due now", async () => {
    const db = openDb(":memory:");
    enqueueJob(db, "review", talkedCall(db), T0);
    db.prepare("UPDATE job SET status = 'failed', attempts = 4, next_at = NULL, error = 'boom' WHERE id = 1").run();
    assert.equal(retryJob(db, 1, at(40 * MINUTE)), "queued");
    assert.deepEqual(
      [job(db, 1).status, job(db, 1).attempts, job(db, 1).next_at, job(db, 1).error],
      ["queued", 0, at(40 * MINUTE), null],
    );
    assert.equal(await runNextJob(db, succeeding, () => at(40 * MINUTE)), true);
  });

  it("answers unknown for a job that does not exist and not_failed for any other status", () => {
    const db = openDb(":memory:");
    enqueueJob(db, "review", talkedCall(db), T0);
    assert.equal(retryJob(db, 99, T0), "unknown");
    for (const status of ["queued", "running", "done"]) {
      db.prepare("UPDATE job SET status = ? WHERE id = 1").run(status);
      assert.equal(retryJob(db, 1, T0), "not_failed", status);
      assert.equal(job(db, 1).status, status);
    }
  });
});

describe("queue: start and header", () => {
  it("puts a job that has been running for more than 10 minutes back to queued, and leaves a younger one", () => {
    const db = openDb(":memory:");
    for (const startedMinutesAgo of [11, 10, 9]) {
      const id = insert(db, "job", { kind: "transcribe", call_id: talkedCall(db), status: "running", started_at: at(-startedMinutesAgo * MINUTE) });
      assert.equal(id, 11 - startedMinutesAgo + 1);
    }
    requeueStaleJobs(db, T0);
    assert.deepEqual(selectAll<{ status: string }>(db, "SELECT status FROM job ORDER BY id").map((row) => row.status), ["queued", "running", "running"]);
    assert.equal(STALE_RUNNING_MS, 10 * MINUTE);
  });

  it("counts only jobs that failed before and wait for a retry as offline", () => {
    const db = openDb(":memory:");
    const calls = [talkedCall(db), talkedCall(db), talkedCall(db), talkedCall(db), talkedCall(db)];
    const states: [string, number][] = [["queued", 0], ["queued", 2], ["failed", 4], ["running", 1], ["done", 1]];
    calls.forEach((callId, index) => insert(db, "job", { kind: "review", call_id: callId, status: states[index]?.[0] ?? "queued", attempts: states[index]?.[1] ?? 0 }));
    assert.equal(offlineJobs(db), 1);
  });

  it("queues each talked call's transcribe job once and nothing for other results", () => {
    const db = openDb(":memory:");
    const talked = talkedCall(db);
    const alreadyQueued = talkedCall(db);
    talkedCall(db, { result: "no_answer" });
    talkedCall(db, { result: null });
    enqueueJob(db, "transcribe", alreadyQueued, T0);
    enqueueTalkedCalls(db, at(MINUTE));
    enqueueTalkedCalls(db, at(2 * MINUTE));
    assert.deepEqual(
      selectAll<{ kind: string; call_id: number; next_at: string }>(db, "SELECT kind, call_id, next_at FROM job ORDER BY id").map((row) => ({ ...row })),
      [{ kind: "transcribe", call_id: alreadyQueued, next_at: T0 }, { kind: "transcribe", call_id: talked, next_at: at(MINUTE) }],
    );
  });

  it("queues no transcribe job for a conversation outside a session: it was never recorded", () => {
    const db = openDb(":memory:");
    const inSession = talkedCall(db);
    talkedCall(db, { session_id: null, direction: "in" });
    enqueueTalkedCalls(db, at(MINUTE));
    assert.deepEqual(selectAll<{ call_id: number }>(db, "SELECT call_id FROM job").map((row) => row.call_id), [inSession]);
  });

  it("does not queue a second job of the same kind for a call", () => {
    const db = openDb(":memory:");
    const callId = talkedCall(db);
    enqueueJob(db, "review", callId, T0);
    enqueueJob(db, "review", callId, at(MINUTE));
    assert.equal(selectAll<JobRow>(db, "SELECT * FROM job").length, 1);
  });
});

describe("queue: one job at a time", () => {
  it("runs due jobs in order, each finishing before the next starts", async () => {
    const db = openDb(":memory:");
    const calls = [talkedCall(db), talkedCall(db), talkedCall(db)];
    calls.forEach((callId) => enqueueJob(db, "transcribe", callId, T0));
    const log: string[] = [];
    let running = 0;
    const handlers: JobHandlers = {
      ...succeeding,
      transcribe: async (callId) => {
        running += 1;
        log.push(`start ${callId}`);
        assert.equal(running, 1);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push(`end ${callId}`);
        running -= 1;
      },
    };
    await runDueJobs(db, handlers, () => T0);
    assert.deepEqual(log, ["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
    assert.deepEqual(selectAll<{ status: string }>(db, "SELECT status FROM job").map((row) => row.status), ["done", "done", "done"]);
  });

  it("stops at a job that is waiting for its retry and still runs the ones behind it that are due", async () => {
    const db = openDb(":memory:");
    const first = talkedCall(db);
    const second = talkedCall(db);
    enqueueJob(db, "transcribe", first, T0);
    enqueueJob(db, "transcribe", second, T0);
    const ran: number[] = [];
    await runDueJobs(db, { ...succeeding, transcribe: async (callId) => { ran.push(callId); if (callId === first) throw new Error("later"); } }, () => T0);
    assert.deepEqual(ran, [first, second]); // the first fails once and waits 1 minute; the second goes on
    assert.deepEqual(selectAll<{ status: string }>(db, "SELECT status FROM job ORDER BY id").map((row) => row.status), ["queued", "done"]);
  });

  // The handlers log what ran; ids are the job's own (call id for call jobs, company id for preps).
  const orderRun = async (db: DatabaseSync): Promise<string[]> => {
    const ran: string[] = [];
    await runDueJobs(db, { ...succeeding, review: async (id) => void ran.push(`review ${id}`), transcribe: async (id) => void ran.push(`transcribe ${id}`), prep: async (id) => void ran.push(`prep ${id}`) }, () => T0);
    return ran;
  };
  const firm = (db: DatabaseSync): number => insert(db, "company", { name: "Firma", import_order: 1 });

  it("runs a prep before an older review: a dial seconds away outranks what is read after the hour", async () => {
    const db = openDb(":memory:");
    const call = talkedCall(db);
    const company = firm(db);
    insert(db, "job", { kind: "review", call_id: call });
    insert(db, "job", { kind: "prep", company_id: company });
    assert.deepEqual(await orderRun(db), [`prep ${company}`, `review ${call}`]);
  });

  it("runs two preps lowest id first", async () => {
    const db = openDb(":memory:");
    const [firstFirm, secondFirm] = [firm(db), firm(db)];
    insert(db, "job", { kind: "prep", company_id: firstFirm });
    insert(db, "job", { kind: "prep", company_id: secondFirm });
    assert.deepEqual(await orderRun(db), [`prep ${firstFirm}`, `prep ${secondFirm}`]);
  });

  it("without a prep queued, runs by id as before", async () => {
    const db = openDb(":memory:");
    const [firstCall, secondCall] = [talkedCall(db), talkedCall(db)];
    insert(db, "job", { kind: "transcribe", call_id: firstCall });
    insert(db, "job", { kind: "review", call_id: secondCall });
    assert.deepEqual(await orderRun(db), [`transcribe ${firstCall}`, `review ${secondCall}`]);
  });
});

// --- the two handlers, over a real db and real audio files, with whisper and the review function faked ---

const WHISPER_JSON = JSON.stringify({ transcription: [{ offsets: { from: 0, to: 2000 }, text: " Guten Tag" }] });
const fakeWhisper: WhisperRun = async (args) => {
  await writeFile(`${args[args.indexOf("-of") + 1] as string}.json`, WHISPER_JSON);
  return { code: 0, stderr: "" };
};

const reviewOutput = (over: Partial<ReviewOutput> = {}): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [], me_fix: [], next_steps: [],
  decision: "not_interested", reason: "kein Bedarf", callback_at: null, meeting_start: null, email_draft: null, summary: "Kein Bedarf", ...over,
});

// No key and no event type: the handlers never reach cal.com, and the http edge fails the test if one does.
const noCalcom: Calcom = {
  http: async () => Promise.reject(new Error("these tests never call cal.com")),
  apiKey: undefined,
  eventTypeId: () => null,
};

// The call handlers' tests never run the coaching or prep jobs.
const noCoaching = {
  fix: async (): Promise<FixOutput> => Promise.reject(new Error("fix is not run here")),
  worst: async (): Promise<WorstOutput> => Promise.reject(new Error("worst is not run here")),
  prep: async (): Promise<PrepOutput> => Promise.reject(new Error("prep is not run here")),
  brief: async (): Promise<BriefOutput> => Promise.reject(new Error("brief is not run here")),
  icpLibrary: (): string | null => null,
  founder: () => "",
  emailTips: (): Tip[] => [],
  tips: (): Tip[] => [],
  meetingTips: (): Tip[] => [],
};

describe("job handlers", () => {
  async function withWorld(work: (world: { db: DatabaseSync; dir: string; callId: number; inputs: ReviewInput[]; handlers: JobHandlers }) => Promise<void>, answer = reviewOutput()): Promise<void> {
    const dir = await mkdtemp(join(tmpdir(), "powerhour-jobs-"));
    try {
      const db = openDb(":memory:");
      const company = insert(db, "company", { name: "Firma Eins", import_order: 1, ad_title: "Elektriker (m/w/d)", ad_since: "2026-11-02" });
      const person = insert(db, "person", { company_id: company, name: "Anna Weber", role: "Geschäftsführerin" });
      const callId = talkedCall(db, { company_id: company, person_id: person, opener: "Kurzer Anlass" });
      await writeFile(join(dir, `${callId}-mic.wav`), wavHeader(0));
      const inputs: ReviewInput[] = [];
      const handlers = createJobHandlers({
        db, now: () => at(10 * MINUTE), audioDir: dir, whisper: fakeWhisper, whisperModel: "model.bin", calcom: noCalcom, ...noCoaching,
        review: async (input) => {
          inputs.push(input);
          return answer;
        },
      });
      await work({ db, dir, callId, inputs, handlers });
    } finally {
      await rm(dir, { recursive: true });
    }
  }

  const withMicSpeech = (dir: string, callId: number): Promise<void> => writeFile(join(dir, `${callId}-mic.wav`), Buffer.concat([wavHeader(4), Buffer.alloc(4)]));

  it("transcribe saves the three transcripts on the call and queues the review job", async () => {
    await withWorld(async ({ db, dir, callId, handlers }) => {
      await withMicSpeech(dir, callId);
      await handlers.transcribe(callId);
      const call = selectOne<{ transcript_mic: string; transcript_note: string; transcript_other: string | null }>(db, "SELECT * FROM call WHERE id = ?", callId);
      assert.deepEqual(JSON.parse(call?.transcript_mic ?? ""), [{ start: 0, end: 2, text: "Guten Tag" }]);
      assert.equal(call?.transcript_note, "[]");
      assert.equal(call?.transcript_other, null);
      assert.deepEqual(selectAll<JobRow>(db, "SELECT * FROM job").map((row) => [row.kind, row.call_id, row.status]), [["review", callId, "queued"]]);
      await handlers.transcribe(callId); // a rerun after a crash must not queue a second review
      assert.equal(selectAll<JobRow>(db, "SELECT * FROM job").length, 1);
    });
  });

  it("transcribe fails when whisper does, saving nothing and keeping the audio", async () => {
    await withWorld(async ({ db, dir, callId }) => {
      await withMicSpeech(dir, callId);
      const broken = createJobHandlers({
        db, now: () => T0, audioDir: dir, whisper: async () => ({ code: 1, stderr: "no GPU" }), whisperModel: "m", calcom: noCalcom, ...noCoaching, review: async () => reviewOutput(),
      });
      await assert.rejects(broken.transcribe(callId), /exited with 1/);
      assert.equal(selectOne<{ transcript_mic: string | null }>(db, "SELECT transcript_mic FROM call")?.transcript_mic, null);
      assert.equal(selectAll<JobRow>(db, "SELECT * FROM job").length, 0);
    });
  });

  it("review hands the model the call's card, history, talk time, opener and transcripts, and stores the row", async () => {
    await withWorld(async ({ db, callId, inputs, handlers }) => {
      const company = 1;
      const earlier = (day: string, summary: string | null, companyId = company): void => {
        const id = talkedCall(db, { company_id: companyId, started_at: `2026-11-${day}T09:00:00.000Z` });
        if (summary !== null) insert(db, "review", { call_id: id, ai: JSON.stringify(reviewOutput({ summary })), decision: "email", reason: "r" });
      };
      for (const day of ["10", "11", "12", "13", "14", "15"]) earlier(day, `Anruf ${day}`);
      earlier("16", null); // not reviewed: not in the history
      earlier("17", "anderes Unternehmen", insert(db, "company", { name: "Zwei", import_order: 2 }));
      earlier("05", "ganz früh"); // older than the five newest
      const later = talkedCall(db, { company_id: company, started_at: "2026-12-05T09:00:00.000Z" });
      insert(db, "review", { call_id: later, ai: JSON.stringify(reviewOutput({ summary: "später" })), decision: "email", reason: "r" });
      db.prepare("UPDATE call SET transcript_mic = ?, transcript_note = '[]', transcript_other = NULL WHERE id = ?").run('[{"start":0,"end":2,"text":"Guten Tag"}]', callId);

      await handlers.review(callId);

      assert.deepEqual(inputs, [
        {
          now: at(10 * MINUTE),
          card: { who: "Anna Weber, Geschäftsführerin, Firma Eins", fact: "Elektriker (m/w/d) since 2026-11-02", reason: null },
          founder: "",
          tips: [],
          emailTips: [],
          history: ["Anruf 15", "Anruf 14", "Anruf 13", "Anruf 12", "Anruf 11"],
          direction: "out",
          talkSeconds: 210,
          opener: "Kurzer Anlass",
          transcripts: { mic: [{ start: 0, end: 2, text: "Guten Tag" }], note: [], other: null },
        },
      ]);
      const stored = selectOne<{ decision: string; reason: string; status: string }>(db, "SELECT * FROM review WHERE call_id = ?", callId);
      assert.deepEqual([stored?.decision, stored?.reason, stored?.status], ["not_interested", "kein Bedarf", "pending"]);
    });
  });

  it("review does not ask the model again when the call already has its review", async () => {
    await withWorld(async ({ db, callId, inputs, handlers }) => {
      db.prepare("UPDATE call SET transcript_mic = '[]', transcript_note = '[]' WHERE id = ?").run(callId);
      await handlers.review(callId);
      await handlers.review(callId);
      assert.equal(inputs.length, 1);
      assert.equal(selectAll(db, "SELECT * FROM review").length, 1);
    });
  });

  it("review fails before the transcript exists and stores no row", async () => {
    await withWorld(async ({ db, callId, inputs, handlers }) => {
      await assert.rejects(handlers.review(callId), /not transcribed yet/);
      assert.equal(inputs.length, 0);
      assert.equal(selectAll(db, "SELECT * FROM review").length, 0);
    });
  });

  it("review through the queue: a model that throws keeps the transcripts, retries, and ends failed; the retry button runs it again", async () => {
    await withWorld(async ({ db, dir, callId }) => {
      await withMicSpeech(dir, callId);
      let modelWorks = false;
      const handlers = createJobHandlers({
        db, now: () => T0, audioDir: dir, whisper: fakeWhisper, whisperModel: "m", calcom: noCalcom, ...noCoaching,
        review: async () => (modelWorks ? reviewOutput() : Promise.reject(new Error("offline"))),
      });
      let clock = T0;
      enqueueTalkedCalls(db, clock);
      for (const minutes of [0, 0, 1, 6, 36]) {
        clock = at(minutes * MINUTE);
        await runDueJobs(db, handlers, () => clock);
      }
      const jobs = selectAll<JobRow>(db, "SELECT * FROM job ORDER BY id").map((row) => [row.kind, row.status, row.attempts, row.error]);
      assert.deepEqual(jobs, [["transcribe", "done", 0, null], ["review", "failed", 4, "offline"]]);
      assert.notEqual(selectOne<{ transcript_mic: string | null }>(db, "SELECT transcript_mic FROM call")?.transcript_mic, null);

      modelWorks = true;
      assert.equal(retryJob(db, 2, clock), "queued");
      await runDueJobs(db, handlers, () => clock);
      assert.equal(job(db, 2).status, "done");
      assert.equal(selectAll(db, "SELECT * FROM review").length, 1);
    });
  });
});

// --- the session jobs `fix` and `worst` ---

const MONDAY = "2026-11-30T09:00:00.000Z"; // 10:00 Berlin
const FRIDAY = "2026-11-27T09:00:00.000Z";
const THURSDAY = "2026-11-26T09:00:00.000Z";

const sessionAt = (db: DatabaseSync, startedAt: string, over: Record<string, SQLInputValue> = {}): number =>
  insert(db, "session", { started_at: startedAt, icps: "[]", both_sides: 0, state: "{}", ...over });

interface Reviewed {
  meFix?: string[];
  status?: string;
  transcribed?: boolean;
  moment?: string;
}

// A conversation of the session with its review (and, unless told otherwise, its transcripts).
function reviewedCall(db: DatabaseSync, session: number, over: Reviewed = {}): number {
  const startedAt = (db.prepare("SELECT started_at FROM session WHERE id = ?").get(session) as { started_at: string }).started_at;
  const callId = insert(db, "call", {
    session_id: session, e164: "+493023125678", direction: "out", started_at: startedAt, answered_at: startedAt, ended_at: startedAt, result: "talked",
    transcript_mic: over.transcribed === false ? null : JSON.stringify([{ start: 0, end: 2, text: over.moment ?? "Guten Tag" }]),
    transcript_note: over.transcribed === false ? null : "[]",
  });
  insert(db, "review", { call_id: callId, ai: JSON.stringify(reviewOutput({ me_fix: (over.meFix ?? []).map((line) => ({ line, tip_name: null })) })), decision: "email", reason: "r", status: over.status ?? "approved" });
  return callId;
}

const jobsOf = (db: DatabaseSync): unknown[] => selectAll<{ kind: string; call_id: number | null; session_id: number | null; status: string }>(db, "SELECT kind, call_id, session_id, status FROM job ORDER BY id").map((row) => ({ ...row }));

describe("session jobs: queueing", () => {
  it("queues a session job once per kind and session, with no call", () => {
    const db = openDb(":memory:");
    const first = sessionAt(db, MONDAY);
    const second = sessionAt(db, MONDAY);
    enqueueSessionJob(db, "fix", first, T0);
    enqueueSessionJob(db, "fix", first, at(MINUTE));
    enqueueSessionJob(db, "worst", first, T0);
    enqueueSessionJob(db, "fix", second, T0);
    assert.deepEqual(jobsOf(db), [
      { kind: "fix", call_id: null, session_id: first, status: "queued" },
      { kind: "worst", call_id: null, session_id: first, status: "queued" },
      { kind: "fix", call_id: null, session_id: second, status: "queued" },
    ]);
  });

  it("hands a fix or worst job its session id, and fails one that has no session loudly", async () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    enqueueSessionJob(db, "fix", session, T0);
    enqueueSessionJob(db, "worst", session, T0);
    const seen: string[] = [];
    await runDueJobs(db, { ...succeeding, fix: async (id) => void seen.push(`fix ${id}`), worst: async (id) => void seen.push(`worst ${id}`) }, () => T0);
    assert.deepEqual(seen, [`fix ${session}`, `worst ${session}`]);
    const call = talkedCall(db);
    insert(db, "job", { kind: "fix", call_id: call, next_at: T0 });
    await runNextJob(db, succeeding, () => T0);
    assert.match(job(db, 3).error ?? "", /has no session/);
  });

  it("refuses a kind the queue does not know", () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    assert.throws(() => insert(db, "job", { kind: "export", session_id: session }), /CHECK/);
  });
});

describe("prep jobs", () => {
  const OPENER_TIP: Tip = { file: "openers.md", name: "Permission opener", score: 3.4, text: "- **How it works:** Ask first." };
  const PRICING_TIP: Tip = { file: "pricing.md", name: "Anchor high", score: 3.9, text: "- **How it works:** Say the big number." };
  const PREP_OUTPUT: PrepOutput = {
    glance: [], gatekeeper_questions: [],
    reason: "Sie suchen Verstärkung.", opener: { words: "Guten Tag.", tip_name: OPENER_TIP.name }, objections: [],
    gatekeeper: { words: "Bitte durchstellen.", tip_name: OPENER_TIP.name }, talk_track: [], enough_for_track: false, facts_used: [],
  };

  // The firm, and the ICP "Handwerk" that matches every firm.
  const firmWith = (db: DatabaseSync): number => {
    createIcp(db, { name: "Handwerk", filter: { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] }, excluded: [], moveHere: [] }, T0);
    const id = insert(db, "company", { name: "Firma Eins", import_order: 1, ad_title: "Elektriker (m/w/d)" });
    insert(db, "number", { company_id: id, e164: "+493023125678", kind: "switchboard" });
    return id;
  };

  function handlersWith(db: DatabaseSync, prep: (input: PrepInput) => Promise<PrepOutput>, library: string | null = null): JobHandlers {
    return createJobHandlers({
      db, now: () => T0, audioDir: "unused", whisper: async () => Promise.reject(new Error("not run here")), whisperModel: "unused", calcom: noCalcom,
      review: async () => reviewOutput(), fix: noCoaching.fix, worst: noCoaching.worst, tips: () => [OPENER_TIP, PRICING_TIP], prep, icpLibrary: () => library, founder: () => "", emailTips: () => [],
      brief: noCoaching.brief, meetingTips: noCoaching.meetingTips,
    });
  }

  it("a job has exactly one owner: a call, a session or a company", () => {
    const db = openDb(":memory:");
    const company = firmWith(db);
    const session = sessionAt(db, MONDAY);
    assert.throws(() => insert(db, "job", { kind: "prep", company_id: company, session_id: session }), /CHECK/);
    assert.throws(() => insert(db, "job", { kind: "prep" }), /CHECK/);
    assert.equal(insert(db, "job", { kind: "prep", company_id: company }), 1);
  });

  it("hands a prep job its company id, and fails one that has no company loudly", async () => {
    const db = openDb(":memory:");
    const company = firmWith(db);
    enqueuePrepJob(db, company, T0);
    const seen: string[] = [];
    await runDueJobs(db, { ...succeeding, prep: async (id) => void seen.push(`prep ${id}`) }, () => T0);
    assert.deepEqual(seen, [`prep ${company}`]);
    insert(db, "job", { kind: "prep", session_id: sessionAt(db, MONDAY), next_at: T0 });
    await runNextJob(db, succeeding, () => T0);
    assert.match(job(db, 2).error ?? "", /has no company/);
  });

  it("a failing prep job is failed at once: no 1, 5, 30 minute ladder, its error kept, never run again by itself", async () => {
    const db = openDb(":memory:");
    enqueuePrepJob(db, firmWith(db), T0);
    assert.equal(await runNextJob(db, failing("Claude refused twice"), () => T0), true);
    assert.deepEqual([job(db, 1).status, job(db, 1).attempts, job(db, 1).next_at, job(db, 1).error], ["failed", 1, null, "Claude refused twice"]);
    assert.equal(await runNextJob(db, failing("again"), () => at(24 * 60 * MINUTE)), false);
    assert.equal(offlineJobs(db), 0);
  });

  it("with no session the handler's prep input carries no ICP section: the section is the firm's ICP in the newest session", async () => {
    const db = openDb(":memory:");
    const company = firmWith(db);
    const inputs: PrepInput[] = [];
    await handlersWith(db, async (input) => (inputs.push(input), PREP_OUTPUT), "### ICP Handwerk\nWir bieten A.").prep(company);
    assert.equal(inputs[0]?.icp, null);
  });

  it("the handler gives the model the firm's input from the db: the call files' tips only and the ICP section; the answer is stored", async () => {
    const db = openDb(":memory:");
    const company = firmWith(db);
    sessionAt(db, MONDAY, { icps: '["Handwerk"]' });
    const inputs: PrepInput[] = [];
    const handlers = handlersWith(db, async (input) => (inputs.push(input), PREP_OUTPUT), "# Library\n\n### ICP Handwerk\nWir bieten A.\n\n## Countries\nDE");
    await handlers.prep(company);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0]?.tips, [OPENER_TIP]);
    assert.equal(inputs[0]?.icp, "### ICP Handwerk\nWir bieten A.");
    assert.equal(inputs[0]?.record.company, "Firma Eins");
    assert.deepEqual(JSON.parse(selectOne<{ output: string }>(db, "SELECT output FROM prep WHERE company_id = ?", company)?.output ?? "null"), PREP_OUTPUT);
  });

  it("through the queue a model that refuses twice ends in one failed job, two asks and the 'no prep' row; the next top-up leaves the firm alone", async () => {
    const db = openDb(":memory:");
    const company = firmWith(db);
    let asked = 0;
    const handlers = handlersWith(db, async () => Promise.reject(new Error(`refused ${(asked += 1)}`)));
    topUpPreps(db, T0, 0, ["Handwerk"], { tips: [OPENER_TIP], library: null, founder: "" });
    assert.deepEqual(jobsOf(db), [{ kind: "prep", call_id: null, session_id: null, status: "queued" }]);
    await runDueJobs(db, handlers, () => T0);
    await runDueJobs(db, handlers, () => at(60 * MINUTE));
    assert.equal(asked, 2);
    assert.deepEqual([job(db, 1).status, job(db, 1).attempts, job(db, 1).error], ["failed", 1, "refused 2"]);
    assert.equal(selectOne<{ output: string | null }>(db, "SELECT output FROM prep WHERE company_id = ?", company)?.output, null);
    topUpPreps(db, T0, 0, ["Handwerk"], { tips: [OPENER_TIP], library: null, founder: "" });
    assert.equal(selectAll(db, "SELECT * FROM job").length, 1);
  });
});

describe("session jobs: the notes `fix` reads", () => {
  it("takes the me_fix lines of the day before, not of the same day or later", () => {
    const db = openDb(":memory:");
    const yesterday = sessionAt(db, "2026-12-01T09:00:00.000Z");
    reviewedCall(db, yesterday, { meFix: ["Ask first.", "Slow down."] });
    reviewedCall(db, yesterday, { meFix: ["Ask first."] });
    const today = sessionAt(db, T0);
    reviewedCall(db, today, { meFix: ["today's"] });
    const later = sessionAt(db, "2026-12-03T09:00:00.000Z");
    reviewedCall(db, later, { meFix: ["later"] });
    assert.deepEqual(meFixNotes(db, today), ["Ask first.", "Slow down.", "Ask first."]);
  });

  it("goes back past a weekend and past a day with no notes to the last day that has some, and takes only that day", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, THURSDAY), { meFix: ["older"] });
    const friday = sessionAt(db, FRIDAY);
    reviewedCall(db, friday, { meFix: [] });
    const fridayLate = sessionAt(db, "2026-11-27T14:00:00.000Z");
    reviewedCall(db, fridayLate, { meFix: ["Friday afternoon"] });
    const monday = sessionAt(db, MONDAY);
    assert.deepEqual(meFixNotes(db, monday), ["Friday afternoon"]);
  });

  it("has none when no earlier day has notes", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY), { meFix: [] });
    assert.deepEqual(meFixNotes(db, sessionAt(db, MONDAY)), []);
  });

  it("groups by the Berlin day: 23:30 UTC belongs to the next day", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, "2026-11-26T12:00:00.000Z"), { meFix: ["Thursday"] });
    reviewedCall(db, sessionAt(db, "2026-11-26T23:30:00.000Z"), { meFix: ["Berlin Friday"] }); // 00:30 on the 27th
    reviewedCall(db, sessionAt(db, "2026-11-27T10:00:00.000Z"), { meFix: ["Friday"] });
    assert.deepEqual(meFixNotes(db, sessionAt(db, MONDAY)), ["Friday", "Berlin Friday"]);
  });
});

describe("session jobs: start of a session", () => {
  it("queues `fix` on the day's first session when an earlier day left notes, and fixes the goal", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY, { ended_at: FRIDAY }), { meFix: ["Ask first."] });
    const monday = sessionAt(db, MONDAY);
    startSessionJobs(db, monday, MONDAY);
    assert.deepEqual(jobsOf(db), [{ kind: "fix", call_id: null, session_id: monday, status: "queued" }]);
    assert.equal(selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", monday)?.goal_conversations, 1); // Friday's one conversation is the whole history
  });

  it("queues nothing on the first session of a day with no notes before it, and no session before it at all", () => {
    const db = openDb(":memory:");
    const first = sessionAt(db, FRIDAY);
    startSessionJobs(db, first, FRIDAY);
    reviewedCall(db, first, { meFix: [] });
    const monday = sessionAt(db, MONDAY);
    startSessionJobs(db, monday, MONDAY);
    assert.deepEqual(jobsOf(db), []);
  });

  it("queues nothing on the second session of the day, a failed start or not", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY), { meFix: ["Ask first."] });
    const failedStart = sessionAt(db, MONDAY, { ended_at: MONDAY });
    startSessionJobs(db, failedStart, MONDAY);
    const second = sessionAt(db, "2026-11-30T11:00:00.000Z");
    startSessionJobs(db, second, "2026-11-30T11:00:00.000Z");
    assert.deepEqual(jobsOf(db), [{ kind: "fix", call_id: null, session_id: failedStart, status: "queued" }]);
  });

  it("counts the Berlin day: 00:30 Berlin after an evening session of the day before is a new day", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, "2026-11-26T17:00:00.000Z"), { meFix: ["Ask first."] });
    const lateNight = sessionAt(db, "2026-11-26T23:30:00.000Z"); // 00:30 on the 27th
    startSessionJobs(db, lateNight, "2026-11-26T23:30:00.000Z");
    assert.equal(jobsOf(db).length, 1);
  });

  it("is safe to run twice for the same session", () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY), { meFix: ["Ask first."] });
    const monday = sessionAt(db, MONDAY);
    startSessionJobs(db, monday, MONDAY);
    startSessionJobs(db, monday, MONDAY);
    assert.equal(jobsOf(db).length, 1);
  });
});

describe("session jobs: `worst` after the last card", () => {
  it("is queued when the last pending review of the session is settled", () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    const first = reviewedCall(db, session, { status: "approved" });
    const second = reviewedCall(db, session, { status: "pending" });
    enqueueWorstWhenReviewed(db, first, MONDAY);
    assert.deepEqual(jobsOf(db), []);
    db.prepare("UPDATE review SET status = 'changed' WHERE call_id = ?").run(second);
    enqueueWorstWhenReviewed(db, second, MONDAY);
    enqueueWorstWhenReviewed(db, second, MONDAY);
    assert.deepEqual(jobsOf(db), [{ kind: "worst", call_id: null, session_id: session, status: "queued" }]);
  });

  it("waits while a conversation of the session is still being transcribed or reviewed, but not for a job that failed", () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    const done = reviewedCall(db, session);
    const waiting = insert(db, "call", { session_id: session, e164: "+493023125678", direction: "out", started_at: MONDAY, result: "talked" });
    insert(db, "job", { kind: "transcribe", call_id: waiting, status: "running" });
    enqueueWorstWhenReviewed(db, done, MONDAY);
    assert.deepEqual(jobsOf(db).filter((row) => (row as { kind: string }).kind === "worst"), []);
    db.prepare("UPDATE job SET status = 'failed' WHERE call_id = ?").run(waiting);
    enqueueWorstWhenReviewed(db, done, MONDAY);
    assert.equal(jobsOf(db).filter((row) => (row as { kind: string }).kind === "worst").length, 1);
  });

  it("is not queued for a session with no review, or for a call outside a session or one that does not exist", () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    const noReview = insert(db, "call", { session_id: session, e164: "+493023125678", direction: "out", started_at: MONDAY, result: "talked" });
    const outside = talkedCall(db, { session_id: null });
    enqueueWorstWhenReviewed(db, noReview, MONDAY);
    enqueueWorstWhenReviewed(db, outside, MONDAY);
    enqueueWorstWhenReviewed(db, 999, MONDAY);
    assert.deepEqual(jobsOf(db), []);
  });

  it("looks at its own session only", () => {
    const db = openDb(":memory:");
    const settled = reviewedCall(db, sessionAt(db, FRIDAY), { status: "approved" });
    reviewedCall(db, sessionAt(db, MONDAY), { status: "pending" });
    enqueueWorstWhenReviewed(db, settled, MONDAY);
    assert.equal(jobsOf(db).length, 1);
  });
});

describe("session jobs: the handlers", () => {
  const TIPS: Tip[] = [{ file: "openers.md", name: "Permission opener", score: 3.4, text: "- **How it works:** Ask first." }];
  const FIX_OUTPUT: FixOutput = { fix: "Ask the permission question first.", tip_name: "Permission opener", why: "Two notes say so." };
  const WORST_OUTPUT: WorstOutput = { call_id: 1, moment: "Guten Tag", persona: "A busy roofer.", tip_name: null };

  function handlersFor(db: DatabaseSync, coach: { fix?: (input: FixInput) => Promise<FixOutput>; worst?: (input: WorstInput) => Promise<WorstOutput> }): JobHandlers {
    return createJobHandlers({
      db, now: () => MONDAY, audioDir: "unused", whisper: async () => Promise.reject(new Error("not run here")), whisperModel: "unused", calcom: noCalcom,
      review: async () => reviewOutput(), fix: coach.fix ?? noCoaching.fix, worst: coach.worst ?? noCoaching.worst, prep: noCoaching.prep,
      icpLibrary: noCoaching.icpLibrary, founder: noCoaching.founder, emailTips: noCoaching.emailTips, tips: () => TIPS, brief: noCoaching.brief, meetingTips: noCoaching.meetingTips,
    });
  }

  it("fix hands the model yesterday's notes and the tips, and stores its answer and the skill", async () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY), { meFix: ["Ask first.", "Slow down."] });
    const monday = sessionAt(db, MONDAY);
    const inputs: FixInput[] = [];
    const handlers = handlersFor(db, { fix: async (input) => (inputs.push(input), FIX_OUTPUT) });
    await handlers.fix(monday);
    assert.deepEqual(inputs, [{ founder: noCoaching.founder(), meFix: ["Ask first.", "Slow down."], tips: TIPS }]);
    const row = selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", monday);
    assert.deepEqual(JSON.parse(row?.fix ?? "null"), FIX_OUTPUT);
    assert.equal(row?.skill, FIX_OUTPUT.fix);
  });

  it("fix stores nothing when the model fails, and a rerun after it stored its answer does not ask again", async () => {
    const db = openDb(":memory:");
    reviewedCall(db, sessionAt(db, FRIDAY), { meFix: ["Ask first."] });
    const monday = sessionAt(db, MONDAY);
    await assert.rejects(handlersFor(db, { fix: async () => Promise.reject(new Error("offline")) }).fix(monday), /offline/);
    assert.equal(selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", monday)?.fix, null);
    let asked = 0;
    const handlers = handlersFor(db, { fix: async () => (asked += 1, FIX_OUTPUT) });
    await handlers.fix(monday);
    await handlers.fix(monday);
    assert.equal(asked, 1);
  });

  it("worst hands the model the session's reviewed, transcribed conversations and stores its answer", async () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    const first = reviewedCall(db, session, { moment: "Eins", meFix: ["a"] });
    const second = reviewedCall(db, session, { moment: "Zwei" });
    reviewedCall(db, session, { transcribed: false }); // reviewed but its transcripts are not there
    insert(db, "call", { session_id: session, e164: "+493023125678", direction: "out", started_at: MONDAY, result: "talked", transcript_mic: "[]", transcript_note: "[]" }); // not reviewed
    reviewedCall(db, sessionAt(db, FRIDAY), { moment: "Freitag" });
    const inputs: WorstInput[] = [];
    await handlersFor(db, { worst: async (input) => (inputs.push(input), WORST_OUTPUT) }).worst(session);
    assert.equal(inputs.length, 1);
    assert.deepEqual(inputs[0]?.tips, TIPS);
    assert.deepEqual(inputs[0]?.calls.map((call) => [call.callId, call.transcripts.mic[0]?.text, call.review.me_fix]), [[first, "Eins", [{ line: "a", tip_name: null }]], [second, "Zwei", []]]);
    assert.deepEqual(inputs[0]?.calls[0]?.transcripts, { mic: [{ start: 0, end: 2, text: "Eins" }], note: [], other: null });
    assert.deepEqual(JSON.parse(selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", session)?.worst ?? "null"), WORST_OUTPUT);
  });

  it("worst fails when the model does and does not ask again once it stored its answer", async () => {
    const db = openDb(":memory:");
    const session = sessionAt(db, MONDAY);
    reviewedCall(db, session);
    await assert.rejects(handlersFor(db, { worst: async () => Promise.reject(new Error("offline")) }).worst(session), /offline/);
    assert.equal(selectOne<SessionRow>(db, "SELECT * FROM session WHERE id = ?", session)?.worst, null);
    let asked = 0;
    const handlers = handlersFor(db, { worst: async () => (asked += 1, WORST_OUTPUT) });
    await handlers.worst(session);
    await handlers.worst(session);
    assert.equal(asked, 1);
  });

  it("a handler for a session that does not exist fails loudly", async () => {
    await assert.rejects(handlersFor(openDb(":memory:"), {}).fix(42), /session 42 not found/);
    await assert.rejects(handlersFor(openDb(":memory:"), {}).worst(42), /session 42 not found/);
  });
});
