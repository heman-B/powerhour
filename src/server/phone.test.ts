import { describe, it } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  POLL_MS, WATCHDOG_MS, dial, germanNumberProblem, hangUp, newInboundTracker, newTracker, noticeIncoming, parseCallLog, parseSnapshot, phoneLinkCall,
  pollSnapshot, readCallLog, runStartChecks, sendDigit, serviceSlots, toggleMute, trackCall, trackInbound, unreturnedMissedCalls,
} from "./phone.ts";
import type { CallLogRow, CallTracker, Exec, PhoneEvent, PlaceCall, RunPowerShell, Snapshot } from "./phone.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
const PREPAID_SLOT = 1; // slot 0 is the main SIM in every dump fixture

// Answers each adb command by its joined arguments; an unplanned command fails the test loudly.
function fakeExec(answers: Record<string, string | Error>): { exec: Exec; sent: string[] } {
  const sent: string[] = [];
  const exec: Exec = async (args) => {
    const command = args.join(" ");
    sent.push(command);
    const answer = answers[command];
    if (answer === undefined) throw new Error(`unplanned adb call: ${command}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { exec, sent };
}

const DUMPSYS = "shell dumpsys telephony.registry";
const ISUB = "shell dumpsys isub";
const BLUETOOTH = "shell dumpsys bluetooth_manager";
const ONE_DEVICE = "List of devices attached\nR58M1234ABC\tdevice\n\n";
const CARRIER_ID = 9101; // the business SIM in fixtures/isub.txt: Beispielfunk, subscription 3, simSlotIndex 1 (the other: Probemobil, 4, slot 0)

// fixtures/isub.txt is the real dump, whose default call SIM is -1; the tests set the one they need.
function isubWithDefault(defaultVoice: string): string {
  return fixture("isub.txt").replace("defaultVoiceSubId=-1", `defaultVoiceSubId=${defaultVoice}`);
}

function startAnswers(dumpName: string, defaultVoice: string, isub: string = isubWithDefault(defaultVoice)): Record<string, string> {
  return { devices: ONE_DEVICE, [DUMPSYS]: fixture(dumpName), [ISUB]: isub, [BLUETOOTH]: fixture("bluetooth-linked.txt") };
}

async function callSimCheck(answers: Record<string, string>, carrierId: number = CARRIER_ID) {
  const result = await runStartChecks(fakeExec(answers).exec, carrierId);
  return { result, callSim: result.checks.find((entry) => entry.name === "call SIM") };
}

// Feeds the dump fixtures through the tracker in order and returns the events that came out.
function follow(names: string[], tracker: CallTracker = newTracker()): (PhoneEvent | null)[] {
  return names.map((name) => {
    const polled = trackCall(tracker, parseSnapshot(fixture(name), PREPAID_SLOT));
    tracker = polled.tracker;
    return polled.event;
  });
}

describe("dump parser", () => {
  it("reads dialing, alerting, active and idle as ringing, ringing, answered, idle", () => {
    const phases = ["dump-dialing.txt", "dump-alerting.txt", "dump-active.txt", "dump-idle.txt"].map(
      (name) => parseSnapshot(fixture(name), PREPAID_SLOT).phase,
    );
    assert.deepEqual(phases, ["ringing", "ringing", "answered", "idle"]);
  });

  it("reads the disconnect cause of the prepaid slot", () => {
    const causes = ["dump-idle-busy.txt", "dump-idle-invalid.txt", "dump-idle-unobtainable.txt", "dump-idle-local.txt"].map(
      (name) => parseSnapshot(fixture(name), PREPAID_SLOT).disconnectCause,
    );
    assert.deepEqual(causes, [4, 7, 25, 3]);
  });

  it("ignores a call on the main slot when reading the prepaid slot", () => {
    const dump = fixture("dump-main-slot-call.txt");
    assert.equal(parseSnapshot(dump, PREPAID_SLOT).phase, "idle");
    assert.equal(parseSnapshot(dump, 0).phase, "answered");
  });

  it("throws, naming the field, when the slot block lacks a call state", () => {
    const broken = fixture("dump-idle.txt").replaceAll("mForegroundCallState=", "mSomethingElse=");
    assert.throws(() => parseSnapshot(broken, PREPAID_SLOT), /slot 1 has no mForegroundCallState/);
  });

  it("throws when the slot does not exist in the dump", () => {
    assert.throws(() => parseSnapshot(fixture("dump-idle.txt"), 2), /no "Phone Id=2" block/);
  });

  it("lists which slots are in service", () => {
    assert.deepEqual(serviceSlots(fixture("dump-main-sim-off.txt")), [
      { slot: 0, inService: false },
      { slot: 1, inService: true },
    ]);
  });
});

describe("following a call", () => {
  it("tells answered then ended for a call that was picked up", () => {
    const events = follow(["dump-dialing.txt", "dump-alerting.txt", "dump-active.txt", "dump-active.txt", "dump-idle.txt"]);
    assert.deepEqual(events, [null, null, { kind: "answered" }, null, { kind: "ended" }]);
  });

  it("reports busy when the call ended with the busy cause", () => {
    assert.deepEqual(follow(["dump-alerting.txt", "dump-idle-busy.txt"])[1], { kind: "unanswered", cause: "busy" });
  });

  it("reports a dead number for the invalid-number cause", () => {
    assert.deepEqual(follow(["dump-dialing.txt", "dump-idle-invalid.txt"])[1], { kind: "unanswered", cause: "dead" });
  });

  it("reports a dead number for the unobtainable-number cause", () => {
    assert.deepEqual(follow(["dump-dialing.txt", "dump-idle-unobtainable.txt"])[1], { kind: "unanswered", cause: "dead" });
  });

  it("reports no answer when the call ended without ever being active and with no such cause", () => {
    assert.deepEqual(follow(["dump-alerting.txt", "dump-idle.txt"])[1], { kind: "unanswered", cause: "no_answer" });
  });

  it("reports no answer when we hung up (local disconnect cause)", () => {
    assert.deepEqual(follow(["dump-alerting.txt", "dump-idle-local.txt"])[1], { kind: "unanswered", cause: "no_answer" });
  });

  it("does not call idle before the call showed up an end", () => {
    assert.deepEqual(follow(["dump-idle.txt", "dump-idle.txt"]), [null, null]);
  });

  it("ends a call we hung up on even when dialing was never seen", () => {
    const events = follow(["dump-idle-local.txt"], { ...newTracker(), hangupSent: true });
    assert.deepEqual(events, [{ kind: "unanswered", cause: "no_answer" }]);
  });

  it("tells each end only once", () => {
    const events = follow(["dump-alerting.txt", "dump-idle-busy.txt", "dump-idle-busy.txt"]);
    assert.deepEqual(events.slice(1), [{ kind: "unanswered", cause: "busy" }, null]);
  });
});

describe("3 s watchdog", () => {
  const NEVER: Exec = () => new Promise<string>(() => undefined);

  async function settledAfter(context: TestContext, exec: Exec, elapsedMs: number): Promise<"pending" | "rejected" | "resolved"> {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    let outcome: "pending" | "rejected" | "resolved" = "pending";
    pollSnapshot(exec, PREPAID_SLOT).then(
      () => (outcome = "resolved"),
      () => (outcome = "rejected"),
    );
    context.mock.timers.tick(elapsedMs);
    await new Promise((resolve) => setImmediate(resolve));
    return outcome;
  }

  it("uses 3000 ms and polls every 300 ms", () => {
    assert.equal(WATCHDOG_MS, 3000);
    assert.equal(POLL_MS, 300);
  });

  it("does not fire at 2.9 s", async (context) => {
    assert.equal(await settledAfter(context, NEVER, 2900), "pending");
  });

  it("fires at 3 s", async (context) => {
    assert.equal(await settledAfter(context, NEVER, 3000), "rejected");
  });

  it("explains the lost phone in the rejection", async (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const polled = pollSnapshot(NEVER, PREPAID_SLOT);
    context.mock.timers.tick(WATCHDOG_MS);
    await assert.rejects(polled, /no answer from the phone within 3 s/);
  });

  it("returns the snapshot when the phone answers in time", async () => {
    const { exec } = fakeExec({ [DUMPSYS]: fixture("dump-active.txt") });
    const snapshot: Snapshot = await pollSnapshot(exec, PREPAID_SLOT);
    assert.equal(snapshot.phase, "answered");
  });

  it("passes an adb failure on instead of hiding it", async () => {
    const { exec } = fakeExec({ [DUMPSYS]: new Error("device offline") });
    await assert.rejects(pollSnapshot(exec, PREPAID_SLOT), /device offline/);
  });
});

describe("call log", () => {
  it("keeps only the prepaid SIM's rows, newest first", () => {
    const rows = parseCallLog(fixture("call-log.txt"), "3");
    assert.deepEqual(rows.map((row) => row.number), ["+494066969400", "+493023125678", "+496990009011"]);
    assert.deepEqual(rows[0], { number: "+494066969400", date: 1764321000000, duration: 34, type: 2, subscriptionId: "3" });
  });

  it("never returns a row of the main SIM or one without a SIM", () => {
    const numbers = parseCallLog(fixture("call-log.txt"), "3").map((row) => row.number);
    assert.ok(!numbers.includes("+491713920001"));
    assert.deepEqual(parseCallLog(fixture("call-log.txt"), "9"), []);
  });

  it("throws on a matching row with no usable duration", () => {
    assert.throws(() => parseCallLog("Row: 0 number=+4930, date=1, type=2, subscription_id=3", "3"), /no duration/);
  });

  it("asks the phone only for the prepaid SIM's rows", async () => {
    const { exec, sent } = fakeExec({
      "shell content query --uri content://call_log/calls --projection number:date:duration:type:subscription_id --where subscription_id=3":
        fixture("call-log.txt"),
    });
    assert.equal((await readCallLog(exec, "3")).length, 3);
    assert.equal(sent.length, 1);
  });

  it("refuses a subscription id that is not digits", async () => {
    const { exec } = fakeExec({});
    await assert.rejects(readCallLog(exec, "3; rm -rf /"), /must be digits/);
  });
});

describe("start checks", () => {
  it("passes with one phone, the business SIM alone in service and as default call SIM", async () => {
    const { exec } = fakeExec(startAnswers("dump-main-sim-off.txt", "3"));
    const result = await runStartChecks(exec, CARRIER_ID);
    assert.deepEqual(result.checks.map((entry) => [entry.name, entry.status]), [["phone", "ok"], ["sim", "ok"], ["call SIM", "ok"], ["call audio", "ok"]]);
    assert.equal(result.slot, 1);
    assert.equal(result.subscriptionId, "3");
    assert.match(result.checks[2]?.text ?? "", /Beispielfunk \(slot 2\)/);
  });

  it("asks the phone for `dumpsys isub` and nothing about siminfo or the voice setting", async () => {
    const { exec, sent } = fakeExec(startAnswers("dump-main-sim-off.txt", "3"));
    await runStartChecks(exec, CARRIER_ID);
    assert.deepEqual(sent, ["devices", "shell dumpsys telephony.registry", "shell dumpsys isub", "shell dumpsys bluetooth_manager"]);
  });

  it("refuses when the default call SIM is -1, because Android then asks at every call", async () => {
    const { result, callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "-1"));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /asks which SIM to use for every call/);
    assert.match(callSim?.text ?? "", /set Beispielfunk as the default SIM for calls/);
    assert.equal(result.slot, null);
    assert.equal(result.subscriptionId, null);
  });

  it("refuses when the default call SIM is the other SIM, naming both", async () => {
    const { result, callSim } = await callSimCheck(startAnswers("dump-idle.txt", "4"));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /default call SIM is Probemobil, not Beispielfunk/);
    assert.equal(result.slot, null);
    assert.equal(result.subscriptionId, null);
  });

  it("refuses with every active SIM listed, and the config key named, when no active SIM has the carrier id", async () => {
    const { result, callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3"), 9999);
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /no active SIM has carrier id 9999/);
    assert.match(callSim?.text ?? "", /callSimCarrierId in powerhour\.config\.json/);
    assert.match(callSim?.text ?? "", /slot 1: Probemobil \(carrier id 9103\)/);
    assert.match(callSim?.text ?? "", /slot 2: Beispielfunk \(carrier id 9101\)/);
    assert.equal(result.slot, null);
  });

  it("lists each SIM once although the dump prints every row twice", async () => {
    const { callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3"), 9999);
    assert.equal(callSim?.text.match(/Beispielfunk/g)?.length, 1);
    assert.equal(callSim?.text.match(/Probemobil/g)?.length, 1);
  });

  it("counts a SIM that appears in two sections of the dump as one SIM, not as two with the same carrier id", async () => {
    const { callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3"));
    assert.equal(callSim?.status, "ok");
  });

  it("does not count a SIM that is no longer in a slot (slot -1)", async () => {
    // Testnetz, carrier id 9102, is subscription 2 with simSlotIndex=-1 in fixtures/isub.txt
    const { callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3"), 9102);
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /no active SIM has carrier id 9102/);
    assert.doesNotMatch(callSim?.text ?? "", /Testnetz/);
  });

  it("refuses when two active SIMs share the carrier id", async () => {
    const twinned = fixture("isub.txt").replaceAll("carrierId=9103", "carrierId=9101");
    const { result, callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3", twinned));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /two active SIMs have carrier id 9101/);
    assert.match(callSim?.text ?? "", /slot 1: Probemobil/);
    assert.match(callSim?.text ?? "", /slot 2: Beispielfunk/);
    assert.equal(result.slot, null);
  });

  it("refuses, naming `dumpsys isub`, when the dump has no subscription rows", async () => {
    const { result, callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3", "Permission Denial: can't dump isub\n"));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /dumpsys isub/);
    assert.doesNotMatch(callSim?.text ?? "", /no active SIM/);
    assert.equal(result.slot, null);
  });

  it("refuses, naming `dumpsys isub`, when the dump has rows but no defaultVoiceSubId line", async () => {
    const noDefault = fixture("isub.txt").replace("defaultVoiceSubId=-1\n", "");
    const { callSim } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3", noDefault));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /dumpsys isub.*no defaultVoiceSubId line/);
  });

  it("fails with no device", async () => {
    const { exec } = fakeExec({ devices: "List of devices attached\n\n" });
    const result = await runStartChecks(exec, CARRIER_ID);
    assert.equal(result.checks[0]?.status, "fail");
    assert.match(result.checks[0]?.text ?? "", /no phone found/);
    assert.equal(result.slot, null);
  });

  it("fails with two devices", async () => {
    const { exec } = fakeExec({ devices: "List of devices attached\nAAA\tdevice\nBBB\tdevice\n" });
    const result = await runStartChecks(exec, CARRIER_ID);
    assert.equal(result.checks[0]?.status, "fail");
    assert.match(result.checks[0]?.text ?? "", /2 devices/);
  });

  it("fails when the phone has not accepted USB debugging", async () => {
    const { exec } = fakeExec({ devices: "List of devices attached\nAAA\tunauthorized\n" });
    assert.match((await runStartChecks(exec, CARRIER_ID)).checks[0]?.text ?? "", /"unauthorized"/);
  });

  it("fails when adb itself does not run", async () => {
    const { exec } = fakeExec({ devices: new Error("spawn adb ENOENT") });
    const result = await runStartChecks(exec, CARRIER_ID);
    assert.equal(result.checks[0]?.status, "fail");
    assert.match(result.checks[0]?.text ?? "", /spawn adb ENOENT/);
  });

  it("refuses when the business SIM is the default but has no service", async () => {
    const { callSim } = await callSimCheck(startAnswers("dump-prepaid-off.txt", "3"));
    assert.equal(callSim?.status, "fail");
    assert.match(callSim?.text ?? "", /prepaid SIM is not in service/);
  });

  it("refuses when no SIM is in service", async () => {
    const { result } = await callSimCheck(startAnswers("dump-no-service.txt", "3"));
    assert.equal(result.checks.find((entry) => entry.name === "sim")?.status, "fail");
    assert.equal(result.slot, null);
  });

  it("warns, but still allows the session, when two SIMs are active", async () => {
    const { result } = await callSimCheck(startAnswers("dump-idle.txt", "3"));
    assert.equal(result.checks.find((entry) => entry.name === "main SIM")?.status, "warn");
    assert.ok(result.checks.every((entry) => entry.status !== "fail"));
    assert.equal(result.slot, 1);
  });

  it("says call sound reaches the laptop when the phone's Bluetooth call link is active", async () => {
    const { result } = await callSimCheck(startAnswers("dump-main-sim-off.txt", "3"));
    assert.deepEqual(result.checks.find((entry) => entry.name === "call audio"), { name: "call audio", status: "ok", text: "call sound goes to the laptop over Bluetooth (Phone Link)" });
  });

  it("warns, but still allows the session, when no Bluetooth device takes the call sound", async () => {
    const answers = startAnswers("dump-main-sim-off.txt", "3");
    answers[BLUETOOTH] = (answers[BLUETOOTH] as string).replace("mActiveDevice: XX:XX:XX:XX:00:02", "mActiveDevice: null");
    const { result } = await callSimCheck(answers);
    const audio = result.checks.find((entry) => entry.name === "call audio");
    assert.equal(audio?.status, "warn");
    assert.match(audio?.text ?? "", /Bluetooth → the laptop → Calls on/);
    assert.equal(result.slot, PREPAID_SLOT);
  });

  it("reads mActiveDevice only from the HeadsetService section", async () => {
    const answers = startAnswers("dump-main-sim-off.txt", "3");
    answers[BLUETOOTH] = (answers[BLUETOOTH] as string).replace(/(Profile: HeadsetService[\s\S]*?)mActiveDevice: \S+/, "$1mActiveDevice: null");
    const { result } = await callSimCheck(answers); // the A2DP section before it still names a device
    assert.equal(result.checks.find((entry) => entry.name === "call audio")?.status, "warn");
  });

  it("warns that it cannot read the Bluetooth dump when the HeadsetService section is missing", async () => {
    const answers = startAnswers("dump-main-sim-off.txt", "3");
    answers[BLUETOOTH] = "Profile: A2dpService\n  mActiveDevice: XX:XX:XX:XX:00:01\n";
    const { result } = await callSimCheck(answers);
    assert.match(result.checks.find((entry) => entry.name === "call audio")?.text ?? "", /cannot read "adb shell dumpsys bluetooth_manager"/);
  });

  it("fails loudly when the dump has no service state", async () => {
    const broken = startAnswers("dump-main-sim-off.txt", "3");
    broken[DUMPSYS] = (broken[DUMPSYS] as string).replaceAll("mServiceState=", "mSomethingElse=");
    const result = await runStartChecks(fakeExec(broken).exec, CARRIER_ID);
    assert.match(result.checks[0]?.text ?? "", /no mServiceState/);
  });
});

describe("phoneLinkCall", () => {
  const NUMBER = "+493023125678";
  const SCRIPT = "C:\\powerhour\\phone-link.ps1";
  // What execFile rejects with: the child's stdout/stderr and exit code, `killed`/`signal` set when the timeout killed it.
  const exited = (code: number, stdout: string): Error => Object.assign(new Error(`Command failed: powershell.exe\n`), { code, stdout, stderr: "" });
  const timedOut = (): Error => Object.assign(new Error("Command failed: powershell.exe\n"), { code: null, killed: true, signal: "SIGTERM", stdout: "" });
  const runner = (outcome: Error | null): { run: RunPowerShell; calls: string[][] } => {
    const calls: string[][] = [];
    const run: RunPowerShell = async (args) => {
      calls.push(args);
      if (outcome !== null) throw outcome;
    };
    return { run, calls };
  };

  it("answers placed when the script exits 0, and hands it the script path and the number", async () => {
    const { run, calls } = runner(null);
    assert.deepEqual(await phoneLinkCall(SCRIPT, run)(NUMBER), { placed: true });
    assert.deepEqual(calls[0]?.slice(-4), ["-File", SCRIPT, "-Number", NUMBER]);
  });

  it("answers refused with the script's own words when it exits non-zero", async () => {
    const said = "Phone Link shows X, not Y: nothing pressed";
    assert.deepEqual(await phoneLinkCall(SCRIPT, runner(exited(1, `${said}\r\n`)).run)(NUMBER), { refused: said });
  });

  it("answers refused with the error text when a non-zero exit left no stdout (a parse error)", async () => {
    const answer = await phoneLinkCall(SCRIPT, runner(exited(1, "")).run)(NUMBER);
    assert.deepEqual(answer, { refused: "Command failed: powershell.exe\n" });
  });

  it("rejects when the 40 s timeout killed the script: whether Call was pressed is unknown", async () => {
    await assert.rejects(phoneLinkCall(SCRIPT, runner(timedOut()).run)(NUMBER), /Phone Link did not finish in 40 s/);
  });

  it("rejects when a signal ended the script even without the killed flag", async () => {
    const signalled = Object.assign(new Error("terminated"), { code: null, signal: "SIGKILL", stdout: "partial" });
    await assert.rejects(phoneLinkCall(SCRIPT, runner(signalled).run)(NUMBER), /Phone Link did not finish/);
  });
});

describe("commands", () => {
  const NUMBER = "+493023125678";

  const fakePlaceCall = (fails = false): { placeCall: PlaceCall; placed: string[] } => {
    const placed: string[] = [];
    const placeCall: PlaceCall = async (e164) => {
      placed.push(e164);
      if (fails) throw new Error("Phone Link did not finish in 40 s");
      return { placed: true };
    };
    return { placeCall, placed };
  };

  it("dials through the call placer and returns its answer", async () => {
    const { placeCall, placed } = fakePlaceCall();
    assert.deepEqual(await dial(placeCall, NUMBER), { placed: true });
    assert.deepEqual(placed, [NUMBER]);
  });

  it("returns a refusal of the placer as it is", async () => {
    const refusing: PlaceCall = async () => ({ refused: "Phone Link shows X, not Y: nothing pressed" });
    assert.deepEqual(await dial(refusing, NUMBER), { refused: "Phone Link shows X, not Y: nothing pressed" });
  });

  it("passes on a placer that throws", async () => {
    await assert.rejects(dial(fakePlaceCall(true).placeCall, NUMBER), /Phone Link did not finish/);
  });

  it("never sends a number that is not a plain German E.164 number", async () => {
    const { placeCall, placed } = fakePlaceCall();
    await assert.rejects(dial(placeCall, "+4930; reboot"), /refusing to dial/);
    assert.deepEqual(placed, []);
  });

  it("sends the hang-up, mute and digit key events", async () => {
    const { exec, sent } = fakeExec({
      "shell input keyevent KEYCODE_ENDCALL": "",
      "shell input keyevent KEYCODE_MUTE": "",
      "shell input keyevent KEYCODE_5": "",
      "shell input keyevent KEYCODE_STAR": "",
      "shell input keyevent KEYCODE_POUND": "",
    });
    await hangUp(exec);
    await toggleMute(exec);
    await sendDigit(exec, "5");
    await sendDigit(exec, "*");
    await sendDigit(exec, "#");
    assert.equal(sent.length, 5);
  });

  const accepted = ["+493023125678", "+494066969401", "+491713920001"];
  const refused: [string, RegExp][] = [
    ["030 23125456", /E\.164/],
    ["+4300123456", /E\.164/],
    ["+49 30 23125456", /E\.164/],
    ["+4930", /E\.164/],
    ["+4903023125123", /E\.164/],
    ["+4930231256789012", /E\.164/],
    ["+4990012345678", /premium/],
    ["+4913712345678", /premium/],
  ];
  for (const number of accepted) {
    it(`accepts ${number} as a test number`, () => assert.equal(germanNumberProblem(number), null));
  }
  for (const [number, reason] of refused) {
    it(`refuses ${number} as a test number`, () => assert.match(germanNumberProblem(number) ?? "", reason));
  }
});

// The idle dump with a call ringing in on one slot: the ringing state and the incoming number are the only lines changed.
function ringingIn(slot: 0 | 1, ringingState: number, number: string): string {
  const [first = "", second = ""] = fixture("dump-idle.txt").split("Phone Id=1");
  const change = (block: string): string => block.replace("mRingingCallState=0", `mRingingCallState=${ringingState}`).replace("mCallIncomingNumber=", `mCallIncomingNumber=${number}`);
  return slot === 0 ? `${change(first)}Phone Id=1${second}` : `${first}Phone Id=1${change(second)}`;
}

describe("an incoming call in the dump", () => {
  const NUMBER = "+493023125678";

  it("reads the number while a call rings in, whether it is the first call (5) or call waiting (6)", () => {
    assert.equal(parseSnapshot(ringingIn(1, 5, NUMBER), PREPAID_SLOT).incomingNumber, NUMBER);
    assert.equal(parseSnapshot(ringingIn(1, 6, NUMBER), PREPAID_SLOT).incomingNumber, NUMBER);
  });

  it("reads no number once the ring stopped, even though the dump keeps the last one", () => {
    assert.equal(parseSnapshot(ringingIn(1, 0, NUMBER), PREPAID_SLOT).incomingNumber, null);
    assert.equal(parseSnapshot(fixture("dump-idle.txt"), PREPAID_SLOT).incomingNumber, null);
  });

  it("reads a withheld number as an empty string, not as no call", () => {
    assert.equal(parseSnapshot(ringingIn(1, 5, ""), PREPAID_SLOT).incomingNumber, "");
  });

  it("ignores a call ringing in on the main SIM", () => {
    const dump = ringingIn(0, 5, NUMBER);
    assert.equal(parseSnapshot(dump, PREPAID_SLOT).incomingNumber, null);
    assert.equal(parseSnapshot(dump, 0).incomingNumber, NUMBER);
  });

  it("a ring leaves the foreground idle, so the snapshot reads as idle with a number", () => {
    const snapshot = parseSnapshot(ringingIn(1, 5, NUMBER), PREPAID_SLOT);
    assert.deepEqual([snapshot.phase, snapshot.incomingNumber], ["idle", NUMBER]);
  });

  it("throws, naming the field, when the slot has no ringing state", () => {
    const broken = ringingIn(1, 5, NUMBER).replaceAll("mRingingCallState=", "mSomethingElse=");
    assert.throws(() => parseSnapshot(broken, PREPAID_SLOT), /slot 1 has no mRingingCallState/);
  });

  it("throws, naming the field, when a ringing slot has no incoming number line", () => {
    const broken = ringingIn(1, 5, NUMBER).replaceAll("mCallIncomingNumber=", "mSomethingElse=");
    assert.throws(() => parseSnapshot(broken, PREPAID_SLOT), /slot 1 has no mCallIncomingNumber/);
  });
});

describe("telling an incoming call", () => {
  const NUMBER = "+493023125678";
  const snapshot = (dump: string): Snapshot => parseSnapshot(dump, PREPAID_SLOT);
  const ring = snapshot(ringingIn(1, 5, NUMBER));
  const quiet = snapshot(fixture("dump-idle.txt"));

  it("reports one incoming per ring, then another for the next ring", () => {
    const first = noticeIncoming(false, ring);
    assert.deepEqual(first, { announced: true, event: { kind: "incoming", number: NUMBER } });
    const same = noticeIncoming(first.announced, ring);
    assert.deepEqual(same, { announced: true, event: null });
    const over = noticeIncoming(same.announced, quiet);
    assert.deepEqual(over, { announced: false, event: null });
    assert.deepEqual(noticeIncoming(over.announced, ring).event, { kind: "incoming", number: NUMBER });
  });

  it("reports a withheld number as an incoming call too", () => {
    assert.deepEqual(noticeIncoming(false, snapshot(ringingIn(1, 5, ""))).event, { kind: "incoming", number: "" });
  });

  // Feeds snapshots through the inbound tracker; null = no event.
  function followInbound(snapshots: Snapshot[]): (PhoneEvent | null)[] {
    let tracker = newInboundTracker();
    return snapshots.map((each) => {
      const polled = trackInbound(tracker, each);
      tracker = polled.tracker;
      return polled.event;
    });
  }

  it("waits while it rings: idle with a number is no end", () => {
    assert.deepEqual(followInbound([ring, ring, ring]), [null, null, null]);
  });

  it("tells answered when the call becomes active, then ended when it is hung up", () => {
    const active = snapshot(fixture("dump-active.txt"));
    assert.deepEqual(followInbound([ring, active, active, quiet]), [null, { kind: "answered" }, null, { kind: "ended" }]);
  });

  it("tells unanswered when it stops ringing without ever being active", () => {
    assert.deepEqual(followInbound([ring, quiet, quiet]), [null, { kind: "unanswered", cause: "no_answer" }, null]);
  });
});

describe("missed calls in the call log", () => {
  const row = (number: string, date: number, type: number): CallLogRow => ({ number, date, duration: 0, type, subscriptionId: "3" });
  const NUMBER = "+496990009011";

  it("takes the prepaid SIM's missed calls, oldest first, and leaves answered and outgoing calls out", () => {
    const missed = unreturnedMissedCalls([row("+496990009002", 300, 3), row("+496990009001", 100, 3), row(NUMBER, 200, 1), row("+496990009009", 250, 2)]);
    assert.deepEqual(missed.map((entry) => entry.number), ["+496990009001", "+496990009002"]);
  });

  it("reads the fixture's one missed call on the prepaid SIM", () => {
    assert.deepEqual(unreturnedMissedCalls(parseCallLog(fixture("call-log.txt"), "3")).map((entry) => entry.number), [NUMBER]);
  });

  it("ignores a missed call on the main SIM: its row never leaves the parser", async () => {
    const mixed = [
      "Row: 0 number=+496990009001, date=100, duration=0, type=3, subscription_id=2",
      "Row: 1 number=+496990009002, date=200, duration=0, type=3, subscription_id=3",
    ].join("\n");
    const { exec } = fakeExec({
      "shell content query --uri content://call_log/calls --projection number:date:duration:type:subscription_id --where subscription_id=3": mixed,
    });
    assert.deepEqual(unreturnedMissedCalls(await readCallLog(exec, "3")).map((entry) => entry.number), ["+496990009002"]);
  });

  it("drops a miss that a later call to or from the same number settled", () => {
    for (const type of [1, 2]) {
      assert.deepEqual(unreturnedMissedCalls([row(NUMBER, 100, 3), row(NUMBER, 200, type)]), [], `type ${type}`);
    }
  });

  it("keeps a miss when the later call was before it, to another number, or itself missed", () => {
    const missed = row(NUMBER, 200, 3);
    assert.equal(unreturnedMissedCalls([missed, row(NUMBER, 100, 2)]).length, 1);
    assert.equal(unreturnedMissedCalls([missed, row("+496990009001", 300, 2)]).length, 1);
    assert.equal(unreturnedMissedCalls([missed, row(NUMBER, 300, 3)]).length, 2);
  });

  it("never settles a withheld number: a later call from a withheld number is someone else", () => {
    assert.equal(unreturnedMissedCalls([row("", 100, 3), row("", 200, 1)]).length, 1);
  });
});

// The dial script runs only on a live call, so a syntax error would otherwise first show as a failed dial.
describe("phone-link.ps1", () => {
  it("parses under Windows PowerShell 5.1, the shell phoneLinkCall starts", () => {
    const script = join(import.meta.dirname, "phone-link.ps1");
    const parse = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${script}', [ref]$null, [ref]$e); $e | ForEach-Object { $_.Message }`;
    const errors = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parse], { encoding: "utf8", windowsHide: true });
    assert.equal(errors.trim(), "");
  });
});
