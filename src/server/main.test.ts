import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import type {
  BriefingAnswer, CoachOutput, EventTypesAnswer, IcpBody, IcpOverlap, ImportBody, ImportResult, KeyBody, MeetingAnswer, MeetingBody, ReportAnswer, ReportPeriod, ReportWriteAnswer, ReportWriteBody, Review, ReviewAnswer,
  ReviewBody, SessionBody, StartAnswer, Track, ViewState,
} from "../shared/types.ts";
import { TrackClosedError } from "./audio.ts";
import type { RetryOutcome } from "./jobs.ts";
import { CalcomFailed, MeetingBlocked } from "./calcom.ts";
import { ChatBusy, ChatFailed } from "./claude.ts";
import { openDb } from "./db.ts";
import { SAMPLE_RATE, WAV_HEADER_BYTES, wavHeader } from "../shared/wav.ts";
import { MAX_TURN_MS, PRE_ROLL_MS } from "../web/listen-whisper.ts";
import {
  HOST, MAX_ROLEPLAY_CHARS, MAX_UTTERANCE_BYTES, PORT, createApi, createCalendarApi, createCoachApi, createReportApi, createSpeechApi, listen, reviewRoutes, startServer, withCalendarCheck,
} from "./main.ts";
import type { CalendarRoutes, IcpRoutes, ImportFile, ReportRoutes, ReviewRoutes } from "./main.ts";
import { readCurrentOpener, saveCurrentOpener } from "./prep.ts";
import type { Roleplay } from "./roleplay.ts";
import type { Runner } from "./runner.ts";
import { WhisperFailed } from "./speech-in.ts";

const FAKE_BUNDLE ="console.log('fake bundle');";
const FAKE_STYLES = "body { margin: 0 }";

describe("server", () => {
  let distDir: string;
  let server: Server;
  let base: string;

  before(async () => {
    distDir = await mkdtemp(join(tmpdir(), "powerhour-dist-"));
    await writeFile(join(distDir, "app.js"), FAKE_BUNDLE);
    await writeFile(join(distDir, "app.css"), FAKE_STYLES);
    server = await startServer(0, distDir);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server.close();
    await rm(distDir, { recursive: true });
  });

  it("serves the page at / and it loads /app.js", async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(await response.text(), /src="\/app\.js"/);
  });

  it("links the stylesheet from the page", async () => {
    assert.match(await (await fetch(`${base}/`)).text(), /<link rel="stylesheet" href="\/app\.css">/);
  });

  it("serves the bundle at /app.js as JavaScript", async () => {
    const response = await fetch(`${base}/app.js`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/javascript/);
    assert.equal(await response.text(), FAKE_BUNDLE);
  });

  it("serves the styles at /app.css as CSS", async () => {
    const response = await fetch(`${base}/app.css`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/css/);
    assert.equal(await response.text(), FAKE_STYLES);
  });

  it("answers any other path with 404", async () => {
    const response = await fetch(`${base}/nope`);
    assert.equal(response.status, 404);
  });

  it("listens on 127.0.0.1 only", () => {
    assert.equal(HOST, "127.0.0.1");
    assert.equal((server.address() as AddressInfo).address, "127.0.0.1");
  });

  it("uses port 4310", () => {
    assert.equal(PORT, 4310);
  });
});

// The routes are checked against a stub runner: they only parse, validate and answer; what the runner does is runner.test.ts.
describe("api routes", () => {
  const ICPS = [{ name: "Handwerk", firms: 4 }, { name: "Steuerberater", firms: 1 }, { name: "Leer", firms: 0 }];
  const NO_FILTER = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };
  const PCM = Buffer.alloc(8, 1);
  const VIEW: ViewState = {
    screen: "start", checks: [], hour: null, phone: { ok: true, text: "phone connected" }, call: null, pause: null, pendingPause: null,
    hourEndsAfterCall: false, preparing: null, stats: null, ready: null, over: null, reviewSessionId: null, bothSides: false, alert: null, offlineJobs: 0,
  };
  const IMPORT_RESULT: ImportResult = { added: 2, updated: 1, keptBlocked: 0, merged: [], rejected: [], rejectedFile: null, missingColumns: ["note"], droppedNumbers: [] };

  const received = {
    sessions: [] as SessionBody[],
    keys: [] as KeyBody[],
    imports: [] as ImportBody[],
    icps: [] as string[], // every call the ICP routes made, "create Name" · "replace Name" · "remove Name"
    chunks: [] as { callId: number; track: Track; seq: number; bytes: number }[],
  };
  const listeners = new Set<(view: ViewState) => void>();
  let refusal: string | null = null;
  let audioFailure: Error | null = null;
  let importFailure: Error | null = null;

  const OVERLAP: IcpOverlap = { firms: [{ id: 3, name: "Alpha GmbH", city: "Chemnitz", icps: ["Handwerk", "Steuerberater"] }] };

  const START_ANSWER: StartAnswer = {
    icps: [
      { name: "Handwerk", filter: NO_FILTER, firms: 3, ready: 4, unknownSize: 1, leftOut: [] },
      { name: "Steuerberater", filter: { ...NO_FILTER, cities: ["Dresden"] }, firms: 1, ready: 0, unknownSize: 0, leftOut: [{ id: 3, name: "Alpha GmbH", city: "Chemnitz" }] },
    ],
    values: {
      industries: [{ value: "Metallbau", firms: 3 }], states: [], cities: [{ value: "Chemnitz", firms: 2 }, { value: "Dresden", firms: 1 }], countries: [],
      missing: { industry: 1, state: 4, city: 1, country: 4, employees: 2 },
    },
    unmatched: [{ id: 2, name: "Firma Zwei", city: "Dresden", employees: null }, { id: 4, name: "Firma Vier", city: null, employees: "40" }],
    checks: [{ name: "phone", status: "ok", text: "phone connected" }],
  };

  // The stored ICPs of the stub: create refuses a held name, replace and remove an unknown one, remove the one the open session holds.
  const storedIcps = new Set(["Handwerk", "Steuerberater"]);
  const icpRoutes: IcpRoutes = {
    create: (body) => {
      received.icps.push(`create ${body.name}`);
      if (storedIcps.has(body.name)) return "exists";
      storedIcps.add(body.name);
      return "created";
    },
    replace: (body) => {
      received.icps.push(`replace ${body.name}`);
      return storedIcps.has(body.name) ? "replaced" : "unknown";
    },
    overlap: (body) => {
      received.icps.push(`overlap ${body.name}`);
      return OVERLAP;
    },
    remove: (name) => {
      received.icps.push(`remove ${name}`);
      if (!storedIcps.has(name)) return "unknown";
      return name === "Handwerk" ? "in_use" : "deleted";
    },
  };

  const importFile: ImportFile = (body) => {
    received.imports.push(body);
    if (importFailure !== null) throw importFailure;
    return IMPORT_RESULT;
  };

  const runner: Runner = {
    view: () => VIEW,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    icps: () => ICPS,
    resume: async () => undefined,
    closeForExit: async () => undefined,
    startAnswer: async () => START_ANSWER,
    begin: async (body) => {
      received.sessions.push(body);
      return refusal === null ? { view: { ...VIEW, screen: "ringing" } } : { refused: refusal };
    },
    key: async (body) => {
      received.keys.push(body);
    },
    audio: async (callId, track, seq, pcm) => {
      if (audioFailure !== null) throw audioFailure;
      received.chunks.push({ callId, track, seq, bytes: pcm.length });
    },
    tick: async () => undefined,
    runJobs: async () => undefined,
    start: () => undefined,
    stop: () => undefined,
  };

  const REVIEW: Review = {
    callId: 7, startedAt: "2026-12-02T09:00:00.000Z", who: "Anna Weber, Firma Eins", e164: "+493023125678", direction: "out", talkSeconds: 210,
    noteMissing: false, audioPartial: false, transcripts: null, ai: null, decision: "email", reason: "will Mail", callbackAt: null, status: "pending", blocked: false, job: null, meeting: null, brief: null,
  };
  const ANSWER: ReviewAnswer = {
    stats: { goal: null, conversations: 1, dials: 4, pickUpRate: 0.25, pauses: [], blocks: [], perIcp: [{ icp: "Handwerk", dials: 4, conversations: 1 }] },
    conversations: [REVIEW],
    noAnswers: 3,
    worst: null,
  };
  const reviewed = { answers: [] as number[], applied: [] as { callId: number; body: ReviewBody }[], retried: [] as number[] };
  let retryOutcome: RetryOutcome = "queued";
  const reviews: ReviewRoutes = {
    answer: (sessionId) => {
      reviewed.answers.push(sessionId);
      return sessionId === 5 ? ANSWER : null;
    },
    apply: (callId, body) => {
      reviewed.applied.push({ callId, body });
      return callId === 7 ? { ...REVIEW, status: body.action === "approve" ? "approved" : "changed" } : null;
    },
    retry: (jobId) => {
      reviewed.retried.push(jobId);
      return jobId === 3 ? retryOutcome : "unknown";
    },
  };

  let server: Server;
  let base: string;

  before(async () => {
    const api = createApi(runner, importFile, reviews, icpRoutes);
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) response.writeHead(404).end("not found");
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const postAudio = (path: string, body: Buffer<ArrayBuffer>): Promise<Response> => fetch(`${base}${path}`, { method: "POST", body });

  it("POST /api/session starts the session with the chosen ICPs and answers the view", async () => {
    const response = await post("/api/session", { icps: ["Steuerberater", "Handwerk"], bothSides: true });
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as ViewState).screen, "ringing");
    assert.deepEqual(received.sessions, [{ icps: ["Steuerberater", "Handwerk"], bothSides: true }]);
  });

  it("POST /api/session answers 409 with the reason when the runner refuses", async () => {
    refusal = "no phone found";
    const response = await post("/api/session", { icps: ["Handwerk"], bothSides: false });
    refusal = null;
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { reason: "no phone found" });
  });

  const badSessions: [string, unknown, RegExp][] = [
    ["a missing icps", { bothSides: true }, /icps must be a non-empty list/],
    ["icps that is not a list", { icps: "Handwerk", bothSides: true }, /icps must be a non-empty list/],
    ["an empty icps list", { icps: [], bothSides: true }, /icps must be a non-empty list/],
    ["an ICP that is not text", { icps: [4], bothSides: true }, /non-empty text/],
    ["an empty ICP", { icps: ["Handwerk", "  "], bothSides: true }, /non-empty text/],
    ["an ICP that is not stored, named in the reason", { icps: ["Handwerk", "Anwalt"], bothSides: true }, /^ICP "Anwalt" does not exist$/],
    ["a stored ICP that matches no firm, named in the reason", { icps: ["Handwerk", "Leer"], bothSides: true }, /^ICP "Leer" matches no firm: change its filter or import a list$/],
    ["an ICP listed twice", { icps: ["Handwerk", "Handwerk"], bothSides: true }, /"Handwerk" is listed twice/],
    ["a missing bothSides", { icps: ["Handwerk"] }, /bothSides/],
    ["a bothSides that is not true/false", { icps: ["Handwerk"], bothSides: "yes" }, /bothSides/],
    ["a body that names a number instead of ICPs", { number: "+493023125678", bothSides: true }, /icps must be a non-empty list/],
    ["a body that is not JSON", "{nope", /valid JSON/],
    ["a body that is not an object", "[1]", /JSON object/],
  ];
  for (const [name, body, reason] of badSessions) {
    it(`POST /api/session answers 400 with a reason for ${name}, and the runner never hears of it`, async () => {
      const sessionsBefore = received.sessions.length;
      const response = await post("/api/session", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.equal(received.sessions.length, sessionsBefore);
    });
  }

  it("POST /api/import hands the csv, and nothing else, to the importer and answers its counts", async () => {
    received.imports.length = 0;
    const response = await post("/api/import", { csv: "name;phone\nA;030 1\n" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), IMPORT_RESULT);
    assert.deepEqual(received.imports, [{ csv: "name;phone\nA;030 1\n" }]);
  });

  it("POST /api/import ignores an icp a stale client still sends: the file is never labelled", async () => {
    received.imports.length = 0;
    assert.equal((await post("/api/import", { icp: "Handwerk", csv: "x" })).status, 200);
    assert.deepEqual(received.imports, [{ csv: "x" }]);
  });

  it("POST /api/import answers 400 with the importer's own words when it refuses the file", async () => {
    importFailure = new Error("no phone column: the file needs one of switchboard, phone_direct, phone_mobile");
    const response = await post("/api/import", { csv: "name\nA\n" });
    importFailure = null;
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { reason: "no phone column: the file needs one of switchboard, phone_direct, phone_mobile" });
  });

  const badImports: [string, unknown, RegExp][] = [
    ["a missing csv", {}, /csv must be/],
    ["a csv that is not text", { csv: ["a"] }, /csv must be/],
    ["a body that is not JSON", "{nope", /valid JSON/],
  ];
  for (const [name, body, reason] of badImports) {
    it(`POST /api/import answers 400 for ${name}, and the importer never hears of it`, async () => {
      const importsBefore = received.imports.length;
      const response = await post("/api/import", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.equal(received.imports.length, importsBefore);
    });
  }

  it("POST /api/import takes a body of 2 MB (the audio routes keep their 1 MB cap) and refuses one over 20 MB", async () => {
    received.imports.length = 0;
    assert.equal((await post("/api/import", { csv: "x".repeat(2 * 1024 * 1024) })).status, 200);
    const tooBig = await post("/api/import", { csv: "x".repeat(20 * 1024 * 1024) });
    assert.equal(tooBig.status, 400);
    assert.match(((await tooBig.json()) as { reason: string }).reason, /larger than 20971520 bytes/);
    assert.equal(received.imports.length, 1);
    assert.equal((await post("/api/session", { icps: ["Handwerk"], bothSides: "x".repeat(1024 * 1024) })).status, 400);
  });

  it("POST /api/key hands every valid key to the runner and answers 204", async () => {
    received.keys.length = 0;
    const valid: [unknown, KeyBody][] = [
      [{ key: "hangup" }, { key: "hangup" }],
      [{ key: "mute" }, { key: "mute" }],
      [{ key: "voicemail" }, { key: "voicemail" }],
      [{ key: "agreed" }, { key: "agreed" }],
      [{ key: "resume" }, { key: "resume" }],
      [{ key: "next" }, { key: "next" }],
      [{ key: "digit", value: "#" }, { key: "digit", value: "#" }],
      [{ key: "pause", value: "  lunch  " }, { key: "pause", value: "lunch" }],
    ];
    for (const [body] of valid) assert.equal((await post("/api/key", body)).status, 204);
    assert.deepEqual(received.keys, valid.map(([, expected]) => expected));
  });

  const badKeys: [string, unknown][] = [
    ["an unknown key", { key: "explode" }],
    ["a missing key", {}],
    ["a digit without a value", { key: "digit" }],
    ["a digit that is not a digit", { key: "digit", value: "12" }],
    ["a pause without a reason", { key: "pause" }],
    ["a pause with a blank reason", { key: "pause", value: "   " }],
  ];
  for (const [name, body] of badKeys) {
    it(`POST /api/key answers 400 for ${name}`, async () => {
      const keysBefore = received.keys.length;
      assert.equal((await post("/api/key", body)).status, 400);
      assert.equal(received.keys.length, keysBefore);
    });
  }

  it("POST /api/audio hands the chunk to the runner and answers 204", async () => {
    received.chunks.length = 0;
    assert.equal((await postAudio("/api/audio/7/note?seq=3", PCM)).status, 204);
    assert.deepEqual(received.chunks, [{ callId: 7, track: "note", seq: 3, bytes: 8 }]);
  });

  it("POST /api/audio answers 400 for a track that does not exist", async () => {
    assert.equal((await postAudio("/api/audio/1/bass?seq=0", PCM)).status, 400);
  });

  it("POST /api/audio answers 400 without a seq, with a bad seq, and with a body that is not whole samples", async () => {
    assert.equal((await postAudio("/api/audio/1/mic", PCM)).status, 400);
    assert.equal((await postAudio("/api/audio/1/mic?seq=-1", PCM)).status, 400);
    assert.equal((await postAudio("/api/audio/1/mic?seq=0", Buffer.alloc(3))).status, 400);
    assert.equal((await postAudio("/api/audio/1/mic?seq=0", Buffer.alloc(0))).status, 400);
  });

  it("POST /api/audio answers 409 for a call that is not recording", async () => {
    audioFailure = new TrackClosedError("audio track 1-mic is not open");
    const response = await postAudio("/api/audio/1/mic?seq=0", PCM);
    audioFailure = null;
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { reason: "audio track 1-mic is not open" });
  });

  it("answers 500 without internals when the runner fails unexpectedly", async (context) => {
    context.mock.method(console, "error", () => undefined);
    audioFailure = new Error("disk full at C:\\secret\\path");
    const response = await postAudio("/api/audio/1/mic?seq=0", PCM);
    audioFailure = null;
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { reason: "internal error" });
  });

  it("GET /api/start answers the runner's start answer whole: ICPs, values, unmatched and the checks", async () => {
    const response = await fetch(`${base}/api/start`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), START_ANSWER);
  });

  const BODY: IcpBody = {
    name: "Maler", filter: { employeesMin: 10, employeesMax: 50, industries: ["Malerei"], states: [], cities: ["Chemnitz"], countries: [] }, excluded: [4, 9], moveHere: [2],
  };
  const sendTo = (path: string, method: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
  const send = (method: string, body: unknown): Promise<Response> => sendTo("/api/icp", method, body);

  it("POST /api/icp creates the ICP and answers ok", async () => {
    received.icps.length = 0;
    const response = await send("POST", BODY);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(received.icps, ["create Maler"]);
  });

  it("POST /api/icp trims the name and passes only the filter's own fields, excluded and moveHere on", async () => {
    const seen: IcpBody[] = [];
    const create = icpRoutes.create;
    icpRoutes.create = (body) => (seen.push(body), create(body));
    await send("POST", { name: "  Tischler  ", filter: { ...BODY.filter, ignored: "x" }, excluded: [4, 9], moveHere: [2], extra: 1 });
    icpRoutes.create = create;
    assert.deepEqual(seen, [{ name: "Tischler", filter: BODY.filter, excluded: [4, 9], moveHere: [2] }]);
  });

  it("PUT /api/icp passes excluded and moveHere on", async () => {
    const seen: IcpBody[] = [];
    const replace = icpRoutes.replace;
    icpRoutes.replace = (body) => (seen.push(body), replace(body));
    await send("PUT", { ...BODY, name: "Steuerberater" });
    icpRoutes.replace = replace;
    assert.deepEqual(seen, [{ ...BODY, name: "Steuerberater" }]);
  });

  it("POST /api/icp/overlap answers 200 with the routes' answer, for a stored and for a new name", async () => {
    received.icps.length = 0;
    for (const name of ["Steuerberater", "Neu"]) {
      const response = await sendTo("/api/icp/overlap", "POST", { ...BODY, name });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), OVERLAP);
    }
    assert.deepEqual(received.icps, ["overlap Steuerberater", "overlap Neu"]);
  });

  it("POST /api/icp answers 409 with the name when it is held, and the stored ICP stays", async () => {
    const response = await send("POST", { ...BODY, name: "Steuerberater" });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { reason: 'ICP "Steuerberater" exists' });
  });

  it("PUT /api/icp replaces the filter and answers ok", async () => {
    received.icps.length = 0;
    const response = await send("PUT", { ...BODY, name: "Steuerberater" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(received.icps, ["replace Steuerberater"]);
  });

  it("PUT /api/icp answers 404 for a name that is not stored", async () => {
    const response = await send("PUT", { ...BODY, name: "Gibt es nicht" });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { reason: 'ICP "Gibt es nicht" does not exist' });
  });

  it("DELETE /api/icp removes the ICP and answers ok", async () => {
    received.icps.length = 0;
    const response = await send("DELETE", { name: "Steuerberater" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.deepEqual(received.icps, ["remove Steuerberater"]);
  });

  it("DELETE /api/icp answers 404 for an unknown name", async () => {
    const response = await send("DELETE", { name: "Gibt es nicht" });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { reason: 'ICP "Gibt es nicht" does not exist' });
  });

  it("DELETE /api/icp answers 409 while the running session uses the ICP", async () => {
    const response = await send("DELETE", { name: "Handwerk" });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { reason: 'ICP "Handwerk" is used by the running session' });
  });

  const badIcps: [string, unknown, RegExp][] = [
    ["a missing name", { filter: BODY.filter }, /name must be a non-empty text/],
    ["a name that is not text", { name: 5, filter: BODY.filter }, /name must be a non-empty text/],
    ["a name that is blank", { name: "   ", filter: BODY.filter }, /name must be a non-empty text/],
    ["a missing filter", { name: "Maler" }, /filter must be an object/],
    ["a filter that is a list", { name: "Maler", filter: [] }, /filter must be an object/],
    ["a filter that is null", { name: "Maler", filter: null }, /filter must be an object/],
    ["a missing employeesMin", { name: "Maler", filter: { ...BODY.filter, employeesMin: undefined } }, /employeesMin must be null or a whole number/],
    ["an employeesMin that is text", { name: "Maler", filter: { ...BODY.filter, employeesMin: "10" } }, /employeesMin must be null or a whole number/],
    ["an employeesMax that is negative", { name: "Maler", filter: { ...BODY.filter, employeesMax: -1 } }, /employeesMax must be null or a whole number/],
    ["an employeesMax with a fraction", { name: "Maler", filter: { ...BODY.filter, employeesMax: 2.5 } }, /employeesMax must be null or a whole number/],
    ["a minimum above the maximum", { name: "Maler", filter: { ...BODY.filter, employeesMin: 51, employeesMax: 50 } }, /employeesMin must not be larger than employeesMax/],
    ["industries that is not a list", { name: "Maler", filter: { ...BODY.filter, industries: "Malerei" } }, /industries must be a list of texts/],
    ["a states list holding a number", { name: "Maler", filter: { ...BODY.filter, states: ["Sachsen", 3] } }, /states must be a list of texts/],
    ["a missing cities list", { name: "Maler", filter: { ...BODY.filter, cities: undefined } }, /cities must be a list of texts/],
    ["countries that is null", { name: "Maler", filter: { ...BODY.filter, countries: null } }, /countries must be a list of texts/],
    ["a missing excluded", { name: "Maler", filter: BODY.filter, moveHere: [] }, /excluded must be a list of firm ids/],
    ["an excluded that is not a list", { ...BODY, excluded: 4 }, /excluded must be a list of firm ids/],
    ["an excluded that is null", { ...BODY, excluded: null }, /excluded must be a list of firm ids/],
    ["an excluded holding text", { ...BODY, excluded: [4, "9"] }, /excluded must be a list of firm ids/],
    ["an excluded holding a fraction", { ...BODY, excluded: [1.5] }, /excluded must be a list of firm ids/],
    ["an excluded holding zero", { ...BODY, excluded: [0] }, /excluded must be a list of firm ids/],
    ["an excluded holding a negative id", { ...BODY, excluded: [-3] }, /excluded must be a list of firm ids/],
    ["a missing moveHere", { name: "Maler", filter: BODY.filter, excluded: [] }, /moveHere must be a list of firm ids/],
    ["a moveHere that is not a list", { ...BODY, moveHere: "2" }, /moveHere must be a list of firm ids/],
    ["a moveHere holding null", { ...BODY, moveHere: [null] }, /moveHere must be a list of firm ids/],
    ["a moveHere holding zero", { ...BODY, moveHere: [0] }, /moveHere must be a list of firm ids/],
    ["a firm in both excluded and moveHere", { ...BODY, excluded: [4, 9], moveHere: [2, 9] }, /firm 9 cannot be both left out and moved here/],
    ["a body that is not JSON", "{nope", /valid JSON/],
  ];
  const writers: [string, string][] = [["POST", "/api/icp"], ["PUT", "/api/icp"], ["POST", "/api/icp/overlap"]];
  for (const [name, body, reason] of badIcps) {
    for (const [method, path] of writers) {
      it(`${method} ${path} answers 400 for ${name}, and nothing is written`, async () => {
        received.icps.length = 0;
        const response = await sendTo(path, method, body);
        assert.equal(response.status, 400);
        assert.match(((await response.json()) as { reason: string }).reason, reason);
        assert.deepEqual(received.icps, []);
      });
    }
  }

  it("POST /api/icp accepts a filter with open bounds and empty lists (it matches every firm)", async () => {
    const response = await send("POST", { name: "Alle", filter: NO_FILTER, excluded: [], moveHere: [] });
    assert.equal(response.status, 200);
  });

  it("DELETE /api/icp answers 400 for a missing, non-text or blank name", async () => {
    received.icps.length = 0;
    for (const body of [{}, { name: 4 }, { name: "  " }]) {
      const response = await send("DELETE", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, /name must be a non-empty text/);
    }
    assert.deepEqual(received.icps, []);
  });

  it("GET /api/events sends the current view at once, then every pushed view, and unsubscribes on close", async () => {
    const events = new AbortController();
    const stream = await fetch(`${base}/api/events`, { signal: events.signal });
    assert.match(stream.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = stream.body?.getReader() as ReadableStreamDefaultReader<Uint8Array>;
    let buffered = "";
    const nextView = async (): Promise<ViewState> => {
      while (!buffered.includes("\n\n")) {
        const { value } = await reader.read();
        buffered += new TextDecoder().decode(value);
      }
      const end = buffered.indexOf("\n\n");
      const message = buffered.slice(0, end);
      buffered = buffered.slice(end + 2);
      assert.match(message, /^data: /);
      return JSON.parse(message.slice("data: ".length)) as ViewState;
    };

    assert.deepEqual(await nextView(), VIEW);
    for (const listener of listeners) listener({ ...VIEW, screen: "talking" });
    assert.equal((await nextView()).screen, "talking");

    events.abort();
    for (let waited = 0; listeners.size > 0 && waited < 50; waited++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(listeners.size, 0);
  });

  it("GET /api/review/:sessionId answers the session's review", async () => {
    const response = await fetch(`${base}/api/review/5`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), ANSWER);
  });

  it("GET /api/review/:sessionId answers 404 for an unknown session", async () => {
    const response = await fetch(`${base}/api/review/6`);
    assert.equal(response.status, 404);
    assert.match(((await response.json()) as { reason: string }).reason, /session 6 not found/);
  });

  it("POST /api/review/:callId approves, and answers the updated review", async () => {
    reviewed.applied.length = 0;
    const response = await post("/api/review/7", { action: "approve" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...REVIEW, status: "approved" });
    assert.deepEqual(reviewed.applied, [{ callId: 7, body: { action: "approve" } }]);
  });

  it("POST /api/review/:callId changes every decision, with the reason trimmed, and a callback with its time", async () => {
    reviewed.applied.length = 0;
    for (const decision of ["email", "meeting", "not_interested", "do_not_call"]) {
      assert.equal((await post("/api/review/7", { action: "change", decision, reason: "  weil  " })).status, 200);
    }
    const callback = await post("/api/review/7", { action: "change", decision: "callback", reason: "Donnerstag", callbackAt: "2026-12-03T09:00:00+01:00" });
    assert.equal(callback.status, 200);
    assert.deepEqual(((await callback.json()) as Review).status, "changed");
    assert.deepEqual(reviewed.applied.map((entry) => entry.body), [
      { action: "change", decision: "email", reason: "weil" },
      { action: "change", decision: "meeting", reason: "weil" },
      { action: "change", decision: "not_interested", reason: "weil" },
      { action: "change", decision: "do_not_call", reason: "weil" },
      { action: "change", decision: "callback", reason: "Donnerstag", callbackAt: "2026-12-03T09:00:00+01:00" },
    ]);
  });

  it("POST /api/review/:callId answers 404 for an unknown call or a review that is not there yet", async () => {
    const response = await post("/api/review/8", { action: "approve" });
    assert.equal(response.status, 404);
    assert.match(((await response.json()) as { reason: string }).reason, /call 8 not found/);
  });

  const badReviews: [string, unknown, RegExp][] = [
    ["a missing action", {}, /action must be/],
    ["an unknown action", { action: "delete" }, /action must be/],
    ["a change without a decision", { action: "change", reason: "x" }, /decision must be one of/],
    ["a change with an unknown decision", { action: "change", decision: "maybe", reason: "x" }, /decision must be one of/],
    ["a change without a reason", { action: "change", decision: "email" }, /reason must be/],
    ["a change with a blank reason", { action: "change", decision: "email", reason: "   " }, /reason must be/],
    ["a change whose reason is not text", { action: "change", decision: "email", reason: 4 }, /reason must be/],
    ["a callback without callbackAt", { action: "change", decision: "callback", reason: "x" }, /callbackAt must be/],
    ["a callback whose callbackAt is not text", { action: "change", decision: "callback", reason: "x", callbackAt: 1764748800 }, /callbackAt must be/],
    ["a callback whose callbackAt is no ISO time", { action: "change", decision: "callback", reason: "x", callbackAt: "Donnerstag um neun" }, /callbackAt must be/],
    ["a callback whose callbackAt has no time zone", { action: "change", decision: "callback", reason: "x", callbackAt: "2026-12-03T09:00:00" }, /callbackAt must be/],
    ["a callback whose callbackAt is not a date", { action: "change", decision: "callback", reason: "x", callbackAt: "2026-13-03T09:00:00Z" }, /callbackAt must be/],
    ["a callbackAt with the decision email", { action: "change", decision: "email", reason: "x", callbackAt: "2026-12-03T09:00:00Z" }, /callbackAt belongs to the decision callback/],
    ["a null callbackAt with the decision do_not_call", { action: "change", decision: "do_not_call", reason: "x", callbackAt: null }, /callbackAt belongs to the decision callback/],
    ["a body that is not JSON", "{nope", /valid JSON/],
  ];
  for (const [name, body, reason] of badReviews) {
    it(`POST /api/review/:callId answers 400 for ${name}, and nothing is applied`, async () => {
      const appliedBefore = reviewed.applied.length;
      const response = await post("/api/review/7", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.equal(reviewed.applied.length, appliedBefore);
    });
  }

  it("POST /api/retry/:jobId answers 204 and queues the job again", async () => {
    reviewed.retried.length = 0;
    retryOutcome = "queued";
    assert.equal((await post("/api/retry/3", {})).status, 204);
    assert.deepEqual(reviewed.retried, [3]);
  });

  it("POST /api/retry/:jobId answers 404 for an unknown job and 409 for a job that has not failed", async () => {
    const unknown = await post("/api/retry/4", {});
    assert.equal(unknown.status, 404);
    assert.match(((await unknown.json()) as { reason: string }).reason, /job 4 not found/);
    retryOutcome = "not_failed";
    const running = await post("/api/retry/3", {});
    retryOutcome = "queued";
    assert.equal(running.status, 409);
    assert.match(((await running.json()) as { reason: string }).reason, /job 3 has not failed/);
  });

  it("falls through for paths that are not API routes", async () => {
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/key`)).status, 404);
    assert.equal((await fetch(`${base}/api/retry/3`)).status, 404); // GET: only POST retries
    assert.equal((await fetch(`${base}/api/review/abc`)).status, 404);
  });
});

// The calendar routes parse, validate and map failures to statuses; what cal.com does is calcom.test.ts.
describe("calendar routes", () => {
  const TYPES: EventTypesAnswer = { eventTypes: [{ id: 42, title: "Kennenlernen", lengthInMinutes: 30 }], selected: null };
  const BOOKED: MeetingAnswer = { booked: { start: "2026-12-03T08:00:00.000Z", email: "anna@example.com" } };
  const chosen: number[] = [];
  const meetings: { callId: number; body: MeetingBody }[] = [];
  let failure: Error | null = null;

  const calendar: CalendarRoutes = {
    eventTypes: async () => {
      if (failure !== null) throw failure;
      return TYPES;
    },
    chooseEventType: (id) => void chosen.push(id),
    meeting: async (callId, body) => {
      meetings.push({ callId, body });
      if (failure !== null) throw failure;
      return callId === 7 ? BOOKED : null;
    },
  };

  let server: Server;
  let base: string;

  before(async () => {
    const api = createCalendarApi(calendar);
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) response.writeHead(404).end("not found");
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("GET /api/calcom/event-types answers the choices and the picked one", async () => {
    const response = await fetch(`${base}/api/calcom/event-types`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), TYPES);
  });

  it("answers 409 with the reason when the key or event type is missing, and 502 when cal.com fails", async () => {
    failure = new MeetingBlocked("cal.com key missing");
    const blocked = await fetch(`${base}/api/calcom/event-types`);
    failure = new CalcomFailed("cal.com refused the event types (401): invalid key");
    const failed = await fetch(`${base}/api/calcom/event-types`);
    failure = null;
    assert.equal(blocked.status, 409);
    assert.deepEqual(await blocked.json(), { reason: "cal.com key missing" });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { reason: "cal.com refused the event types (401): invalid key" });
  });

  it("POST /api/setting/calcom-event-type stores the id and answers 204", async () => {
    chosen.length = 0;
    assert.equal((await post("/api/setting/calcom-event-type", { id: 42 })).status, 204);
    assert.deepEqual(chosen, [42]);
  });

  const badEventTypes: [string, unknown][] = [
    ["a missing id", {}],
    ["an id that is text", { id: "42" }],
    ["an id of 0", { id: 0 }],
    ["a fractional id", { id: 1.5 }],
    ["a body that is not JSON", "{nope"],
  ];
  for (const [name, body] of badEventTypes) {
    it(`POST /api/setting/calcom-event-type answers 400 for ${name}, and nothing is stored`, async () => {
      chosen.length = 0;
      assert.equal((await post("/api/setting/calcom-event-type", body)).status, 400);
      assert.deepEqual(chosen, []);
    });
  }

  it("POST /api/meeting/:callId hands the checked body to the calendar and answers what it answered", async () => {
    meetings.length = 0;
    const response = await post("/api/meeting/7", { email: " anna@example.com ", start: "2026-12-03T09:00:00+01:00" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), BOOKED);
    assert.equal((await post("/api/meeting/7", {})).status, 200);
    assert.deepEqual(meetings, [
      { callId: 7, body: { email: "anna@example.com", start: "2026-12-03T09:00:00+01:00" } },
      { callId: 7, body: {} },
    ]);
  });

  it("POST /api/meeting/:callId answers 404 for a call without a review", async () => {
    const response = await post("/api/meeting/8", {});
    assert.equal(response.status, 404);
    assert.match(((await response.json()) as { reason: string }).reason, /call 8 not found/);
  });

  const badMeetings: [string, unknown, RegExp][] = [
    ["an email that is not an address", { email: "anna" }, /email must be an address/],
    ["a start without a time zone", { start: "2026-12-03T09:00:00" }, /start must be an ISO 8601 time with a time zone/],
    ["a body that is not JSON", "{nope", /valid JSON/],
    ["a body that is not an object", "[1]", /JSON object/],
  ];
  for (const [name, body, reason] of badMeetings) {
    it(`POST /api/meeting/:callId answers 400 for ${name}, and the calendar never hears of it`, async () => {
      meetings.length = 0;
      const response = await post("/api/meeting/7", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.deepEqual(meetings, []);
    });
  }

  it("POST /api/meeting/:callId answers 409 when no invite can go out and 502 when cal.com fails", async () => {
    failure = new MeetingBlocked("the invite for this call was already sent (2026-12-02T09:00:00.000Z)");
    const blocked = await post("/api/meeting/7", {});
    failure = new CalcomFailed("cal.com could not be reached: ECONNRESET");
    const failed = await post("/api/meeting/7", {});
    failure = null;
    assert.equal(blocked.status, 409);
    assert.match(((await blocked.json()) as { reason: string }).reason, /already sent/);
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { reason: "cal.com could not be reached: ECONNRESET" });
  });

  it("falls through for paths that are not calendar routes", async () => {
    assert.equal((await fetch(`${base}/api/meeting/7`)).status, 404); // GET: only POST books
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await post("/api/meeting/abc", {})).status, 404);
  });

  it("withCalendarCheck adds the cal.com line after the runner's own checks and keeps the rest of the runner", async () => {
    const own: StartAnswer = {
      icps: [{ name: "Handwerk", filter: { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] }, firms: 2, ready: 4, unknownSize: 0, leftOut: [] }],
      values: { industries: [], states: [], cities: [], countries: [], missing: { industry: 0, state: 0, city: 0, country: 0, employees: 0 } },
      unmatched: [],
      checks: [{ name: "phone", status: "ok", text: "phone connected" }],
    };
    const runner = {
      startAnswer: async (): Promise<StartAnswer> => own,
      icps: (): { name: string; firms: number }[] => [{ name: "Handwerk", firms: 4 }],
    };
    const wrapped = withCalendarCheck(runner, () => ({ name: "cal.com key", status: "warn", text: "cal.com key missing: the meeting buttons do not work until this is fixed" }));
    const answer = await wrapped.startAnswer();
    assert.deepEqual([answer.icps, answer.values, answer.unmatched], [own.icps, own.values, own.unmatched]);
    assert.deepEqual(answer.checks.map((check) => [check.name, check.status]), [["phone", "ok"], ["cal.com key", "warn"]]);
    assert.deepEqual(wrapped.icps(), [{ name: "Handwerk", firms: 4 }]);
  });
});

// The briefing and role-play routes parse, validate and map failures to statuses; what they say is knowledge.test.ts and claude.test.ts.
describe("coach routes", () => {
  const BRIEFING: BriefingAnswer = {
    goal: 4,
    skill: "Ask the permission question first.",
    ownReminders: ["Tonality matters more than words."],
    tips: [{ file: "openers.md", name: "Permission opener", score: 3.4, text: "- **How it works:** Ask first." }],
    personalFix: { why: "Two notes say so.", tip: null },
  };
  const COACHING: CoachOutput = { went_well: [{ line: "Ruhig", tip_name: null }], fix: [{ line: "Frage stellen", tip_name: null }], verdict: null };

  type Turn = Roleplay["turn"];
  type End = Roleplay["end"];
  const heard = { turns: [] as { mode: string; text: string }[], ends: [] as string[] };
  let turn: Turn = async () => ({ reply: "Ja?" });
  let end: End = async () => ({ coaching: COACHING });
  const roleplay: Roleplay = {
    turn: (mode, text, onText) => {
      heard.turns.push({ mode, text });
      return turn(mode, text, onText);
    },
    end: (mode) => {
      heard.ends.push(mode);
      return end(mode);
    },
  };

  let server: Server;
  let base: string;

  before(async () => {
    const api = createCoachApi({ briefing: () => BRIEFING, roleplay });
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) response.writeHead(404).end("not found");
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    heard.turns.length = 0;
    heard.ends.length = 0;
    turn = async () => ({ reply: "Ja?" });
    end = async () => ({ coaching: COACHING });
  });

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("GET /api/briefing answers the briefing", async () => {
    const response = await fetch(`${base}/api/briefing`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), BRIEFING);
  });

  it("POST /api/roleplay answers the reply as text and hands the checked turn to the role-play", async () => {
    turn = async (_mode, _text, onText) => {
      onText("Schulze ");
      onText("Haustechnik.");
      return { reply: "Schulze Haustechnik." };
    };
    const response = await post("/api/roleplay", { mode: "practice", text: "  Guten Tag  " });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await response.text(), "Schulze Haustechnik.");
    assert.deepEqual(heard.turns, [{ mode: "practice", text: "Guten Tag" }]);
  });

  it("streams: the first words arrive while the reply is still being written", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    turn = async (_mode, _text, onText) => {
      onText("Schulze ");
      await gate;
      onText("Haustechnik.");
      return { reply: "Schulze Haustechnik." };
    };
    const response = await post("/api/roleplay", { mode: "replay", text: "Hallo" });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.equal(decoder.decode(first.value), "Schulze ");
    release();
    let rest = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) rest += decoder.decode(chunk.value);
    assert.equal(rest, "Haustechnik.");
  });

  it("answers a reply the CLI gave whole, with no deltas, as the same text", async () => {
    turn = async () => ({ reply: "Nur ein Satz." });
    assert.equal(await (await post("/api/roleplay", { mode: "practice", text: "Hallo" })).text(), "Nur ein Satz.");
  });

  it("POST /api/roleplay with end answers the coaching as JSON", async () => {
    const response = await post("/api/roleplay", { mode: "practice", end: true });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), COACHING);
    assert.deepEqual(heard.ends, ["practice"]);
    assert.deepEqual(heard.turns, []);
  });

  it("answers 409 with the reason when the role-play refuses a turn or the end", async () => {
    turn = async () => ({ refused: "the replay is not ready" });
    end = async () => ({ refused: "no role-play is running" });
    const refusedTurn = await post("/api/roleplay", { mode: "replay", text: "Hallo" });
    const refusedEnd = await post("/api/roleplay", { mode: "replay", end: true });
    assert.equal(refusedTurn.status, 409);
    assert.deepEqual(await refusedTurn.json(), { reason: "the replay is not ready" });
    assert.equal(refusedEnd.status, 409);
    assert.deepEqual(await refusedEnd.json(), { reason: "no role-play is running" });
  });

  it("answers 502 when claude fails before the first word, 409 when the last reply is still running", async () => {
    turn = async () => Promise.reject(new ChatFailed("claude exited with 1: Not logged in"));
    const failed = await post("/api/roleplay", { mode: "practice", text: "Hallo" });
    assert.equal(failed.status, 502);
    assert.deepEqual(await failed.json(), { reason: "claude exited with 1: Not logged in" });
    turn = async () => Promise.reject(new ChatBusy("the last reply is still being written"));
    const busy = await post("/api/roleplay", { mode: "practice", text: "Hallo" });
    assert.equal(busy.status, 409);
    assert.deepEqual(await busy.json(), { reason: "the last reply is still being written" });
    end = async () => Promise.reject(new ChatFailed("claude is down"));
    assert.equal((await post("/api/roleplay", { mode: "practice", end: true })).status, 502);
  });

  it("cuts the stream when claude fails after the first words, so the browser learns the reply broke off", async (context) => {
    context.mock.method(console, "error", () => undefined);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    turn = async (_mode, _text, onText) => {
      onText("Schul");
      await gate;
      throw new ChatFailed("claude exited with 1");
    };
    const response = await post("/api/roleplay", { mode: "practice", text: "Hallo" });
    assert.equal(response.status, 200);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), "Schul");
    release();
    await assert.rejects(reader.read());
  });

  const badBodies: [string, unknown, RegExp][] = [
    ["a missing mode", { text: "Hallo" }, /mode must be/],
    ["an unknown mode", { mode: "drill", text: "Hallo" }, /mode must be/],
    ["a mode that is not text", { mode: 1, text: "Hallo" }, /mode must be/],
    ["neither text nor end", { mode: "practice" }, /text must be a non-empty text/],
    ["text that is not text", { mode: "practice", text: 5 }, /text must be a non-empty text/],
    ["blank text", { mode: "practice", text: "   " }, /text must be a non-empty text/],
    ["text longer than a turn", { mode: "practice", text: "x".repeat(MAX_ROLEPLAY_CHARS + 1) }, /at most 1000 characters/],
    ["end that is not true", { mode: "practice", end: false }, /end must be true/],
    ["end together with text", { mode: "practice", end: true, text: "Hallo" }, /either text or end/],
    ["a body that is not JSON", "{nope", /valid JSON/],
    ["a body that is not an object", "[1]", /JSON object/],
  ];
  for (const [name, body, reason] of badBodies) {
    it(`POST /api/roleplay answers 400 for ${name}, and the role-play never hears of it`, async () => {
      const response = await post("/api/roleplay", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.deepEqual([heard.turns, heard.ends], [[], []]);
    });
  }

  it("takes a turn of exactly the longest allowed length", async () => {
    assert.equal(MAX_ROLEPLAY_CHARS, 1000);
    assert.equal((await post("/api/roleplay", { mode: "practice", text: "x".repeat(MAX_ROLEPLAY_CHARS) })).status, 200);
  });

  it("falls through for paths that are not coach routes", async () => {
    assert.equal((await fetch(`${base}/api/roleplay`)).status, 404); // GET: only POST speaks
    assert.equal((await post("/api/briefing", {})).status, 404); // POST: only GET reads
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  });
});

// The report routes parse, validate and map failures to statuses; the numbers and the file rules are report.test.ts and knowledge.test.ts.
describe("report routes", () => {
  const COUNTS = { dials: 6, answered: 4, pastMark: 2, conversations: 3, meetings: 1, doNotCall: 1 };
  const REPORT: ReportAnswer = {
    from: "2026-11-28",
    to: "2026-12-04",
    total: COUNTS,
    perIcp: [{ name: "Handwerk", ...COUNTS }],
    perDaypart: [],
    perRole: [{ name: null, ...COUNTS }],
    perOpener: [],
    objections: [{ said: "Kein Interesse", myAnswer: "Darf ich eine Frage stellen?", times: 1, meetings: 1 }],
    spam: [{ date: "2026-12-01", dials: 2, pickedUp: 2, rate: 1, baseline: null, flagged: false }],
    tone: [{ sessionId: 1, startedAt: "2026-12-01T07:00:00.000Z", down: 1, total: 2, callsMissingAudio: 0 }],
    opener: { current: null, choices: [] },
    weak: { weeks: [{ from: "2026-11-28", to: "2026-12-04", calls: 1, roleplays: 0 }], spots: [{ tip: "Ask first", perWeek: [1], total: 1 }], gaps: [] },
    where: { from: "2026-11-07", to: "2026-12-04", minDials: 30, perIndustry: [{ name: "Spedition", ...COUNTS, rank: null }], perArea: [], perSize: [], perLine: [{ name: "direct line", ...COUNTS, rank: null }] },
  };

  const written: ReportWriteBody[] = [];
  const periods: ReportPeriod[] = [];
  let answer: ReportWriteAnswer = { written: true };
  let failure: Error | null = null;
  const db = openDb(":memory:"); // the opener setting lives in a real table, so "stored" and "gone" are read back, not assumed
  const OPENER_NAMES = ["Permission opener", "Pattern interrupt"];
  const routes: ReportRoutes = {
    report: async (period) => {
      periods.push(period);
      if (failure !== null) throw failure;
      return REPORT;
    },
    write: (body) => {
      written.push(body);
      if (failure !== null) throw failure;
      return answer;
    },
    openerChoices: () => OPENER_NAMES,
    chooseOpener: (name) => saveCurrentOpener(db, name),
  };

  let server: Server;
  let base: string;

  before(async () => {
    const api = createReportApi(routes);
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) response.writeHead(404).end("not found");
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    written.length = 0;
    periods.length = 0;
    answer = { written: true };
    failure = null;
    saveCurrentOpener(db, null);
  });

  const post = (path: string, body: unknown): Promise<Response> =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

  it("POST /api/setting/current-opener stores an eligible tip's name and answers 204", async () => {
    const response = await post("/api/setting/current-opener", { name: "Pattern interrupt" });
    assert.equal(response.status, 204);
    assert.equal(readCurrentOpener(db), "Pattern interrupt");
  });

  it("POST /api/setting/current-opener with null removes the setting, and answers 204 also when none was set", async () => {
    saveCurrentOpener(db, "Permission opener");
    assert.equal((await post("/api/setting/current-opener", { name: null })).status, 204);
    assert.equal(readCurrentOpener(db), null);
    assert.equal(db.prepare("SELECT count(*) AS n FROM setting WHERE key = 'current_opener'").get()?.n, 0);
    assert.equal((await post("/api/setting/current-opener", { name: null })).status, 204);
  });

  const badOpeners: [string, unknown, RegExp][] = [
    ["a name that is no eligible tip, naming it", { name: "Made-up opener" }, /"Made-up opener" is not an eligible openers.md tip/],
    ["a name that differs in case", { name: "permission opener" }, /is not an eligible openers.md tip/],
    ["an empty name", { name: "" }, /"" is not an eligible openers.md tip/],
    ["a name that is a number", { name: 5 }, /name must be the name of an openers.md tip, or null/],
    ["a missing name", {}, /name must be the name of an openers.md tip, or null/],
    ["a body that is not JSON", "{nope", /valid JSON/],
  ];
  for (const [name, body, reason] of badOpeners) {
    it(`POST /api/setting/current-opener answers 400 for ${name}, and the setting stays as it was`, async () => {
      saveCurrentOpener(db, "Permission opener");
      const response = await post("/api/setting/current-opener", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.equal(readCurrentOpener(db), "Permission opener");
    });
  }

  it("GET /api/setting/current-opener falls through: only POST sets the test", async () => {
    assert.equal((await fetch(`${base}/api/setting/current-opener`)).status, 404);
  });

  it("GET /api/report answers the period's numbers, the period handed on as asked", async () => {
    const response = await fetch(`${base}/api/report?period=week`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), REPORT);
    await fetch(`${base}/api/report?period=month`);
    await fetch(`${base}/api/report?period=year`);
    assert.deepEqual(periods, ["week", "month", "year"]);
  });

  for (const [name, query] of [["no period", ""], ["an unknown period", "?period=day"], ["a period in another case", "?period=Month"], ["an inherited name", "?period=toString"]]) {
    it(`GET /api/report answers 400 for ${name}, and the report is never read`, async () => {
      const response = await fetch(`${base}/api/report${query}`);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, /period must be one of week, month, year/);
      assert.deepEqual(periods, []);
    });
  }

  it("POST /api/report/write hands the checked body to the writer and answers written", async () => {
    const response = await post("/api/report/write", { target: "opener", name: "  Hypothesis opener  ", period: "week" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { written: true });
    assert.deepEqual(written, [{ target: "opener", name: "Hypothesis opener", period: "week" }]);
    await post("/api/report/write", { target: "icp", name: "Handwerk", period: "year" });
    assert.deepEqual(written[1], { target: "icp", name: "Handwerk", period: "year" });
  });

  it("POST /api/report/write answers notFound as 200 with notFound true", async () => {
    answer = { notFound: true };
    const response = await post("/api/report/write", { target: "icp", name: "Maler", period: "week" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { notFound: true });
  });

  const badBodies: [string, unknown, RegExp][] = [
    ["a missing target", { name: "Handwerk" }, /target must be/],
    ["an unknown target", { target: "email", name: "Handwerk" }, /target must be/],
    ["a target that is not text", { target: 1, name: "Handwerk" }, /target must be/],
    ["a missing name", { target: "icp" }, /name must be a non-empty text/],
    ["an empty name", { target: "icp", name: "" }, /name must be a non-empty text/],
    ["a blank name", { target: "opener", name: "   " }, /name must be a non-empty text/],
    ["a name that is not text", { target: "icp", name: 5 }, /name must be a non-empty text/],
    ["a missing period", { target: "icp", name: "Handwerk" }, /period must be one of week, month, year/],
    ["an unknown period", { target: "icp", name: "Handwerk", period: "decade" }, /period must be one of/],
    ["a period that is not text", { target: "icp", name: "Handwerk", period: 30 }, /period must be one of/],
    ["a body that is not JSON", "{nope", /valid JSON/],
    ["a body that is not an object", "[1]", /JSON object/],
  ];
  for (const [name, body, reason] of badBodies) {
    it(`POST /api/report/write answers 400 for ${name}, and the writer never hears of it`, async () => {
      const response = await post("/api/report/write", body);
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.deepEqual(written, []);
    });
  }

  it("answers 500 with no detail when the report or the writer breaks", async (context) => {
    context.mock.method(console, "error", () => undefined);
    failure = new Error("disk on fire");
    const report = await fetch(`${base}/api/report?period=week`);
    const write = await post("/api/report/write", { target: "icp", name: "Handwerk", period: "week" });
    assert.equal(report.status, 500);
    assert.equal(write.status, 500);
    assert.deepEqual(await write.json(), { reason: "internal error" });
  });

  it("falls through for paths that are not report routes", async () => {
    assert.equal((await post("/api/report", {})).status, 404); // POST: only GET reads
    assert.equal((await fetch(`${base}/api/report/write`)).status, 404); // GET: only POST writes
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  });
});

describe("review routes", () => {
  const NOW = "2026-12-02T09:00:00.000Z";

  function world(): { db: ReturnType<typeof openDb>; routes: ReviewRoutes; callIds: number[]; session: number } {
    const db = openDb(":memory:");
    const session = Number(db.prepare("INSERT INTO session (started_at, icps, both_sides, state) VALUES (?, '[]', 0, '{}')").run(NOW).lastInsertRowid);
    const callIds = [1, 2].map((_, index) => {
      const callId = Number(
        db.prepare(
          "INSERT INTO call (session_id, e164, direction, started_at, answered_at, ended_at, result, transcript_mic, transcript_note) VALUES (?, '+493023125678', 'out', ?, ?, ?, 'talked', '[]', '[]')",
        ).run(session, NOW, NOW, NOW).lastInsertRowid,
      );
      db.prepare("INSERT INTO review (call_id, ai, decision, reason) VALUES (?, ?, 'email', ?)").run(callId, JSON.stringify({ me_fix: [], objections: [], summary: `s${index}` }), "r");
      return callId;
    });
    return { db, routes: reviewRoutes(db, () => NOW), callIds, session };
  }

  const queued = (db: ReturnType<typeof openDb>): unknown[] => db.prepare("SELECT kind, session_id FROM job").all().map((row) => ({ ...row }));

  it("queues the worst-moment job when the card that settles the session's last pending review is approved or changed", () => {
    const { db, routes, callIds, session } = world();
    assert.equal(routes.apply(callIds[0] as number, { action: "approve" })?.status, "approved");
    assert.deepEqual(queued(db), []);
    assert.equal(routes.apply(callIds[1] as number, { action: "change", decision: "not_interested", reason: "kein Bedarf" })?.status, "changed");
    assert.deepEqual(queued(db), [{ kind: "worst", session_id: session }]);
  });

  it("queues nothing for a call that has no review, and answers null", () => {
    const { db, routes } = world();
    assert.equal(routes.apply(99, { action: "approve" }), null);
    assert.deepEqual(queued(db), []);
  });

  it("answers the review screen and the retry button from the database", () => {
    const { routes, session } = world();
    assert.equal(routes.answer(session)?.conversations.length, 2);
    assert.equal(routes.answer(999), null);
    assert.equal(routes.retry(1), "unknown");
  });
});

describe("speech-in routes", () => {
  const heard: Uint8Array[] = [];
  let answerText = " Hallo, hier ist Max. ";
  let failure: Error | null = null;
  let warmed = 0;
  let server: Server;
  let base: string;

  const wavOf = (samples: number): Uint8Array<ArrayBuffer> => Uint8Array.from([...wavHeader(samples * 2), ...new Uint8Array(samples * 2).fill(1)]);

  before(async () => {
    const api = createSpeechApi({
      speechIn: "whisper",
      transcribe: async (wav) => {
        heard.push(wav);
        if (failure !== null) throw failure;
        return answerText.trim();
      },
      warm: async () => void (warmed += 1),
    });
    server = await listen(async (request, response) => {
      if (!(await api(request, response))) response.writeHead(404).end("not found");
    }, 0);
    base = `http://${HOST}:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
  });

  beforeEach(() => {
    heard.length = 0;
    answerText = " Hallo, hier ist Max. ";
    failure = null;
    warmed = 0;
  });

  const post = (body: Uint8Array<ArrayBuffer>): Promise<Response> => fetch(`${base}/api/speech-in`, { method: "POST", headers: { "content-type": "audio/wav" }, body });

  it("GET /api/speech-in answers the configured listener", async () => {
    const response = await fetch(`${base}/api/speech-in`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { speechIn: "whisper" });
    assert.equal(warmed, 1);
  });

  it("GET /api/speech-in leaves whisper cold when practice listens through Edge", async () => {
    let edgeWarmed = 0;
    const api = createSpeechApi({ speechIn: "edge", transcribe: async () => "", warm: async () => void (edgeWarmed += 1) });
    const edgeServer = await listen(async (request, response) => void (await api(request, response)), 0);
    const response = await fetch(`http://${HOST}:${(edgeServer.address() as AddressInfo).port}/api/speech-in`);
    assert.deepEqual(await response.json(), { speechIn: "edge" });
    assert.equal(edgeWarmed, 0);
    edgeServer.closeAllConnections();
    edgeServer.close();
  });

  it("POST /api/speech-in hands the WAV to whisper and answers the trimmed text", async () => {
    const wav = wavOf(160);
    const response = await post(wav);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: "Hallo, hier ist Max." });
    assert.deepEqual(new Uint8Array(heard[0] as Uint8Array), wav);
  });

  it("POST /api/speech-in answers an empty text when nothing was heard", async () => {
    answerText = "";
    const response = await post(wavOf(160));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { text: "" });
  });

  const badBodies: [string, () => Uint8Array<ArrayBuffer>, RegExp][] = [
    ["an empty body", () => new Uint8Array(0), /empty/],
    ["a body that is no WAV", () => new TextEncoder().encode("hello, this is not audio at all, just a sentence that is long enough"), /not a WAV/],
    ["a WAV at another sample rate", () => {
      const wav = wavOf(160);
      new DataView(wav.buffer).setUint32(24, 44_100, true);
      return wav;
    }, /16000 Hz/],
    ["a WAV with no audio after the header", () => wavOf(0), /no audio/],
    ["a WAV with half a sample", () => Uint8Array.from([...wavHeader(3), 1, 2, 3]), /whole 16-bit samples/],
    ["a body over the size cap", () => new Uint8Array(MAX_UTTERANCE_BYTES + 1), /larger than 2097152 bytes/],
  ];
  for (const [name, body, reason] of badBodies) {
    it(`POST /api/speech-in refuses ${name} with 400 and never calls whisper`, async () => {
      const response = await post(body());
      assert.equal(response.status, 400);
      assert.match(((await response.json()) as { reason: string }).reason, reason);
      assert.equal(heard.length, 0);
    });
  }

  it("POST /api/speech-in answers 502 with whisper-server's reason when whisper fails", async () => {
    failure = new WhisperFailed("whisper-server was not ready after 120 s: check whisperServer and whisperModel in powerhour.config.json");
    const response = await post(wavOf(160));
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { reason: failure.message });
  });

  it("accepts a WAV of exactly the size cap", async () => {
    const samples = (MAX_UTTERANCE_BYTES - WAV_HEADER_BYTES) / 2;
    assert.equal((await post(wavOf(samples))).status, 200);
  });

  it("leaves a cap above the longest turn the browser sends", () => {
    const workletFrameSamples = 128; // a turn ends on a worklet frame boundary, so it can run one frame over
    const longestSamples = Math.ceil(((MAX_TURN_MS + PRE_ROLL_MS) / 1000) * SAMPLE_RATE) + workletFrameSamples;
    assert.ok(MAX_UTTERANCE_BYTES >= WAV_HEADER_BYTES + longestSamples * 2);
  });

  it("answers false for another path, so the next handler gets it", async () => {
    assert.equal((await fetch(`${base}/api/elsewhere`)).status, 404);
  });
});
