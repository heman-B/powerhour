import { createServer } from "node:http";
import type { IncomingMessage, RequestListener, Server, ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type {
  BriefingAnswer, Check, Decision, Digit, EventTypesAnswer, IcpBody, IcpDeleteBody, IcpOverlap, ImportBody, ImportResult, KeyBody, MeetingAnswer, MeetingBody, Review, ReviewAnswer, ReviewBody, RoleplayBody,
  ReportAnswer, ReportPeriod, ReportWriteAnswer, ReportWriteBody, RoleplaySetup, SessionBody, SpeechIn, SpeechInAnswer, SpeechInText, Track, ViewState,
} from "../shared/types.ts";
import { REPORT_PERIODS } from "../shared/types.ts";
import { wavProblem } from "../shared/wav.ts";
import { runReview } from "./ai.ts";
import { runBrief } from "./ai-brief.ts";
import { runCoach, roleplaySystemPrompt, runFix, runWorst } from "./ai-coach.ts";
import { runPrep } from "./ai-prep.ts";
import { TrackClosedError, createAudioStore, freeDiskBytes } from "./audio.ts";
import {
  CalcomFailed, ISO_WITH_ZONE, MeetingBlocked, calendarCheck, eventTypesAnswer, parseEventTypeId, parseMeetingBody, readEventTypeId, saveEventTypeId, sendInvite,
} from "./calcom.ts";
import type { Calcom } from "./calcom.ts";
import { briefingAnswer, readReminders } from "./briefing.ts";
import { CHAT_TIMEOUT_MS, ChatBusy, ChatFailed, claudeChatStart, claudeSpawn, createAsk, createChat } from "./claude.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { createIcp, deleteIcp, overlapOf, replaceIcp } from "./icp.ts";
import { importCsv } from "./import.ts";
import { createJobHandlers, enqueueWorstWhenReviewed, retryJob } from "./jobs.ts";
import type { RetryOutcome } from "./jobs.ts";
import { readEmailTips, readMeetingTips, readTips } from "./knowledge.ts";
import { logToFile } from "./log.ts";
import { adbExec, phoneLinkCall, runPowerShell } from "./phone.ts";
import { icpNames } from "./picks.ts";
import { openerChoices, parseCurrentOpenerBody, readCurrentOpener, readIcpLibrary, saveCurrentOpener, standardOpener, topUpPreps } from "./prep.ts";
import type { PrepSources } from "./prep.ts";
import { reportAnswer, writeReportResult } from "./report.ts";
import { applyReview, reviewAnswer } from "./review.ts";
import { createRoleplay, endRoleplay, insertRoleplay, roleplaySetup, saveRoleplayTurns } from "./roleplay.ts";
import type { Roleplay } from "./roleplay.ts";
import { createRunner } from "./runner.ts";
import type { Runner } from "./runner.ts";
import { WhisperFailed, createWhisperServer, nodeSpawnServer } from "./speech-in.ts";
import { readMicTone } from "./tone.ts";
import { whisperExec } from "./whisper.ts";

export const HOST = "127.0.0.1";
export const PORT = 4310;

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Powerhour</title><link rel="stylesheet" href="/app.css"></head>
<body><div id="root"></div><script type="module" src="/app.js"></script></body>
</html>
`;

const BUNDLES: Record<string, { file: string; type: string }> = {
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/app.css": { file: "app.css", type: "text/css; charset=utf-8" },
};

export function createHandler(distDir: string): RequestListener {
  return async (request, response) => {
    const bundle = request.method === "GET" ? BUNDLES[request.url ?? ""] : undefined;
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(PAGE);
    } else if (bundle !== undefined) {
      response.writeHead(200, { "content-type": bundle.type });
      response.end(await readFile(join(distDir, bundle.file)));
    } else {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
    }
  };
}

// --- JSON API: every body is checked here, bad input answers 400 with the reason ---

export type ApiHandler = (request: IncomingMessage, response: ServerResponse) => Promise<boolean>; // false = not an API route

const MAX_BODY_BYTES = 1024 * 1024; // an audio chunk is ~32 KB
const MAX_IMPORT_BYTES = 20 * 1024 * 1024; // a call-list CSV, as JSON text
const SIMPLE_KEYS = ["hangup", "mute", "voicemail", "agreed", "resume", "next", "back"] as const;
const DIGITS: readonly string[] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "#"];
const TRACKS: readonly string[] = ["mic", "note", "other"];
const DECISIONS: readonly string[] = ["callback", "email", "meeting", "not_interested", "do_not_call"];

class BadRequest extends Error {}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new BadRequest(`body is larger than ${limit} bytes`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJsonObject(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readBody(request, limit)).toString("utf8"));
  } catch (error) {
    if (error instanceof BadRequest) throw error;
    throw new BadRequest("body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new BadRequest("body must be a JSON object");
  return parsed as Record<string, unknown>;
}

// known = the stored ICPs with the firms each matches: a session over a missing ICP, or one matching no firm, would end at once.
function parseSessionBody(raw: Record<string, unknown>, known: { name: string; firms: number }[]): SessionBody {
  const { icps, bothSides } = raw;
  if (!Array.isArray(icps) || icps.length === 0) throw new BadRequest("icps must be a non-empty list");
  const chosen: string[] = [];
  for (const icp of icps as unknown[]) {
    if (typeof icp !== "string" || icp.trim() === "") throw new BadRequest("every ICP must be a non-empty text");
    const stored = known.find((entry) => entry.name === icp);
    if (stored === undefined) throw new BadRequest(`ICP "${icp}" does not exist`);
    if (stored.firms === 0) throw new BadRequest(`ICP "${icp}" matches no firm: change its filter or import a list`);
    if (chosen.includes(icp)) throw new BadRequest(`ICP "${icp}" is listed twice`);
    chosen.push(icp);
  }
  if (typeof bothSides !== "boolean") throw new BadRequest("bothSides must be true or false");
  return { icps: chosen, bothSides };
}

function parseImportBody(raw: Record<string, unknown>): ImportBody {
  const { csv } = raw;
  if (typeof csv !== "string") throw new BadRequest("csv must be the file's text");
  return { csv };
}

const ICP_LISTS = ["industries", "states", "cities", "countries"] as const;

function parseIcpName(name: unknown): string {
  if (typeof name !== "string" || name.trim() === "") throw new BadRequest("name must be a non-empty text");
  return name.trim();
}

// Lists are cleaned (trim, duplicates) where they are stored; here only their shape is checked.
function parseIcpBody(raw: Record<string, unknown>): IcpBody {
  const name = parseIcpName(raw.name);
  const { filter } = raw;
  if (typeof filter !== "object" || filter === null || Array.isArray(filter)) throw new BadRequest("filter must be an object");
  const fields = filter as Record<string, unknown>;
  const bound = (key: "employeesMin" | "employeesMax"): number | null => {
    const value = fields[key];
    if (value === null) return null;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) throw new BadRequest(`${key} must be null or a whole number of 0 or more`);
    return value;
  };
  const list = (key: (typeof ICP_LISTS)[number]): string[] => {
    const value = fields[key];
    if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === "string")) throw new BadRequest(`${key} must be a list of texts`);
    return value as string[];
  };
  const employeesMin = bound("employeesMin");
  const employeesMax = bound("employeesMax");
  if (employeesMin !== null && employeesMax !== null && employeesMin > employeesMax) throw new BadRequest("employeesMin must not be larger than employeesMax");
  const lists = { industries: list("industries"), states: list("states"), cities: list("cities"), countries: list("countries") };
  const excluded = parseFirmIds(raw, "excluded");
  const moveHere = parseFirmIds(raw, "moveHere");
  const both = excluded.find((id) => moveHere.includes(id));
  if (both !== undefined) throw new BadRequest(`firm ${both} cannot be both left out and moved here`);
  return { name, filter: { employeesMin, employeesMax, ...lists }, excluded, moveHere };
}

function parseFirmIds(raw: Record<string, unknown>, key: "excluded" | "moveHere"): number[] {
  const value = raw[key];
  if (!Array.isArray(value) || !value.every((id: unknown) => typeof id === "number" && Number.isInteger(id) && id >= 1)) {
    throw new BadRequest(`${key} must be a list of firm ids`);
  }
  return value as number[];
}

function parseIcpDeleteBody(raw: Record<string, unknown>): IcpDeleteBody {
  return { name: parseIcpName(raw.name) };
}

// What importCsv refuses (no phone column, an unclosed quote) is the file's fault: it answers 400 with its own words.
function runImport(importFile: ImportFile, body: ImportBody): ImportResult {
  try {
    return importFile(body);
  } catch (error) {
    throw new BadRequest(error instanceof Error ? error.message : String(error));
  }
}

function parseKeyBody(raw: Record<string, unknown>): KeyBody {
  const { key, value } = raw;
  const simple = SIMPLE_KEYS.find((name) => name === key);
  if (simple !== undefined) return { key: simple };
  if (key === "digit") {
    if (typeof value !== "string" || !DIGITS.includes(value)) throw new BadRequest("digit needs a value: 0-9, * or #");
    return { key, value: value as Digit };
  }
  if (key === "pause") {
    if (typeof value !== "string" || value.trim() === "") throw new BadRequest("pause needs a reason");
    return { key, value: value.trim() };
  }
  throw new BadRequest(`unknown key "${String(key)}"`);
}

function parseReviewBody(raw: Record<string, unknown>): ReviewBody {
  const { action, decision, reason, callbackAt } = raw;
  if (action === "approve") return { action };
  if (action !== "change") throw new BadRequest('action must be "approve" or "change"');
  if (typeof decision !== "string" || !DECISIONS.includes(decision)) throw new BadRequest(`decision must be one of ${DECISIONS.join(", ")}`);
  if (typeof reason !== "string" || reason.trim() === "") throw new BadRequest("reason must be a non-empty text");
  if (decision !== "callback") {
    if (callbackAt !== undefined) throw new BadRequest("callbackAt belongs to the decision callback only");
    return { action, decision: decision as Decision, reason: reason.trim() };
  }
  if (typeof callbackAt !== "string" || !ISO_WITH_ZONE.test(callbackAt) || Number.isNaN(Date.parse(callbackAt))) {
    throw new BadRequest("callbackAt must be an ISO 8601 time with a time zone, e.g. 2026-12-03T09:00:00+01:00");
  }
  return { action, decision, reason: reason.trim(), callbackAt };
}

function parseAudioTarget(callIdText: string, trackText: string, seqText: string | null): { callId: number; track: Track; seq: number } {
  if (!TRACKS.includes(trackText)) throw new BadRequest(`track must be one of ${TRACKS.join(", ")}`);
  if (seqText === null || !/^\d+$/.test(seqText)) throw new BadRequest("seq must be a whole number in the query");
  return { callId: Number(callIdText), track: trackText as Track, seq: Number(seqText) };
}

function serveEvents(runner: Runner, response: ServerResponse): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
  const send = (view: ViewState): void => void response.write(`data: ${JSON.stringify(view)}\n\n`);
  send(runner.view());
  const unsubscribe = runner.subscribe(send);
  response.on("close", unsubscribe);
}

export type ImportFile = (body: ImportBody) => ImportResult;

// What the start screen's ICP editor does with the `icp` table (icp.ts); the words say why nothing was written.
export interface IcpRoutes {
  create(body: IcpBody): "created" | "exists";
  replace(body: IcpBody): "replaced" | "unknown";
  overlap(body: IcpBody): IcpOverlap;
  remove(name: string): "deleted" | "unknown" | "in_use";
}

// What the review screen reads and does; null = the session, or the call's review, does not exist.
export interface ReviewRoutes {
  answer(sessionId: number): ReviewAnswer | null;
  apply(callId: number, body: ReviewBody): Review | null;
  retry(jobId: number): RetryOutcome;
}

export function createApi(runner: Runner, importFile: ImportFile, reviews: ReviewRoutes, icpRoutes: IcpRoutes): ApiHandler {
  return async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}`);
    const route = `${request.method} ${url.pathname}`;
    const audioRoute = request.method === "POST" ? /^\/api\/audio\/(\d+)\/([^/]+)$/.exec(url.pathname) : null;
    const reviewRoute = /^\/api\/review\/(\d+)$/.exec(url.pathname);
    const retryRoute = request.method === "POST" ? /^\/api\/retry\/(\d+)$/.exec(url.pathname) : null;
    try {
      if (route === "GET /api/events") {
        serveEvents(runner, response);
      } else if (route === "GET /api/start") {
        sendJson(response, 200, await runner.startAnswer());
      } else if (route === "POST /api/import") {
        sendJson(response, 200, runImport(importFile, parseImportBody(await readJsonObject(request, MAX_IMPORT_BYTES))));
      } else if (route === "POST /api/icp") {
        const body = parseIcpBody(await readJsonObject(request));
        if (icpRoutes.create(body) === "exists") sendJson(response, 409, { reason: `ICP "${body.name}" exists` });
        else sendJson(response, 200, { ok: true });
      } else if (route === "POST /api/icp/overlap") {
        sendJson(response, 200, icpRoutes.overlap(parseIcpBody(await readJsonObject(request))));
      } else if (route === "PUT /api/icp") {
        const body = parseIcpBody(await readJsonObject(request));
        if (icpRoutes.replace(body) === "unknown") sendJson(response, 404, { reason: `ICP "${body.name}" does not exist` });
        else sendJson(response, 200, { ok: true });
      } else if (route === "DELETE /api/icp") {
        const { name } = parseIcpDeleteBody(await readJsonObject(request));
        const outcome = icpRoutes.remove(name);
        if (outcome === "unknown") sendJson(response, 404, { reason: `ICP "${name}" does not exist` });
        else if (outcome === "in_use") sendJson(response, 409, { reason: `ICP "${name}" is used by the running session` });
        else sendJson(response, 200, { ok: true });
      } else if (route === "POST /api/session") {
        const result = await runner.begin(parseSessionBody(await readJsonObject(request), runner.icps()));
        if ("refused" in result) sendJson(response, 409, { reason: result.refused });
        else sendJson(response, 200, result.view);
      } else if (route === "POST /api/key") {
        await runner.key(parseKeyBody(await readJsonObject(request)));
        response.writeHead(204).end();
      } else if (audioRoute !== null) {
        const target = parseAudioTarget(audioRoute[1] as string, audioRoute[2] as string, url.searchParams.get("seq"));
        const pcm = await readBody(request);
        if (pcm.length === 0 || pcm.length % 2 !== 0) throw new BadRequest("audio body must be whole 16-bit samples");
        await runner.audio(target.callId, target.track, target.seq, pcm);
        response.writeHead(204).end();
      } else if (reviewRoute !== null && request.method === "GET") {
        const answer = reviews.answer(Number(reviewRoute[1]));
        if (answer === null) sendJson(response, 404, { reason: `session ${String(reviewRoute[1])} not found` });
        else sendJson(response, 200, answer);
      } else if (reviewRoute !== null && request.method === "POST") {
        const updated = reviews.apply(Number(reviewRoute[1]), parseReviewBody(await readJsonObject(request)));
        if (updated === null) sendJson(response, 404, { reason: `call ${String(reviewRoute[1])} not found, or its review is not there yet` });
        else sendJson(response, 200, updated);
      } else if (retryRoute !== null) {
        const outcome = reviews.retry(Number(retryRoute[1]));
        if (outcome === "unknown") sendJson(response, 404, { reason: `job ${String(retryRoute[1])} not found` });
        else if (outcome === "not_failed") sendJson(response, 409, { reason: `job ${String(retryRoute[1])} has not failed` });
        else response.writeHead(204).end();
      } else {
        return false;
      }
    } catch (error) {
      sendFailure(response, error);
    }
    return true;
  };
}

function sendFailure(response: ServerResponse, error: unknown): void {
  if (error instanceof BadRequest) sendJson(response, 400, { reason: error.message });
  else if (error instanceof TrackClosedError || error instanceof MeetingBlocked || error instanceof ChatBusy) sendJson(response, 409, { reason: error.message });
  else if (error instanceof CalcomFailed || error instanceof ChatFailed || error instanceof WhisperFailed) sendJson(response, 502, { reason: error.message });
  else {
    console.error(error);
    sendJson(response, 500, { reason: "internal error" });
  }
}

// What the Start and Review screens do with cal.com; the call or its review missing answers null.
export interface CalendarRoutes {
  eventTypes(): Promise<EventTypesAnswer>;
  chooseEventType(id: number): void;
  meeting(callId: number, body: MeetingBody): Promise<MeetingAnswer | null>;
}

export function createCalendarApi(calendar: CalendarRoutes): ApiHandler {
  return async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}`);
    const route = `${request.method} ${url.pathname}`;
    const meetingRoute = request.method === "POST" ? /^\/api\/meeting\/(\d+)$/.exec(url.pathname) : null;
    try {
      if (route === "GET /api/calcom/event-types") {
        sendJson(response, 200, await calendar.eventTypes());
      } else if (route === "POST /api/setting/calcom-event-type") {
        const id = parseEventTypeId(await readJsonObject(request));
        if (typeof id === "string") throw new BadRequest(id);
        calendar.chooseEventType(id);
        response.writeHead(204).end();
      } else if (meetingRoute !== null) {
        const body = parseMeetingBody(await readJsonObject(request));
        if (typeof body === "string") throw new BadRequest(body);
        const answer = await calendar.meeting(Number(meetingRoute[1]), body);
        if (answer === null) sendJson(response, 404, { reason: `call ${String(meetingRoute[1])} not found, or its review is not there yet` });
        else sendJson(response, 200, answer);
      } else {
        return false;
      }
    } catch (error) {
      sendFailure(response, error);
    }
    return true;
  };
}

const ROLEPLAY_MODES: readonly string[] = ["practice", "replay"];
export const MAX_ROLEPLAY_CHARS = 1000; // one spoken turn; a whole script is not a turn

function parseRoleplayBody(raw: Record<string, unknown>): RoleplayBody {
  const { mode, text, end } = raw;
  if (typeof mode !== "string" || !ROLEPLAY_MODES.includes(mode)) throw new BadRequest('mode must be "practice" or "replay"');
  const checkedMode = mode as RoleplaySetup["mode"];
  if (end !== undefined) {
    if (end !== true) throw new BadRequest("end must be true");
    if (text !== undefined) throw new BadRequest("send either text or end, not both");
    return { mode: checkedMode, end: true };
  }
  if (typeof text !== "string" || text.trim() === "") throw new BadRequest("text must be a non-empty text");
  if (text.length > MAX_ROLEPLAY_CHARS) throw new BadRequest(`text must be at most ${MAX_ROLEPLAY_CHARS} characters`);
  return { mode: checkedMode, text: text.trim() };
}

// What the Briefing and Practice screens read and do.
export interface CoachRoutes {
  briefing(): BriefingAnswer;
  roleplay: Roleplay;
}

// A turn answers 200 with the reply as it is written; a refusal or a failure before the first word is JSON, one after it cuts the stream.
async function answerRoleplay(roleplay: Roleplay, body: RoleplayBody, response: ServerResponse): Promise<void> {
  if ("end" in body) {
    const ended = await roleplay.end(body.mode);
    if ("refused" in ended) sendJson(response, 409, { reason: ended.refused });
    else sendJson(response, 200, ended.coaching);
    return;
  }
  const startStream = (): void => void response.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-cache" });
  const turn = await roleplay.turn(body.mode, body.text, (delta) => {
    if (!response.headersSent) startStream();
    response.write(delta);
  });
  if ("refused" in turn) {
    sendJson(response, 409, { reason: turn.refused });
    return;
  }
  if (!response.headersSent) {
    startStream(); // the CLI sent the reply whole, with no deltas
    response.write(turn.reply);
  }
  response.end();
}

export function createCoachApi(coach: CoachRoutes): ApiHandler {
  return async (request, response) => {
    const route = `${request.method} ${new URL(request.url ?? "/", `http://${HOST}`).pathname}`;
    try {
      if (route === "GET /api/briefing") {
        sendJson(response, 200, coach.briefing());
      } else if (route === "POST /api/roleplay") {
        await answerRoleplay(coach.roleplay, parseRoleplayBody(await readJsonObject(request)), response);
      } else {
        return false;
      }
    } catch (error) {
      if (response.headersSent) {
        console.error(error);
        response.destroy(); // words already went out: cutting the stream is how the browser learns the reply broke off
      } else {
        sendFailure(response, error);
      }
    }
    return true;
  };
}

const REPORT_TARGETS: readonly string[] = ["opener", "icp"];

function parseReportWriteBody(raw: Record<string, unknown>): ReportWriteBody {
  const { target, name } = raw;
  if (typeof target !== "string" || !REPORT_TARGETS.includes(target)) throw new BadRequest('target must be "opener" or "icp"');
  if (typeof name !== "string" || name.trim() === "") throw new BadRequest("name must be a non-empty text");
  return { target: target as ReportWriteBody["target"], name: name.trim(), period: parseReportPeriod(raw.period) };
}

function parseReportPeriod(raw: unknown): ReportPeriod {
  if (typeof raw !== "string" || !Object.hasOwn(REPORT_PERIODS, raw)) throw new BadRequest(`period must be one of ${Object.keys(REPORT_PERIODS).join(", ")}`);
  return raw as ReportPeriod;
}

// What the Report screen reads and does; the write button changes a sales-knowledge file only through `write`.
// The opener under test is a setting: `openerChoices` = the names it may take, `chooseOpener(null)` stops the test.
export interface ReportRoutes {
  report(period: ReportPeriod): Promise<ReportAnswer>;
  write(body: ReportWriteBody): ReportWriteAnswer;
  openerChoices(): string[];
  chooseOpener(name: string | null): void;
}

export function createReportApi(reports: ReportRoutes): ApiHandler {
  return async (request, response) => {
    const url = new URL(request.url ?? "/", `http://${HOST}`);
    const route = `${request.method} ${url.pathname}`;
    try {
      if (route === "GET /api/report") {
        sendJson(response, 200, await reports.report(parseReportPeriod(url.searchParams.get("period"))));
      } else if (route === "POST /api/report/write") {
        sendJson(response, 200, reports.write(parseReportWriteBody(await readJsonObject(request))));
      } else if (route === "POST /api/setting/current-opener") {
        const body = parseCurrentOpenerBody(await readJsonObject(request), reports.openerChoices());
        if (typeof body === "string") throw new BadRequest(body);
        reports.chooseOpener(body.name);
        response.writeHead(204).end();
      } else {
        return false;
      }
    } catch (error) {
      sendFailure(response, error);
    }
    return true;
  };
}

export const MAX_UTTERANCE_BYTES = 2 * 1024 * 1024; // above the longest turn the browser sends (~30 s = 1 MB)

// What practice's speech in needs: the configured listener, and whisper-server for one utterance (a failure throws WhisperFailed → 502).
export interface SpeechRoutes {
  speechIn: SpeechIn;
  transcribe(wav: Uint8Array): Promise<string>;
  warm(): Promise<void>;
}

export function createSpeechApi(speech: SpeechRoutes): ApiHandler {
  return async (request, response) => {
    const route = `${request.method} ${new URL(request.url ?? "/", `http://${HOST}`).pathname}`;
    try {
      if (route === "GET /api/speech-in") {
        // Practice asks this as it opens: loading the model now saves the first turn ~6 s.
        if (speech.speechIn === "whisper") void speech.warm();
        const answer: SpeechInAnswer = { speechIn: speech.speechIn };
        sendJson(response, 200, answer);
      } else if (route === "POST /api/speech-in") {
        const wav = await readBody(request, MAX_UTTERANCE_BYTES);
        const problem = wavProblem(wav);
        if (problem !== null) throw new BadRequest(problem);
        const answer: SpeechInText = { text: await speech.transcribe(wav) };
        sendJson(response, 200, answer);
      } else {
        return false;
      }
    } catch (error) {
      sendFailure(response, error);
    }
    return true;
  };
}

// What the review screen reads and does. A card that settles the session's last pending review queues the `worst` job.
export function reviewRoutes(db: DatabaseSync, now: () => string): ReviewRoutes {
  return {
    answer: (sessionId) => reviewAnswer(db, sessionId),
    apply: (callId, body) => {
      const review = applyReview(db, callId, body, now());
      if (review !== null) enqueueWorstWhenReviewed(db, callId, now());
      return review;
    },
    retry: (jobId) => retryJob(db, jobId, now()),
  };
}

// The start screen's check list gets the cal.com line; a missing key warns and never stops a session.
export function withCalendarCheck<T extends Pick<Runner, "startAnswer">>(runner: T, check: () => Check): T {
  return {
    ...runner,
    startAnswer: async () => {
      const answer = await runner.startAnswer();
      return { ...answer, checks: [...answer.checks, check()] };
    },
  };
}

// --- composition ---

export function listen(handler: RequestListener, port: number): Promise<Server> {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once("error", reject);
    server.listen(port, HOST, () => resolve(server));
  });
}

export function startServer(port: number, distDir: string): Promise<Server> {
  return listen(createHandler(distDir), port);
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..", "..");
  logToFile(join(root, "data", "server.log"));
  const config = loadConfig(join(root, "powerhour.config.json"));
  const audioDir = join(root, "data", "audio");
  const db = openDb(join(root, "data", "powerhour.db"));
  const now = (): string => new Date().toISOString();
  const ask = createAsk(claudeSpawn(), process.env);
  const calcomKey = process.env.CALCOM_API_KEY?.trim();
  const calcom: Calcom = { http: fetch, apiKey: calcomKey === "" ? undefined : calcomKey, eventTypeId: () => readEventTypeId(db) };
  const founder = (): string => readFileSync(join(root, "founder.md"), "utf8");
  const prepSources = (): PrepSources => ({ tips: readTips(config.knowledge), library: readIcpLibrary(config.icpLibrary), founder: founder() });
  const runner = createRunner({
    db,
    exec: adbExec(config.adb),
    placeCall: phoneLinkCall(join(root, "src", "server", "phone-link.ps1"), runPowerShell),
    callSimCarrierId: config.callSimCarrierId,
    audio: createAudioStore(audioDir),
    audioDir,
    backupDir: join(root, "data", "backup"),
    jobs: createJobHandlers({
      db, now, audioDir, whisper: whisperExec(config.whisperCli), whisperModel: config.whisperModel,
      review: (input) => runReview(ask, config.models.review, input), calcom,
      fix: (input) => runFix(ask, config.models.fix, input),
      worst: (input) => runWorst(ask, config.models.worst, input),
      tips: () => readTips(config.knowledge),
      prep: (input) => runPrep(ask, config.models.prep, input),
      icpLibrary: () => readIcpLibrary(config.icpLibrary),
      founder,
      emailTips: () => readEmailTips(config.knowledge),
      brief: (input) => runBrief(ask, config.models.brief, input),
      meetingTips: () => readMeetingTips(config.knowledge),
    }),
    topUp: (sessionId, icps) => topUpPreps(db, now(), sessionId, icps, prepSources()),
    openerTip: () => standardOpener(readTips(config.knowledge), readCurrentOpener(db)),
    freeBytes: () => freeDiskBytes(audioDir),
    now,
  });
  await runner.resume();
  runner.start();
  // Cards are written ahead, whenever what the next dials could be changes, so the first dial of a session finds its card.
  // A failed top-up never turns a finished import or ICP save into an error: the next session start tries again.
  const queuePrepsAfter = <T>(what: string, result: T): T => {
    try {
      topUpPreps(db, now(), 0, icpNames(db), prepSources());
    } catch (error) {
      console.error(`call prep could not be queued after ${what}:`, error);
    }
    return result;
  };
  queuePrepsAfter("the server start", null);
  const importFile = (body: ImportBody): ImportResult =>
    queuePrepsAfter("the import", importCsv(db, body.csv, config.csvColumns, join(root, "data", "rejected")));
  const icpRoutes: IcpRoutes = {
    create: (body) => queuePrepsAfter("the ICP save", createIcp(db, body, now())),
    replace: (body) => queuePrepsAfter("the ICP save", replaceIcp(db, body)),
    overlap: (body) => overlapOf(db, body),
    remove: (name) => deleteIcp(db, name),
  };
  const api = createApi(withCalendarCheck(runner, () => calendarCheck(calcom)), importFile, reviewRoutes(db, now), icpRoutes);
  const startChat = claudeChatStart();
  const coachApi = createCoachApi({
    briefing: () => briefingAnswer(db, readTips(config.knowledge), readReminders(join(root, "briefing.md")), now()),
    roleplay: createRoleplay({
      setupFor: (mode) => roleplaySetup(db, mode),
      open: (setup) => createChat(startChat, process.env, config.models.roleplay, roleplaySystemPrompt(setup, founder()), CHAT_TIMEOUT_MS),
      coach: (setup, turns) => runCoach(ask, config.models.roleplay, setup, turns, readTips(config.knowledge), founder()),
      insert: (kept) => insertRoleplay(db, kept),
      saveTurns: (id, turns) => saveRoleplayTurns(db, id, turns),
      finish: (id, coaching, endedAt) => endRoleplay(db, id, coaching, endedAt),
      now,
    }),
  });
  const calendarApi = createCalendarApi({
    eventTypes: () => eventTypesAnswer(calcom),
    chooseEventType: (id) => saveEventTypeId(db, id),
    meeting: (callId, body) => sendInvite(db, calcom, callId, body, now()),
  });
  const reportApi = createReportApi({
    report: (period) => reportAnswer(db, now(), period, readMicTone(audioDir), readTips(config.knowledge)),
    openerChoices: () => openerChoices(readTips(config.knowledge)),
    chooseOpener: (name) => saveCurrentOpener(db, name),
    write: (body) => writeReportResult(db, { openersFile: join(config.knowledge, "openers.md"), icpLibraryFile: config.icpLibrary }, body, now()),
  });
  const whisperServer = createWhisperServer({
    command: config.whisperServer,
    model: config.whisperModel,
    spawn: nodeSpawnServer,
    fetch,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    after: (ms, run) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return () => clearTimeout(timer);
    },
  });
  // Ctrl+C ends node without an exit event: exit explicitly so the whisper-server child (and its GPU memory) goes with us.
  // Ctrl+C is how the founder stops: it ends the session too. A second Ctrl+C kills at once (the handler is gone).
  process.once("exit", whisperServer.stop);
  const exitClosingSession = async (): Promise<void> => {
    runner.stop();
    try {
      await runner.closeForExit();
    } catch (error) {
      console.error("the session could not be closed on exit; the next start resumes it:", error);
    }
    process.exit();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void exitClosingSession());
  const speechApi = createSpeechApi({ speechIn: config.speechIn, transcribe: whisperServer.transcribe, warm: whisperServer.warm });
  const files = createHandler(join(root, "dist"));
  await listen(async (request, response) => {
    const handled =
      (await api(request, response)) || (await calendarApi(request, response)) || (await coachApi(request, response)) || (await reportApi(request, response)) || (await speechApi(request, response));
    if (!handled) await files(request, response);
  }, PORT);
  console.log(`Powerhour on http://${HOST}:${PORT}/`);
}
