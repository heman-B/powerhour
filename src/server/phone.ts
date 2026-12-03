import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Check, Digit } from "../shared/types.ts";

// The only file that talks to the phone: adb for states, hang-up, keys and the call log; Phone Link
// (phone-link.ps1) to place a call. Every name the phone's output must carry is in the blocks below.
// Measured on the real phone (Android 16): `Phone Id=<i>` then one
// `m<Name>=<value>` line per field; mServiceState prints `{mVoiceRegState=0(IN_SERVICE), …`.
const DUMP = {
  slotHeader: /^\s*Phone Id=(\d+)\s*$/gm,
  foregroundState: /^\s*mForegroundCallState=(-?\d+)\s*$/m,
  ringingState: /^\s*mRingingCallState=(-?\d+)\s*$/m,
  incomingNumber: /^\s*mCallIncomingNumber=(.*)$/m,
  disconnectCause: /^\s*mCallDisconnectCause=(-?\d+)\s*$/m,
  voiceRegState: /^\s*mServiceState=\{mVoiceRegState=(\d+)/m,
};
const DUMPSYS = ["shell", "dumpsys", "telephony.registry"];
// `dumpsys isub` (measured on Android 16): one `[SubscriptionInfoInternal: id=… simSlotIndex=… carrierId=… displayName=… carrierName=…]`
// row per SIM, printed in several sections; simSlotIndex -1 = not in the phone. Android masks every ICCID after 9 digits, so a SIM is
// told apart by its carrier id. `defaultVoiceSubId=` is the default call SIM's subscription id, -1 = Android asks at every call.
const ISUB = {
  args: ["shell", "dumpsys", "isub"],
  row: /\[SubscriptionInfoInternal: id=(\d+) .* simSlotIndex=(-?\d+) .* carrierId=(-?\d+) displayName=(.*?) carrierName=/,
  defaultVoice: /^defaultVoiceSubId=(-?\d+)\s*$/m,
};
const ASKS_EVERY_CALL = "-1";
// `dumpsys bluetooth_manager` prints a `Profile: HeadsetService` section with `mActiveDevice: <address>`,
// `null` when no Bluetooth device takes call audio (AOSP HeadsetService.dump; the address measured on the real phone).
const BLUETOOTH = {
  args: ["shell", "dumpsys", "bluetooth_manager"],
  headsetSection: /^\s*Profile: HeadsetService\s*$([\s\S]*?)(?=^\s*Profile: |(?![\s\S]))/m,
  activeDevice: /^\s*mActiveDevice: (\S+)\s*$/m,
};
const CALL_LOG_URI = "content://call_log/calls";
const CALL_LOG_FIELDS = ["number", "date", "duration", "type", "subscription_id"];

// android.telephony.PreciseCallState and DisconnectCause values (AOSP, 2026-11-28).
const PRECISE_IDLE = 0;
const PRECISE_ACTIVE = 1;
const PRECISE_DIALING = 3;
const PRECISE_ALERTING = 4;
const PRECISE_INCOMING = 5;
const PRECISE_WAITING = 6;
const CAUSE_BUSY = 4;
const CAUSE_INVALID_NUMBER = 7;
const CAUSE_UNOBTAINABLE_NUMBER = 25;
const REG_STATE_IN_SERVICE = 0;

export const POLL_MS = 300;
export const WATCHDOG_MS = 3000;
const ADB_KILL_MS = 15_000; // a hung child process must not live forever; the 3 s watchdog is separate

const DIGIT_KEYS: Record<Digit, string> = {
  "0": "KEYCODE_0", "1": "KEYCODE_1", "2": "KEYCODE_2", "3": "KEYCODE_3", "4": "KEYCODE_4",
  "5": "KEYCODE_5", "6": "KEYCODE_6", "7": "KEYCODE_7", "8": "KEYCODE_8", "9": "KEYCODE_9",
  "*": "KEYCODE_STAR", "#": "KEYCODE_POUND",
};

// Runs `adb <args>`; resolves with stdout, rejects when adb fails. Handed in so tests pass a fake.
export type Exec = (args: string[]) => Promise<string>;

const execFileAsync = promisify(execFile);

export function adbExec(adbPath: string): Exec {
  return async (args) => {
    // maxBuffer: `dumpsys bluetooth_manager` on the real phone is over Node's 1 MB default.
    const { stdout } = await execFileAsync(adbPath, args, { timeout: ADB_KILL_MS, windowsHide: true, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    return stdout;
  };
}

// --- number check ---

// German numbers only; premium prefixes are refused because dialing them costs money.
export function germanNumberProblem(value: string): string | null {
  if (!/^\+49[1-9]\d{4,12}$/.test(value)) return "must be an E.164 number starting with +49, 7–15 digits, no spaces";
  if (value.startsWith("+49900") || value.startsWith("+49137")) return "premium numbers (+49900, +49137) are never dialed";
  return null;
}

// --- dump parsing ---

export interface Snapshot {
  phase: "idle" | "ringing" | "answered" | "other"; // the foreground call: ours dialing, or the one we talk in
  disconnectCause: number;
  incomingNumber: string | null; // a call is ringing in (also as call waiting): its number as the network sent it, "" = withheld; null = none ringing
}

function slotBlocks(dump: string): Map<number, string> {
  const headers = [...dump.matchAll(DUMP.slotHeader)];
  const blocks = new Map<number, string>();
  headers.forEach((header, position) => {
    const start = header.index + header[0].length;
    blocks.set(Number(header[1]), dump.slice(start, headers[position + 1]?.index ?? dump.length));
  });
  return blocks;
}

function numberField(block: string, pattern: RegExp, name: string, slot: number): number {
  const match = pattern.exec(block);
  if (match === null) throw new Error(`phone dump: slot ${slot} has no ${name}`);
  return Number(match[1]);
}

function phaseOf(foregroundState: number): Snapshot["phase"] {
  if (foregroundState === PRECISE_IDLE) return "idle";
  if (foregroundState === PRECISE_ACTIVE) return "answered";
  if (foregroundState === PRECISE_DIALING || foregroundState === PRECISE_ALERTING) return "ringing";
  return "other";
}

// mCallIncomingNumber keeps its last value after the call, so it counts only while mRingingCallState says a call rings in.
function incomingNumberOf(block: string, slot: number): string | null {
  const ringing = numberField(block, DUMP.ringingState, "mRingingCallState", slot);
  if (ringing !== PRECISE_INCOMING && ringing !== PRECISE_WAITING) return null;
  const match = DUMP.incomingNumber.exec(block);
  if (match === null) throw new Error(`phone dump: slot ${slot} has no mCallIncomingNumber`);
  return (match[1] ?? "").trim();
}

// Reads only the given slot: a call on the other SIM never shows up here.
export function parseSnapshot(dump: string, slot: number): Snapshot {
  const block = slotBlocks(dump).get(slot);
  if (block === undefined) throw new Error(`phone dump: no "Phone Id=${slot}" block`);
  return {
    phase: phaseOf(numberField(block, DUMP.foregroundState, "mForegroundCallState", slot)),
    disconnectCause: numberField(block, DUMP.disconnectCause, "mCallDisconnectCause", slot),
    incomingNumber: incomingNumberOf(block, slot),
  };
}

export function serviceSlots(dump: string): { slot: number; inService: boolean }[] {
  return [...slotBlocks(dump)].map(([slot, block]) => ({
    slot,
    inService: numberField(block, DUMP.voiceRegState, "mServiceState", slot) === REG_STATE_IN_SERVICE,
  }));
}

// --- following one call ---

export type UnansweredCause = "busy" | "dead" | "no_answer";

export type PhoneEvent =
  | { kind: "answered" }
  | { kind: "ended" } // an answered call hung up
  | { kind: "unanswered"; cause: UnansweredCause } // also: an incoming call that stopped ringing unanswered
  | { kind: "incoming"; number: string } // a call rings in, as the network sent its number
  | { kind: "lost"; reason: string }
  | { kind: "dialFailed"; reason: string }; // Phone Link refused before pressing Call: no call was ever placed

export interface CallTracker {
  answered: boolean;
  seenOngoing: boolean; // the dump showed dialing/alerting/active at least once
  hangupSent: boolean; // we hung up: idle then counts as the end even if dialing was never seen
  finished: boolean;
}

export const newTracker = (): CallTracker => ({ answered: false, seenOngoing: false, hangupSent: false, finished: false });

export function unansweredCause(disconnectCause: number): UnansweredCause {
  if (disconnectCause === CAUSE_BUSY) return "busy";
  if (disconnectCause === CAUSE_INVALID_NUMBER || disconnectCause === CAUSE_UNOBTAINABLE_NUMBER) return "dead";
  return "no_answer";
}

// Idle before the call ever showed (the polls while Phone Link places it) is no end: the call is still starting.
export function trackCall(tracker: CallTracker, snapshot: Snapshot): { tracker: CallTracker; event: PhoneEvent | null } {
  if (tracker.finished) return { tracker, event: null };
  if (snapshot.phase === "answered") {
    if (tracker.answered) return { tracker, event: null };
    return { tracker: { ...tracker, answered: true, seenOngoing: true }, event: { kind: "answered" } };
  }
  if (snapshot.phase === "ringing") return { tracker: { ...tracker, seenOngoing: true }, event: null };
  if (snapshot.phase === "idle" && (tracker.seenOngoing || tracker.hangupSent)) {
    const event: PhoneEvent = tracker.answered
      ? { kind: "ended" }
      : { kind: "unanswered", cause: unansweredCause(snapshot.disconnectCause) };
    return { tracker: { ...tracker, finished: true }, event };
  }
  return { tracker, event: null };
}

// --- following an incoming call ---

// One `incoming` per ring: `announced` stays true while the dump shows the ring already reported.
export function noticeIncoming(announced: boolean, snapshot: Snapshot): { announced: boolean; event: PhoneEvent | null } {
  if (snapshot.incomingNumber === null) return { announced: false, event: null };
  if (announced) return { announced, event: null };
  return { announced: true, event: { kind: "incoming", number: snapshot.incomingNumber } };
}

// Starts as a call that is already ringing. A ringing-in call is no foreground call (idle + a number), so
// trackCall alone would call it ended on the first poll.
export const newInboundTracker = (): CallTracker => ({ ...newTracker(), seenOngoing: true });

export function trackInbound(tracker: CallTracker, snapshot: Snapshot): { tracker: CallTracker; event: PhoneEvent | null } {
  if (snapshot.phase === "idle" && snapshot.incomingNumber !== null) return { tracker, event: null };
  return trackCall(tracker, snapshot);
}

// --- commands ---

function withWatchdog<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer from the phone within ${WATCHDOG_MS / 1000} s`)), WATCHDOG_MS);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Rejects when adb fails, the dump is unreadable or nothing answers in 3 s; the runner turns that into phone(lost).
export async function pollSnapshot(exec: Exec, slot: number): Promise<Snapshot> {
  return parseSnapshot(await withWatchdog(exec(DUMPSYS)), slot);
}

// Places one call to an E.164 number. `refused` = nothing was pressed (the reason, as the script said it);
// a rejection = unknown whether Call was pressed. Handed in so tests pass a fake.
export type DialAnswer = { placed: true } | { refused: string };
export type PlaceCall = (e164: string) => Promise<DialAnswer>;

// Runs powershell.exe with the arguments: resolves on exit 0, rejects with execFile's error otherwise. Handed in so tests pass a fake.
export type RunPowerShell = (args: string[]) => Promise<void>;

const PHONE_LINK_KILL_MS = 40_000; // the script gives up after 30 s on its own

export const runPowerShell: RunPowerShell = async (args) => {
  await execFileAsync("powershell.exe", args, { timeout: PHONE_LINK_KILL_MS, windowsHide: true, encoding: "utf8" });
};

// A call started on the phone keeps its audio there (Phone Link drops the Bluetooth audio after ~1 s);
// one placed through Phone Link's own dial window has it on the laptop from the first ring (spike (a), S9).
// phone-link.ps1 exits non-zero only when nothing was pressed; the timeout kill (`killed`/`signal` on execFile's error) says nothing.
export function phoneLinkCall(scriptPath: string, run: RunPowerShell): PlaceCall {
  return async (e164) => {
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Number", e164];
    try {
      await run(args);
      return { placed: true };
    } catch (error) {
      const { killed, signal, stdout } = error as { killed?: unknown; signal?: unknown; stdout?: unknown };
      if (killed === true || typeof signal === "string") throw new Error(`Phone Link did not finish in ${PHONE_LINK_KILL_MS / 1000} s: ${errorText(error)}`);
      const said = String(stdout ?? "").trim();
      return { refused: said === "" ? errorText(error) : said };
    }
  };
}

export async function dial(placeCall: PlaceCall, e164: string): Promise<DialAnswer> {
  const problem = germanNumberProblem(e164);
  if (problem !== null) throw new Error(`refusing to dial ${e164}: ${problem}`);
  return placeCall(e164);
}

async function keyEvent(exec: Exec, keyCode: string): Promise<void> {
  await exec(["shell", "input", "keyevent", keyCode]);
}

export const hangUp = (exec: Exec): Promise<void> => keyEvent(exec, "KEYCODE_ENDCALL");
// KEYCODE_MUTE toggles; the session knows whether the mic is muted.
export const toggleMute = (exec: Exec): Promise<void> => keyEvent(exec, "KEYCODE_MUTE");
export const sendDigit = (exec: Exec, digit: Digit): Promise<void> => keyEvent(exec, DIGIT_KEYS[digit]);

// --- call log ---

export interface CallLogRow {
  number: string;
  date: number;
  duration: number;
  type: number; // 1 in, 2 out, 3 missed
  subscriptionId: string;
}

function rowFields(line: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const part of line.replace(/^Row: \d+ /, "").split(", ")) {
    const at = part.indexOf("=");
    if (at > 0) fields.set(part.slice(0, at), part.slice(at + 1));
  }
  return fields;
}

// Only rows of the given SIM are ever turned into data; personal calls stay unread.
export function parseCallLog(output: string, subscriptionId: string): CallLogRow[] {
  const rows: CallLogRow[] = [];
  for (const line of output.split(/\r?\n/).filter((text) => text.startsWith("Row: "))) {
    const fields = rowFields(line);
    if (fields.get("subscription_id") !== subscriptionId) continue;
    const numeric = (name: string): number => {
      const value = Number(fields.get(name));
      if (fields.get(name) === undefined || !Number.isFinite(value)) throw new Error(`call log: no ${name} in "${line}"`);
      return value;
    };
    rows.push({ number: fields.get("number") ?? "", date: numeric("date"), duration: numeric("duration"), type: numeric("type"), subscriptionId });
  }
  return rows.sort((a, b) => b.date - a.date);
}

export async function readCallLog(exec: Exec, subscriptionId: string): Promise<CallLogRow[]> {
  if (!/^\d+$/.test(subscriptionId)) throw new Error(`call log: subscription id must be digits, got "${subscriptionId}"`);
  const output = await exec([
    "shell", "content", "query", "--uri", CALL_LOG_URI,
    "--projection", CALL_LOG_FIELDS.join(":"),
    "--where", `subscription_id=${subscriptionId}`, // asked for at the source so other SIMs' rows never leave the phone
  ]);
  return parseCallLog(output, subscriptionId);
}

const CALL_TYPE_INCOMING = 1;
const CALL_TYPE_OUTGOING = 2;
const CALL_TYPE_MISSED = 3;

// Missed calls nobody has dealt with: a later call to or from the same number, answered or not, means we reached out already.
// A withheld number ("") is no one number, so a later call never settles it. Oldest first, the order they are called back in.
export function unreturnedMissedCalls(log: CallLogRow[]): CallLogRow[] {
  const reachedOutSince = (missed: CallLogRow): boolean =>
    missed.number !== "" &&
    log.some((later) => later.number === missed.number && later.date > missed.date && (later.type === CALL_TYPE_INCOMING || later.type === CALL_TYPE_OUTGOING));
  return log.filter((row) => row.type === CALL_TYPE_MISSED && !reachedOutSince(row)).sort((first, second) => first.date - second.date);
}

// --- start checks ---

export interface StartChecks {
  checks: Check[];
  slot: number | null; // the SIM slot calls leave through; null when a check failed
  subscriptionId: string | null;
}

function parseDevices(output: string): { serial: string; state: string }[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("List of devices") && !line.startsWith("*"))
    .map((line) => {
      const [serial = "", state = ""] = line.split(/\s+/);
      return { serial, state };
    });
}

interface Sim {
  subscriptionId: string;
  slot: number; // simSlotIndex, 0-based
  carrierId: number;
  name: string;
}

interface Isub {
  sims: Sim[]; // every subscription once, also those not in the phone (slot -1)
  defaultVoiceSubscriptionId: string | null; // null: the dump has no such line
}

function parseIsub(output: string): Isub {
  const sims = new Map<string, Sim>();
  for (const line of output.split(/\r?\n/)) {
    const [, subscriptionId, slot, carrierId, name] = ISUB.row.exec(line) ?? [];
    if (subscriptionId === undefined || slot === undefined || carrierId === undefined || name === undefined) continue;
    if (!sims.has(subscriptionId)) sims.set(subscriptionId, { subscriptionId, slot: Number(slot), carrierId: Number(carrierId), name });
  }
  return { sims: [...sims.values()], defaultVoiceSubscriptionId: ISUB.defaultVoice.exec(output)?.[1] ?? null };
}

const check = (name: string, status: Check["status"], text: string): Check => ({ name, status, text });

const slotText = (sim: Sim): string => `slot ${sim.slot + 1}: ${sim.name} (carrier id ${sim.carrierId})`;

// The call SIM = the one active SIM with callSimCarrierId; it must be the default call SIM and in service.
function callSimCheck(isub: Isub, carrierId: number, inServiceSlots: number[]): { check: Check; sim: Sim | null } {
  const fail = (text: string): { check: Check; sim: null } => ({ check: check("call SIM", "fail", text), sim: null });
  const { defaultVoiceSubscriptionId } = isub;
  if (isub.sims.length === 0 || defaultVoiceSubscriptionId === null) {
    const missing = isub.sims.length === 0 ? "no SIM rows" : "no defaultVoiceSubId line";
    return fail(`cannot read "adb shell dumpsys isub" (${missing}): the output format changed, or the phone refused it`);
  }
  const active = isub.sims.filter((sim) => sim.slot >= 0);
  const matches = active.filter((sim) => sim.carrierId === carrierId);
  const [sim] = matches;
  if (sim === undefined) {
    return fail(`no active SIM has carrier id ${carrierId}: set callSimCarrierId in powerhour.config.json to one of: ${active.map(slotText).join("; ")}`);
  }
  if (matches.length > 1) return fail(`two active SIMs have carrier id ${carrierId} (${matches.map(slotText).join("; ")}): callSimCarrierId cannot tell them apart`);
  if (defaultVoiceSubscriptionId === ASKS_EVERY_CALL) {
    return fail(`Android asks which SIM to use for every call: set ${sim.name} as the default SIM for calls in the SIM settings`);
  }
  if (defaultVoiceSubscriptionId !== sim.subscriptionId) {
    const defaultName = isub.sims.find((other) => other.subscriptionId === defaultVoiceSubscriptionId)?.name ?? `subscription ${defaultVoiceSubscriptionId}`;
    return fail(`the default call SIM is ${defaultName}, not ${sim.name}: set ${sim.name} as the default SIM for calls in the SIM settings`);
  }
  if (!inServiceSlots.includes(sim.slot)) return fail("the prepaid SIM is not in service: no signal, or it is switched off");
  return { check: check("call SIM", "ok", `calls leave through ${sim.name} (slot ${sim.slot + 1})`), sim };
}

// A warning, not a refusal: calls still dial, only their sound stays on the phone.
function callAudioCheck(bluetoothDump: string): Check {
  const section = BLUETOOTH.headsetSection.exec(bluetoothDump)?.[1];
  const device = section === undefined ? undefined : BLUETOOTH.activeDevice.exec(section)?.[1];
  if (device === undefined) return check("call audio", "warn", `cannot read "adb shell dumpsys bluetooth_manager" (no HeadsetService mActiveDevice): call sound may stay on the phone`);
  if (device === "null") {
    return check("call audio", "warn", "the phone has no Bluetooth link to the laptop, so call sound stays on the phone: phone Settings → Connections → Bluetooth → the laptop → Calls on, then tap it to connect");
  }
  return check("call audio", "ok", "call sound goes to the laptop over Bluetooth (Phone Link)");
}

// carrierId = config.callSimCarrierId.
export async function runStartChecks(exec: Exec, carrierId: number): Promise<StartChecks> {
  const refused = (problem: Check): StartChecks => ({ checks: [problem], slot: null, subscriptionId: null });
  let devices: ReturnType<typeof parseDevices>;
  try {
    devices = parseDevices(await exec(["devices"]));
  } catch (error) {
    return refused(check("phone", "fail", `adb does not run: ${errorText(error)}`));
  }
  if (devices.length === 0) return refused(check("phone", "fail", "no phone found: plug it in over USB and allow USB debugging"));
  if (devices.length > 1) return refused(check("phone", "fail", `${devices.length} devices are connected: leave exactly one phone plugged in`));
  const [device] = devices;
  if (device?.state !== "device") return refused(check("phone", "fail", `the phone is "${device?.state}": unlock it and accept the USB debugging prompt`));

  let dump: string;
  let isubDump: string;
  let bluetoothDump: string;
  try {
    dump = await exec(DUMPSYS);
    isubDump = await exec(ISUB.args);
    bluetoothDump = await exec(BLUETOOTH.args);
  } catch (error) {
    return refused(check("phone", "fail", `the phone does not answer: ${errorText(error)}`));
  }

  const checks: Check[] = [check("phone", "ok", "phone connected")];
  let services: ReturnType<typeof serviceSlots>;
  try {
    services = serviceSlots(dump);
  } catch (error) {
    return refused(check("phone", "fail", errorText(error)));
  }
  const inService = services.filter((entry) => entry.inService);
  checks.push(inService.length === 0 ? check("sim", "fail", "no SIM is in service") : check("sim", "ok", "SIM in service"));

  const callSim = callSimCheck(parseIsub(isubDump), carrierId, inService.map((entry) => entry.slot));
  checks.push(callSim.check);
  if (inService.length > 1) checks.push(check("main SIM", "warn", "two SIMs are active: switch the main SIM off for the hour"));
  checks.push(callAudioCheck(bluetoothDump));

  if (checks.some((entry) => entry.status === "fail") || callSim.sim === null) return { checks, slot: null, subscriptionId: null };
  return { checks, slot: callSim.sim.slot, subscriptionId: callSim.sim.subscriptionId };
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
