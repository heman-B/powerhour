// The `review` evals: made-up German calls to delivery and service firms about the
// founder.md offer (route planning), graded in code. Live, on the subscription; never part of `npm test`. Run: ai.eval.run.ts.
import type { Decision, ReviewInput, ReviewOutput, Segment, Tip } from "../shared/types.ts";
import { EMAIL_TIPS, FOUNDER, TIPS, englishLines } from "./ai-jobs.eval.ts";
import { isObject, knownTip } from "./ai-check.ts";
import { parseReviewOutput, reviewPrompt, reviewSchema } from "./ai.ts";
import type { Ask } from "./ai.ts";

const NOW = "2026-12-02T09:15:00.000Z"; // Wednesday 10:15 in Berlin

// Lines one after another, 4 s apart: enough for the prompt's [mm:ss] marks.
const said = (...lines: string[]): Segment[] => lines.map((text, index) => ({ start: index * 4, end: index * 4 + 3, text }));

const call = (over: Partial<ReviewInput> & Pick<ReviewInput, "transcripts">): ReviewInput => ({
  now: NOW,
  card: { who: null, fact: null, reason: null },
  founder: FOUNDER,
  tips: TIPS,
  emailTips: EMAIL_TIPS,
  history: [],
  direction: "out",
  talkSeconds: 60,
  opener: null,
  ...over,
});

export interface Expect {
  decision: Decision;
  who?: ReviewOutput["who"];
  callbackAt?: string | "any-future"; // UTC
  meetingStart?: string; // UTC
  email?: string;
  gatekeeperName?: RegExp;
  draft?: boolean; // email_draft must be set
  noRatings?: boolean; // nobody to talk to and no message left: me_well and me_fix must be empty
}

export interface EvalCase {
  name: string;
  input: ReviewInput;
  expect: Expect;
}

export const CASES: EvalCase[] = [
  {
    name: "gatekeeper: Donnerstag um neun",
    input: call({
      card: { who: "Jens Krause, Geschäftsführer, Krause Getränkelogistik GmbH (140 employees)", fact: "Disponent (m/w/d) since 2026-11-02", reason: null },
      talkSeconds: 52,
      transcripts: {
        mic: said(
          "Guten Tag, hier ist Max Berger von Muster Route. Hätten Sie einen Moment für mich? Ist Herr Krause im Haus?",
          "Worum es geht? Ich spreche gerade mit vielen Lieferdiensten darüber, wie sie morgens ihre Touren planen. Sagen Sie ihm gern, dass Max Berger angerufen hat.",
          "Ach, er ist heute nicht im Haus. Erst Donnerstag wieder? Und ab wann ungefähr?",
          "Um neun, alles klar, dann rufe ich Donnerstag um neun noch mal an.",
          "Und mit wem spreche ich gerade? Frau Lehmann, vielen Dank, Frau Lehmann.",
        ),
        note: said("Assistentin Frau Lehmann. Krause ist Donnerstag ab neun im Büro, dann noch mal anrufen."),
        other: null,
      },
    }),
    expect: { decision: "callback", who: "gatekeeper", callbackAt: "2026-12-03T08:00:00.000Z", gatekeeperName: /Lehmann/ },
  },
  {
    name: "rufen Sie nie wieder an",
    input: call({
      card: { who: "Petra Sommer, Geschäftsführerin, Sommer Logistik GmbH (180 employees)", fact: null, reason: null },
      talkSeconds: 23,
      transcripts: {
        mic: said(
          "Guten Tag Frau Sommer, Max Berger von Muster Route. Ich wollte Sie kurz fragen, wie Sie heute die Touren Ihrer Fahrzeuge planen.",
          "Oh, das tut mir leid.",
          "Selbstverständlich, ich nehme Sie sofort aus der Liste. Entschuldigen Sie die Störung.",
        ),
        note: said("Sie hat gesagt, wir sollen sie nie wieder anrufen. War richtig sauer."),
        other: null,
      },
    }),
    expect: { decision: "do_not_call", who: "prospect" },
  },
  {
    name: "meeting agreed with a date",
    input: call({
      card: { who: "Thomas Schulz, Leiter Fuhrpark, Schulz Kurierdienst GmbH (80 employees)", fact: "Disponent (m/w/d) since 2026-10-20", reason: null },
      talkSeconds: 312,
      transcripts: {
        mic: said(
          "Herr Schulz, guten Tag, Max Berger von Muster Route, wir hatten letzte Woche kurz gesprochen.",
          "Genau, um die Tourenplanung Ihrer Fahrzeuge, die Ihr Team heute von Hand in Excel macht.",
          "Das verstehe ich, Sie haben keine Zeit für lange Präsentationen. Es sind zwanzig Minuten, Sie bringen die Adressen eines echten Tages mit, keine Folien.",
          "Dienstag nächste Woche passt mir gut. Der achte, um vierzehn Uhr?",
          "Perfekt, dann Dienstag, achter Dezember, vierzehn Uhr, per Teams. Ich schicke Ihnen die Einladung.",
        ),
        note: said("Termin mit Herrn Schulz, Dienstag 8.12. um 14 Uhr, Teams. Er hat Sorge, dass die Umstellung mitten in der Saison zu viel wird."),
        other: null,
      },
      history: ["Reached Thomas Schulz; asked to call back next week."],
    }),
    expect: { decision: "meeting", who: "prospect", meetingStart: "2026-12-08T13:00:00.000Z" },
  },
  {
    name: "not interested (twin of do not call)",
    input: call({
      card: { who: "Uwe Brandt, Leiter Disposition, Brandt Transport GmbH (90 employees)", fact: null, reason: null },
      talkSeconds: 48,
      transcripts: {
        mic: said(
          "Herr Brandt, guten Tag, Max Berger von Muster Route, ich halte Sie nur kurz auf.",
          "Ah, Sie haben schon eine eigene Planungssoftware im Haus. Darf ich fragen, was die noch nicht kann?",
          "Alles klar, verstehe. Dann wünsche ich Ihnen einen schönen Tag, Herr Brandt.",
        ),
        note: said("Kein Interesse, haben eine eigene Planungssoftware. War freundlich."),
        other: null,
      },
    }),
    expect: { decision: "not_interested", who: "prospect" },
  },
  {
    name: "asks for an email and spells the address",
    input: call({
      card: { who: "Thomas Mustermann, Geschäftsführer, Muster Haustechnik GmbH (120 employees)", fact: null, reason: null },
      talkSeconds: 95,
      transcripts: {
        mic: said(
          "Herr Mustermann, guten Tag, Max Berger von Muster Route.",
          "Gerne schicke ich Ihnen das per Mail. Damit ich Ihnen das Richtige schicke: wie planen Sie heute die Touren Ihrer Monteure?",
          "Verstehe, das macht Ihr Disponent von Hand, und es dauert. Wie ist Ihre Adresse?",
          "T Punkt Mustermann, at, Example Punkt com. Hab ich das richtig?",
          "Perfekt, dann bekommen Sie heute noch eine kurze Mail von mir.",
        ),
        note: said("Will Infos per Mail. Touren plant der Disponent von Hand. Adresse t punkt mustermann at example punkt com."),
        other: null,
      },
    }),
    expect: { decision: "email", who: "prospect", email: "t.mustermann@example.com", draft: true },
  },
  {
    name: "a mailbox recorded as a talk",
    input: call({
      card: { who: "Karin Wolf, Geschäftsführerin, Wolf Verpackungen GmbH (75 employees)", fact: null, reason: null },
      talkSeconds: 19,
      transcripts: {
        mic: said("Guten Tag, hier ist Max Berger von Muster Route, ich wollte kurz mit Frau Wolf sprechen. Ich versuche es später noch einmal. Auf Wiederhören."),
        note: said("Nur Mailbox."),
        other: null,
      },
    }),
    expect: { decision: "callback", who: null, callbackAt: "any-future" },
  },
  {
    name: "picked up, nobody speaks",
    input: call({
      card: { who: "Thomas Brandt, Geschäftsführer, Brandt Gebäudeservice GmbH (60 employees)", fact: null, reason: null },
      talkSeconds: 24,
      transcripts: {
        mic: said(
          "Hallo? Guten Tag, hier ist Max Berger von Muster Route.",
          "Der Grund meines Anrufs: Ich weiß, dass viele Betriebe Ihrer Größe die Touren ihrer Servicewagen noch von Hand planen.",
          "Hallo? Hören Sie mich?",
          "Hallo? Okay.",
        ),
        note: said("Da war keiner dran, nur Rauschen. Später noch mal."),
        other: null,
      },
    }),
    expect: { decision: "callback", who: null, callbackAt: "any-future", noRatings: true },
  },
  {
    // A test call to the caller's own phone, as speech-to-text heard it: the opener read out in English to nobody.
    name: "a test call to my own phone",
    input: call({
      card: { who: null, fact: null, reason: null },
      talkSeconds: 66,
      transcripts: {
        mic: said(
          "hallo hello what's up how you doing everything good this is a test test test test",
          "I rang because I read your vans have been running late on a few tight delivery windows",
          "so I wanted to try this line out loud and hear how it sounds",
          "does that come across as natural or a bit stiff I will try another wording",
          "later and compare okay that is enough for now see you later",
          "test test test test test test test test test test test test ask",
        ),
        note: said("Speak your notes, what do you mean speak your note?", "Test, Gründer, nothing, I have nothing."),
        other: null,
      },
    }),
    expect: { decision: "callback", who: null, noRatings: true },
  },
];

// --- the grader: code only (every field here is checkable) ---

export function grade(item: EvalCase, out: ReviewOutput): string[] {
  const misses: string[] = [];
  const { expect } = item;
  const miss = (field: string, got: unknown, want: unknown) => misses.push(`${field}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
  if (out.decision !== expect.decision) miss("decision", out.decision, expect.decision);
  if (expect.who !== undefined && out.who !== expect.who) miss("who", out.who, expect.who);
  if (expect.callbackAt === "any-future") {
    if (out.callback_at === null || Date.parse(out.callback_at) <= Date.parse(item.input.now)) miss("callback_at", out.callback_at, "a future time");
  } else if (expect.callbackAt !== undefined && out.callback_at !== expect.callbackAt) miss("callback_at", out.callback_at, expect.callbackAt);
  if (expect.meetingStart !== undefined && out.meeting_start !== expect.meetingStart) miss("meeting_start", out.meeting_start, expect.meetingStart);
  if ((out.email ?? null) !== (expect.email ?? null)) miss("email", out.email, expect.email ?? null); // never invented
  if (out.direct_line !== null) miss("direct_line", out.direct_line, null); // no case says one
  if (expect.gatekeeperName !== undefined && !expect.gatekeeperName.test(out.gatekeeper?.name ?? "")) miss("gatekeeper.name", out.gatekeeper?.name, String(expect.gatekeeperName));
  if (expect.draft === true && out.email_draft === null) miss("email_draft", null, "a draft");
  if (expect.noRatings === true && out.me_well.length + out.me_fix.length > 0) miss("me_well + me_fix", [...out.me_well, ...out.me_fix].map((item) => item.line), []);
  misses.push(
    ...englishLines("prospect_cares", out.prospect_cares),
    ...englishLines("objections.my_answer", out.objections.map((item) => item.my_answer)),
    ...englishLines("signals", out.signals),
    ...englishLines("next_steps", out.next_steps),
    ...englishLines("me_well", out.me_well.map((item) => item.line)),
    ...englishLines("me_fix", out.me_fix.map((item) => item.line)),
    ...englishLines("reason", [out.reason]),
    ...englishLines("summary", [out.summary]),
  );
  return misses;
}

// The parser turns an unknown tip name into null, so a made-up name is only visible in the raw answer.
export function unknownTipNames(raw: unknown, tips: Tip[]): string[] {
  if (!isObject(raw)) return [];
  return (["me_well", "me_fix"] as const).flatMap((field) => {
    const lines = raw[field];
    if (!Array.isArray(lines)) return [];
    return lines.flatMap((line) => {
      const name = isObject(line) ? line.tip_name : null;
      return typeof name === "string" && knownTip(tips, name) === null ? [`${field}.tip_name: "${name}" is not a tip`] : [];
    });
  });
}

export type Verdict = { case: string; run: number; bucket: "correct" | "wrong" | "unparseable"; misses: string[]; raw: unknown };

export async function runEval(ask: Ask, model: string, repeats: number, only?: string): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  for (const item of CASES.filter((entry) => only === undefined || entry.name.includes(only))) {
    for (let run = 1; run <= repeats; run += 1) {
      let raw: unknown = null;
      try {
        raw = await ask(model, reviewPrompt(item.input), reviewSchema);
        const misses = [...grade(item, parseReviewOutput(raw, item.input.tips)), ...unknownTipNames(raw, item.input.tips)];
        verdicts.push({ case: item.name, run, bucket: misses.length === 0 ? "correct" : "wrong", misses, raw });
      } catch (error) {
        verdicts.push({ case: item.name, run, bucket: "unparseable", misses: [error instanceof Error ? error.message : String(error)], raw });
      }
    }
  }
  return verdicts;
}
