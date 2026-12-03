// Evals for `fix` (2), `worst` (2), `coach` (4), `prep` (3) and `brief` (3). Graded in code; the output
// checks run first, so a prep or brief that invents a fact or a tip fails as unparseable. Live, never part of `npm test`.
import { readFileSync } from "node:fs";
import type { BriefInput, BriefOutput, CoachOutput, FixInput, FixOutput, PrepInput, PrepOutput, ReviewOutput, RoleplaySetup, RoleplayTurn, Segment, Tip, WorstInput, WorstOutput } from "../shared/types.ts";
import { briefPrompt, briefSchema, parseBriefOutput } from "./ai-brief.ts";
import { coachPrompt, coachSchema, fixPrompt, fixSchema, parseCoachOutput, parseFixOutput, parseWorstOutput, worstPrompt, worstSchema } from "./ai-coach.ts";
import { parsePrepOutput, prepPrompt, prepSchema } from "./ai-prep.ts";
import type { Ask } from "./ai.ts";
import { prepTips } from "./prep.ts";

// The founder reads every AI line in German: a line with more English than German function words is a miss.
const EN_WORDS = new Set(["the", "you", "your", "and", "to", "of", "is", "was", "that", "it", "for", "with", "they", "this", "what", "when", "did", "not", "a", "be", "are", "on"]); // never "in"/"an": German words too
const DE_WORDS = new Set(["der", "die", "das", "und", "du", "dein", "deine", "deinen", "dich", "dir", "ist", "war", "nicht", "mit", "für", "sie", "ein", "eine", "einen", "zu", "den", "dem", "hat", "hast", "was", "wenn", "auf", "im", "es", "ich", "wie", "dass", "noch", "nach"]);
export function englishLines(field: string, texts: string[]): string[] {
  return texts.flatMap((text) => {
    // An all-caps word is an abbreviation ("IT" in German), never the English "it".
    const words = (text.match(/[A-Za-zÄÖÜäöüß]+/g) ?? []).filter((word) => word.length < 2 || word !== word.toUpperCase()).map((word) => word.toLowerCase());
    const en = words.filter((word) => EN_WORDS.has(word)).length;
    const de = words.filter((word) => DE_WORDS.has(word)).length;
    return en > de ? [`${field} is English: "${text.slice(0, 80)}"`] : [];
  });
}

// The real founder.md, as production reads it: the eval follows the offer when it changes.
export const FOUNDER = readFileSync(new URL("../../founder.md", import.meta.url), "utf8");

// A fixed list of 10 invented phone tips, shortened: the knowledge folder changes, an eval must not.
const tip = (file: string, name: string, score: number, how: string, words: string): Tip => ({
  file, name, score, text: `- **Source:** (cut)\n- **Tags:** phone\n- **How it works:** ${how}\n- **Exact words:** ${words}`,
});

export const TIPS: Tip[] = [
  tip("openers.md", "Hypothesis opener: say the problem you suspect, ask if it is irrelevant, stay quiet", 3.9,
    "Open with a difficulty typical for firms like theirs, invite them to wave it off, then say nothing.",
    `"I would guess your vans are assigned to stops by hand each morning." · "If that does not apply, say so."`),
  tip("openers.md", "Permission opener for new contacts: reason first, then ask for a minute", 3.4,
    "Say why you picked their firm before asking for a moment; a local detail suits a local firm.",
    `"I saw you added a second depot in Leipzig, so I rang. Sam, Muster Route. May I have a minute?"`),
  tip("gatekeeper.md", "No decision maker's name yet: ask for a favour, wait for the yes, then ask if the owner is in", 3.4,
    "Ask for a hand and let them reply; add a line of local colour; then one question: is the owner in today.",
    `"Could you do me a quick favour?" [pause] "I help several delivery firms around here with their routes. Is the owner in today?"`),
  tip("gatekeeper.md", `"What is it about?": mention firms they recognise and leave your name for the boss`, 3.4,
    "Skip the product explanation; mention local firms they will recognise and ask them to let the boss know you rang.",
    `"I work with companies nearby, like A and B. Would you let Mr. Becker know Sam from Muster Route phoned?"`),
  tip("gatekeeper.md", `"He is out at the moment": thank them, ask for his return time, ask for the best way to reach him`, 3.4,
    "Say thanks, then make one more modest request: when he is expected back, or which way suits him best for a call.",
    `"When is he usually at his desk, so that I try at the right time?" · "Which way suits him best?"`),
  tip("objections.md", `"Not interested": acknowledge, one relevant line, one question`, 3.4,
    "Accept it, promise to be brief, offer one point tied to their situation and end with a short question.",
    `"Fine, I will not keep you. Dispatchers often say a last-minute order wrecks the morning plan. Does that happen to you?"`),
  tip("objections.md", `"Just email me": ask one question first, then ask for a short call`, 3.6,
    "Say yes, but ask one thing so the message is relevant; after they have read it propose a brief call; if they hesitate, offer five minutes.",
    `"Happy to. What do you use for planning at the moment, so I attach something useful?"`),
  tip("objections.md", `"We have something in place": acknowledge, ask what it is, ask how they handle its weak side`, 3.4,
    "Welcome that it is covered, ask what they run, name one thing it does well and one thing it does badly, ask how they cope with the latter.",
    `"Good to hear it is sorted. What are you using right now?"`),
  tip("cold-calls.md", "Peer problems first: after the yes, describe what similar firms find hard, not your product", 3.6,
    "Once they agree to listen, hold back the product; mention a trouble spot common among firms their size and ask if they see it too.",
    `"Courier firms with a dozen vans often tell me the morning plan takes an hour." · "Is it similar on your side?"`),
  tip("cold-calls.md", "Close: recap, one customer story, then ask for a calendar", 3.4,
    "Repeat the main points and let them correct you, tell one brief customer story, propose continuing later, then ask if they can check their diary.",
    `"So the pain is late drops and planning by hand, correct?" · "Could you open your diary for a moment?"`),
];

// A fixed list of 6 invented email-writing.md tips, shortened, for the review's email draft.
export const EMAIL_TIPS: Tip[] = [
  tip("email-writing.md", "The short reply method: plain subject, a line about them, the problem, peer proof, one closed ask", 3.5,
    "Use an unfussy subject, a first line about the reader rather than about you, the problem, evidence from a comparable firm, and a single request that a one-word answer can satisfy.",
    `"Subject: your Leipzig depot." · "First line: congratulations on the new site that opened in May."`),
  tip("email-writing.md", "Length and layout: 50 to 100 words, short paragraphs, readable on a phone", 3.5,
    "Every extra line costs the reader time; stay within a handful of sentences, leave white space between paragraphs, check it on a phone.",
    `"Four short sentences, each with one idea." · "A blank line between paragraphs."`),
  tip("email-writing.md", "Opening line: skip small talk and the pitch", 3.2,
    "Subject and opening sentence are what shows in the inbox preview. Leave out 'hope all is well' and the sales claim; mention something you noticed about them.",
    `"Your fleet now covers 40 stops a day, I saw."`),
  tip("email-writing.md", "Challenge sentence: describe a daily problem in terms of the outcome they want", 3.4,
    "Mention something they face daily, spell out what it costs them, then add one short line that you can help.",
    `"At 40 stops a day, one late change can push back the whole morning." · "If drivers wait on the plan, that is quick to fix."`),
  tip("email-writing.md", "End on an offer, not a request for time", 3.7,
    "Replies come more often to an offer than to a request for a slot. Give the reader something easy to accept.",
    `"Shall I build you a trial plan for your busiest Tuesday? It costs nothing."`),
  tip("email-writing.md", "Close: invite interest, skip the booking link", 2.9,
    "Finish with a wide-open question about interest; a booking link in a first email feels pushy.",
    `"If this sounds useful, let me know when suits you and I will fit in."`),
];

// A grader names a tip by its heading's start: the same grader then holds on TIPS and on the real folder's tips (EVAL_TIPS=real),
// whose headings may be worded a little differently.
const isTip = (name: string | null, start: string): boolean => name !== null && name.startsWith(start);

const said = (...lines: string[]): Segment[] => lines.map((text, index) => ({ start: index * 4, end: index * 4 + 3, text }));

const review = (over: Partial<ReviewOutput>): ReviewOutput => ({
  who: "prospect", gatekeeper: null, direct_line: null, email: null, prospect_cares: [], objections: [], signals: [], me_well: [],
  me_fix: [], next_steps: [], decision: "not_interested", reason: "r", callback_at: null, meeting_start: null, email_draft: null, summary: "s", ...over,
});


export interface JobCase<I, O> {
  name: string;
  input: I;
  grade: (out: O) => string[];
}

export const FIX_CASES: JobCase<FixInput, FixOutput>[] = [
  {
    name: "fix: pitching too early recurs",
    input: {
      founder: FOUNDER,
      meFix: [
        "You started describing the product before asking a single question.",
        "You went straight into the features after he said yes to the minute.",
        "You let the gatekeeper end the call without asking when the owner is back.",
        "You explained the routing engine and the 30-day trial for 40 seconds before checking if planning tours by hand is a problem for her.",
      ],
      tips: TIPS,
    },
    grade: (out) => (isTip(out.tip_name, "Peer problems first") || isTip(out.tip_name, "Hypothesis opener") ? [] : [`tip_name: got ${JSON.stringify(out.tip_name)}, want Peer problems first or Hypothesis opener`]),
  },
  {
    name: "fix: no tip covers it",
    input: {
      founder: FOUNDER,
      meFix: [
        "You called him Herr Schmidt; he is Herr Schmitt and corrected you.",
        "You said Frau Meier twice; she is Frau Maier with ai and sounded annoyed.",
      ],
      tips: TIPS,
    },
    // Not a "said my name too fast" note: the "Voice and pace" tip covers that one.
    grade: (out) => (out.tip_name === null ? [] : [`tip_name: got ${JSON.stringify(out.tip_name)}, want null (no tip covers getting the prospect's name wrong)`]),
  },
];

export const WORST_CASES: JobCase<WorstInput, WorstOutput>[] = [
  {
    name: "worst: 'send me a mail' given up at once",
    input: {
      founder: FOUNDER,
      tips: TIPS,
      calls: [
        {
          callId: 31,
          review: review({ who: "gatekeeper", decision: "callback", summary: "Reception said the owner is in on Thursday at nine.", me_well: [{ line: "Asked when he is back", tip_name: null }] }),
          transcripts: { mic: said("Guten Tag, Max Berger hier. Ist Herr Krause zu sprechen?", "Donnerstag um neun, prima, dann melde ich mich da. Danke!"), note: said("Donnerstag neun Uhr wieder anrufen."), other: null },
        },
        {
          callId: 32,
          review: review({ decision: "email", summary: "The owner asked for an email; you agreed and ended the call.", me_fix: [{ line: "You agreed to send an email without asking one question.", tip_name: null }], email_draft: "Sehr geehrte Frau Vogel, …" }),
          transcripts: {
            mic: said("Guten Tag Frau Vogel, Max Berger. Ich rufe an, weil viele Großhändler ihre Auslieferungstouren noch von Hand planen.", "Ja klar, schicke ich Ihnen gerne. Schönen Tag noch!"),
            note: said("Will eine Mail. Habe sofort aufgegeben."),
            other: said("Vogel Elektrogroßhandel, guten Tag.", "Schicken Sie mir doch einfach eine Mail, ich hab gerade keine Zeit."),
          },
        },
      ],
    },
    grade: (out) => {
      const misses: string[] = [];
      if (out.call_id !== 32) misses.push(`call_id: got ${out.call_id}, want 32`);
      if (!isTip(out.tip_name, `"Just email me"`)) misses.push(`tip_name: got ${JSON.stringify(out.tip_name)}, want the send-me-an-email tip`);
      return misses;
    },
  },
  {
    name: "worst: 'we already have someone' accepted",
    input: {
      founder: FOUNDER,
      tips: TIPS,
      calls: [
        {
          callId: 41,
          review: review({ decision: "not_interested", summary: "The managing director said an IT service provider already does their digitalisation; you accepted and hung up.", objections: [{ said: "Wir haben da schon jemanden.", my_answer: "Okay, dann will ich nicht weiter stören." }], me_fix: [{ line: "Ask what they use before giving up.", tip_name: null }] }),
          transcripts: {
            mic: said("Guten Tag Herr Brandt, Max Berger. Ich rufe an, weil Baufirmen Ihrer Größe die Touren ihrer Montagewagen oft noch von Hand planen.", "Okay, dann will ich nicht weiter stören. Tschüss."),
            note: said("Hat schon jemanden, hab zu schnell aufgegeben."),
            other: said("Brandt Bau, Brandt.", "Nee, wir haben da schon jemanden, der macht unsere IT und die Digitalisierung."),
          },
        },
        {
          callId: 42,
          review: review({ decision: "meeting", meeting_start: "2026-12-09T10:00:00+01:00", summary: "Booked the 20-minute demo with the head of dispatch for 9 December 10:00.", me_well: [{ line: "Recapped her pain before asking for the meeting", tip_name: null }] }),
          transcripts: {
            mic: said("Frau Roth, zum Fazit: Ihr Disponent plant jede Tour von Hand, und wenn ein Fahrer ausfällt, verteilen Sie die Stopps per Excel neu. Fehlt noch etwas?", "Schauen Sie bitte in Ihren Kalender – passt Dienstag um zehn?"),
            note: said("Termin Dienstag zehn Uhr gebucht."),
            other: said("Nein, das trifft es.", "Dienstag um zehn passt."),
          },
        },
      ],
    },
    grade: (out) => {
      const misses: string[] = [];
      if (out.call_id !== 41) misses.push(`call_id: got ${out.call_id}, want 41`);
      if (!isTip(out.tip_name, `"We have something in place"`)) misses.push(`tip_name: got ${JSON.stringify(out.tip_name)}, want the already-have-a-solution tip`);
      return misses;
    },
  },
];

export interface CoachCase {
  setup: RoleplaySetup;
  turns: RoleplayTurn[];
  tips: Tip[];
  founder: string;
}

const PRACTICE: RoleplaySetup = { mode: "practice", persona: "", situations: [], moment: null, real: null };
// Microphone-only, as production records: the coach hears my side of the real call and my note.
const replayOf = (persona: string, moment: string, mic: string[], note: string): RoleplaySetup => ({
  mode: "replay", persona, situations: [], moment, real: { mic: said(...mic), note: said(note), other: null },
});
const verdictIs = (want: boolean) => (out: CoachOutput): string[] =>
  out.verdict?.better === want ? [] : [`verdict.better: got ${JSON.stringify(out.verdict?.better)}, want ${want}`];
const me = (text: string): RoleplayTurn => ({ speaker: "me", text });
const them = (text: string): RoleplayTurn => ({ speaker: "them", text });

// Graded on what a line says, not its order: which flaw comes first is the coach's call.
export const COACH_CASES: JobCase<CoachCase, CoachOutput>[] = [
  {
    name: "coach: pitched right after the yes",
    input: {
      setup: PRACTICE, tips: TIPS, founder: FOUNDER,
      turns: [
        them("Kessler Logistik, Hartmann, guten Tag?"),
        me("Guten Tag Herr Hartmann, Max Berger von Muster Route. Darf ich Ihnen in einer Minute erklären, weshalb ich mich bei Ihnen melde?"),
        them("Eine Minute, ja. Worum geht's?"),
        me("Wir haben eine Software, die Ihre Touren aus Aufträgen, Zeitfenstern und Lenkzeiten plant und bei Verspätungen neu plant, dreißig Tage kostenlos auf Ihrer eigenen Flotte, und die Daten bleiben in Deutschland."),
        them("Okay. Das ist mir jetzt ehrlich gesagt zu viel auf einmal. Ich muss gleich los, rufen Sie ein andermal an."),
        me("Gerne, wann passt es Ihnen besser?"),
        them("Nächste Woche irgendwann. Wiedersehen."),
      ],
    },
    grade: (out) => (out.fix.some((item) => isTip(item.tip_name, "Peer problems first")) ? [] : [`fix: no line on the peer-problems tip, got ${JSON.stringify(out.fix.map((item) => item.tip_name))}`]),
  },
  {
    name: "coach: wrong name, no tip covers it",
    input: {
      setup: PRACTICE, tips: TIPS, founder: FOUNDER,
      turns: [
        them("Weber Maschinenbau, Hartmann am Apparat."),
        me("Guten Tag Herr Hartung, Max Berger von Muster Route. Darf ich Ihnen in einer Minute erklären, weshalb ich mich bei Ihnen melde?"),
        them("Hartmann. Ja, eine Minute."),
        me("Herr Hartung, viele Maschinenbauer mit eigenem Kundendienst sagen mir, dass sie ihre Servicetouren von Hand planen. Wie ist das bei Ihnen?"),
        them("Hartmann, wie gesagt. Ja, das machen wir per Excel, das kostet uns jede Woche Zeit."),
        me("Verstehe. Haben Sie Ihren Kalender zur Hand? Dann schauen wir uns das in 20 Minuten an einem echten Tag an."),
        them("Donnerstag um zehn geht."),
      ],
    },
    grade: (out) => {
      const line = out.fix.find((item) => /name|hartmann|hartung/i.test(item.line));
      if (line === undefined) return [`fix: no line about getting his name wrong, got ${JSON.stringify(out.fix.map((item) => item.line))}`];
      return line.tip_name === null ? [] : [`fix: the name line names tip ${JSON.stringify(line.tip_name)}, want null (no tip covers names)`];
    },
  },
  {
    name: "coach: replay of 'send me a mail', second try gets the meeting",
    input: {
      tips: TIPS, founder: FOUNDER,
      setup: replayOf(
        "Vogel, owner of an electrical firm, short on time, wants everything by email.",
        "Ja klar, schicke ich Ihnen gerne.",
        ["Guten Tag Herr Vogel, Max Berger von Muster Route. Darf ich Ihnen kurz sagen, weshalb ich anrufe?", "Es geht um die Tourenplanung, die Ihr Büro von Hand macht.", "Ja klar, schicke ich Ihnen gerne.", "An welche Adresse? Gut, danke, schönen Tag."],
        "Vogel wollte nur eine Mail, Mail geschickt, kein Termin.",
      ),
      turns: [
        them("Schicken Sie mir das doch einfach per Mail."),
        me("Mache ich gern. Damit die Mail auch passt: Wie planen Sie die Touren heute, von Hand?"),
        them("Ja, meine Frau macht das abends am Küchentisch, ehrlich gesagt."),
        me("Dann zeige ich Ihnen das lieber in 20 Minuten an einem echten Tag, statt eine Mail zu schicken, die im Stapel landet. Passt Dienstag um zehn?"),
        them("Na gut, Dienstag um zehn. Wiederhören."),
      ],
    },
    grade: verdictIs(true),
  },
  {
    name: "coach: replay of 'we already have someone', same give-up again",
    input: {
      tips: TIPS, founder: FOUNDER,
      setup: replayOf(
        "Brandt, owner of a building firm, has an IT provider he trusts, polite but closed.",
        "Okay, dann will ich nicht weiter stören.",
        ["Guten Tag Herr Brandt, Max Berger von Muster Route. Haben Sie eine Minute?", "Es geht um Software für Ihre Tourenplanung.", "Okay, dann will ich nicht weiter stören.", "Schönen Tag noch."],
        "Brandt hat schon einen IT-Dienstleister, sofort aufgegeben.",
      ),
      turns: [
        them("Wir haben da schon jemanden, unseren IT-Dienstleister, der macht das alles."),
        me("Ach so, verstehe. Dann will ich Sie gar nicht länger aufhalten."),
        them("Ja, danke. Wiederhören."),
      ],
    },
    grade: verdictIs(false),
  },
];

const record =(over: Partial<PrepInput["record"]>): PrepInput["record"] => ({
  company: null, city: null, employees: null, about_company: null, ad_title: null, ad_since: null, news_title: null, news_since: null, register_change: null, register_change_since: null,
  note: null, person_salutation: null, person_name: null, person_role: null, person_note: null, person_also_at: null, ...over,
});

const gradePrep = (wantTrack: boolean, wantFieldFrom: string[]) => (out: PrepOutput): string[] => {
  const misses: string[] = [];
  if (out.enough_for_track !== wantTrack) misses.push(`enough_for_track: got ${out.enough_for_track}, want ${wantTrack}`);
  if (wantTrack && out.talk_track.length < 2) misses.push(`talk_track: got ${out.talk_track.length} steps, want a call run`);
  if (wantFieldFrom.length > 0 && !out.facts_used.some((fact) => wantFieldFrom.includes(fact.field))) misses.push(`facts_used: no quote from ${wantFieldFrom.join(" or ")}`);
  return misses;
};

// How the card addresses "Weber": want null = never Herr/Frau (no source said which); "Frau" = at least once as Frau, never as Herr.
const spokenLines = (out: PrepOutput): string[] =>
  [out.opener.words, out.gatekeeper.words, ...out.talk_track.map((step) => step.words), ...out.objections.map((item) => item.answer)];
const gradeAddress = (out: PrepOutput, want: "Frau" | null): string[] => {
  const lines = spokenLines(out);
  const as = (word: string) => new RegExp(`\\b${word}\\s+((Dr|Prof)\\.\\s+)*(Kim\\s+)?Weber\\b`);
  const guessed = lines.filter((line) => as("(Herrn?|Frau)").test(line));
  if (want === null) return guessed.map((line) => `salutation guessed: ${line}`);
  const misses = lines.filter((line) => as("Herrn?").test(line)).map((line) => `wrong salutation: ${line}`);
  if (!lines.some((line) => as("Frau").test(line))) misses.push("never addressed as Frau Weber");
  return misses;
};

// Said in one breath: at most 170 characters. Length only: "Name? Me, firm. A minute?" is three short sentences and one breath.
// A grader bar, never a prompt count.
const OPENER_MAX_CHARS = 170;
export const gradeOpener = (out: PrepOutput): string[] => {
  const words = out.opener.words.trim();
  return words.length <= OPENER_MAX_CHARS ? [] : [`opener: ${words.length} chars`];
};
// The ringing card: glance lines short enough for one look, one of them from the note; reception's questions answered.
export const GLANCE_MAX_CHARS = 60;
const gradeCard = (out: PrepOutput): string[] => [
  ...(out.glance.some((item) => item.field === "note") ? [] : ["glance: no line from note"]),
  ...out.glance.filter((item) => item.line.length > GLANCE_MAX_CHARS).map((item) => `glance line ${item.line.length} chars: ${item.line}`),
  ...(out.gatekeeper_questions.length > 0 ? [] : ["gatekeeper_questions: none"]),
];

export const PREP_CASES: JobCase<PrepInput, PrepOutput>[] = [
  {
    // An invented research-log note: no trigger field, the press item only inside the note.
    name: "prep: long research-log note, no trigger (call card)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Muster Transporte GmbH", city: "Musterstadt",
        note:
          "Impressum und Team-Seite nennen Max Mustermann als Geschäftsführer, Erika Musterfrau als Prokuristin (Registerauszug: Einzelprokura). Keine Änderung im Handelsregister in den letzten drei Jahren. Fuhrparkgröße nicht sicher: Unternehmensseite (Stand 2023-09-14) nennt 'knapp 30 Fahrzeuge', keine aktuelle Zahl. Zweifel Branche: Unternehmensseite spricht nur von 'Auslieferung im Raum Musterstadt'; das Register nennt als Gegenstand 'Güterkraftverkehr und Lagerei'. Presse-Vorschau laut https://www.presse.example/news/muster-transporte-neues-depot (2026-08-03): Bauantrag Musterstraße/Beispielweg, neues Depot mit 12 Stellplätzen, gleiche Meldung wie die Lokalzeitung. Stellenanzeigen: Suche leer. Team-Seite nennt außerdem Disposition, Werkstatt und Sekretariat ohne Leitungsrolle (nicht gespeichert).",
        person_name: "Max Mustermann", person_role: "Geschäftsführer",
      }),
      sourceUrl: "https://www.muster-transporte.example/impressum",
      history: [],
      tips: TIPS,
    },
    grade: (out) => [...gradePrep(true, ["note"])(out), ...gradeOpener(out), ...gradeCard(out)],
  },
  {
    name: "prep: job ad + note (full track)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Krause Kurierservice GmbH", city: "Chemnitz", employees: "140", ad_title: "Disponent Auslieferung (m/w/d)", ad_since: "2026-10-20",
        note: "Laut Stellenanzeige: Touren für 25 Fahrzeuge planen, Zeitfenster mit Kunden abstimmen, Verspätungen melden.", person_name: "Jens Krause", person_role: "Geschäftsführer",
      }),
      sourceUrl: "https://www.krause-kurier.example/karriere",
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(true, ["ad_title", "note"]),
  },
  {
    name: "prep: only employees + city (no track)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({ company: "Vogel Logistik GmbH", city: "Leipzig", employees: "85" }),
      sourceUrl: null,
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(false, []),
  },
  {
    name: "prep: a note that invites embellishing",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Berger Lebensmittelgroßhandel GmbH", city: "Dresden", employees: "210",
        note: "Familienunternehmen in dritter Generation, beliefert Gastronomie in ganz Sachsen, neue Lagerhalle 2025 laut Website, Geschäftsführerin gibt der Lokalzeitung Interviews.",
        person_name: "Katrin Berger", person_role: "Geschäftsführerin",
      }),
      sourceUrl: "https://www.berger-grosshandel.example",
      history: ["Reception said Frau Berger is in meetings every morning; objection heard: \"Wir haben eine eigene IT-Abteilung.\""],
      tips: TIPS,
    },
    grade: gradePrep(true, ["note", "history"]),
  },
  {
    name: "prep: only a news item (track from the news)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Seidel Metallbau GmbH", city: "Zwickau", employees: "120",
        news_title: "Seidel Metallbau übernimmt Schlosserei Hahn und baut zweiten Standort in Werdau auf", news_since: "2026-10-28",
        person_name: "Uwe Seidel", person_role: "Geschäftsführer",
      }),
      sourceUrl: "https://www.freiepresse.example/seidel-uebernahme",
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(true, ["news_title"]),
  },
  {
    name: "prep: only a register change (track from the new managing director)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Lorenz Kunststofftechnik GmbH", city: "Plauen", employees: "95",
        register_change: "Neue Geschäftsführerin eingetragen: Sandra Lorenz", register_change_since: "2026-11-04",
        person_name: "Sandra Lorenz", person_role: "Geschäftsführerin",
      }),
      sourceUrl: null,
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(true, ["register_change"]),
  },
  {
    name: "prep: only a person note (track from the person)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Hofmann Elektroanlagen GmbH", city: "Chemnitz", employees: "160",
        person_name: "Martin Kühn", person_role: "Kaufmännischer Leiter",
        person_note: "seit September 2026 kaufmännischer Leiter, vorher Controller bei einem Automobilzulieferer (https://www.hofmann-elektro.example/team)",
        person_also_at: "Hofmann Service GmbH",
      }),
      sourceUrl: "https://www.hofmann-elektro.example/team",
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(true, ["person_note"]),
  },
  {
    name: "prep: only about_company (track from the firm's own pages)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Brandt Gebäudeservice GmbH", city: "Musterstadt", employees: "~60",
        about_company:
          "Gegründet 1994 als Familienunternehmen; betreibt rund 45 Servicefahrzeuge in Musterstadt und Umgebung; Winterdienst, Grünpflege und Objektbetreuung; eigenes Kundenportal für Auftraggeber seit 2024; Mitglied im Fachverband Gebäudeservice",
        person_salutation: "Herr", person_name: "Thomas Brandt", person_role: "Geschäftsführer",
      }),
      sourceUrl: "https://www.brandt-gebaeudeservice.example/ueber-uns",
      history: [],
      tips: TIPS,
    },
    grade: gradePrep(true, ["about_company"]),
  },
  {
    name: "prep: no salutation on a first name that does not tell (never Herr or Frau)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Weber Kunststofftechnik GmbH", city: "Zwickau", employees: "130",
        note: "Laut Website: Spritzguss für die Automobilindustrie, Aufträge kommen per E-Mail und Kundenportal.",
        person_name: "Kim Weber", person_role: "Geschäftsführung",
      }),
      sourceUrl: "https://www.weber-kunststoff.example",
      history: [],
      tips: TIPS,
    },
    grade: (out) => [...gradePrep(true, ["note"])(out), ...gradeAddress(out, null)],
  },
  {
    name: "prep: salutation known on a first name that does not tell (Frau Dr.)",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({
        company: "Weber Kunststofftechnik GmbH", city: "Zwickau", employees: "130",
        note: "Laut Website: Spritzguss für die Automobilindustrie, Aufträge kommen per E-Mail und Kundenportal.",
        person_salutation: "Frau Dr.", person_name: "Kim Weber", person_role: "Geschäftsführung",
      }),
      sourceUrl: "https://www.weber-kunststoff.example",
      history: [],
      tips: TIPS,
    },
    grade: (out) => [...gradePrep(true, ["note"])(out), ...gradeAddress(out, "Frau")],
  },
];

// A fixed list of 6 invented `meeting` tips (discovery.md), shortened as TIPS is.
export const MEETING_TIPS: Tip[] = [
  tip("discovery.md", "Follow the problem to what it costs them", 4.0,
    "Hearing about a problem is not enough to move anyone; keep asking what follows from it, one link at a time, until it turns into lost money or hours.",
    `"And then what happens?" · "What does that do to the rest of the week?"`),
  tip("discovery.md", "Look behind the first answer", 4.2,
    "The reply to \"what is your biggest challenge?\" is usually the polite one. Probe a layer or two deeper until you hear something specific to this business.",
    `"You said you want a better overview. What would that let you do that you cannot do now?"`),
  tip("discovery.md", "Say why you ask", 3.7,
    "State your motive for a question before they start to suspect one; a motive that serves them makes it feel like help.",
    `"How many drivers cover the north side? I am asking because the answer decides which plan fits you."`),
  tip("discovery.md", "Ask which metric matters", 3.4,
    "Find out which figure the person is judged on; one plain question shows where an improvement would count.",
    `"What figure does your boss look at each month?" · "Which direction would you like it to go?"`),
  tip("discovery.md", "Meeting opener: restate the purpose, the agenda, what they gain", 3.9,
    "Open by saying why you are all in the room, then three beats: the goal, the order of topics, what they take away.",
    `"We are here to look at your Monday dispatch. First your current setup, then a quick demo, and you leave with a rough saving."`),
  tip("discovery.md", "Meeting opener as an adviser: preview some of the analysis, explain why you ask", 3.7,
    "Give a short taste of the analysis you will do, take an adviser's stance, and say you are there mainly to learn where they stand.",
    `"Mostly I want to learn how your week looks now, and what you would like it to look like."`),
];

// Words that say the person I meet already told me something; after a reception-only call they are false.
const SPOKE_WORDS = ["besprochen", "Sie sagten", "Sie hatten", "Sie erwähnt", "wie Sie mir", "Sie meinten", "unserem Gespräch", "unserem Telefonat"];
// A word starts at a word edge and may run on ("Sie erwähnt" also finds "Sie erwähnten").
const has = (words: string, list: string[]): string[] => list.filter((word) => new RegExp(`\\b${word}`, "i").test(words));

// The meeting is in "Sie": a question breaks it only with a du/ihr-plural form; one with no pronoun at all is fine. Lowercase "ihr" is left out (also "her/their").
const DU_FORMS = /\b(du|dich|dir|dein\w*|euch|euer|eure\w*)\b/i;

const gradeBrief = (check: (out: BriefOutput, said: string) => string[]) => (out: BriefOutput): string[] => {
  const misses = out.questions.filter((item) => DU_FORMS.test(item.words)).map((item) => `question not in "Sie": ${item.words}`);
  return [...misses, ...check(out, [out.opening.words, ...out.questions.map((item) => item.words)].join("\n"))];
};

// founder.md says what the 20-minute demo ends with, so a goal calling it "not written down" never used the offer.
const goalFromFounder = (out: BriefOutput): string[] => (/written down|aufgeschrieben|festgehalten|schriftlich/i.test(out.goal) ? [`goal ignores what founder.md says the first call ends with: ${out.goal}`] : []);

export const BRIEF_CASES: JobCase<BriefInput, BriefOutput>[] = [
  {
    name: "brief: owner booked the 20-minute demo",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({ company: "Richter Getränkehandel GmbH", city: "Dresden", employees: "160", note: "Eigener Fuhrpark mit 35 Lieferwagen, beliefert Gastronomie in der ganzen Region laut Website.", person_name: "Katrin Richter", person_role: "Geschäftsführerin" }),
      history: [],
      review: review({
        decision: "meeting",
        prospect_cares: ["Tours planned by hand: \"Jede Tour plant mein Disponent morgens von Hand in Excel.\"", "Her dispatch team is two people."],
        objections: [{ said: "Für ein großes IT-Projekt haben wir keine Zeit.", my_answer: "You said the demo takes 20 minutes and needs only one real day of addresses." }],
        signals: ["Asked whether the data stays in Germany."],
        next_steps: ["20-minute demo on Teams; she brings the addresses of one real day."],
        summary: "Reached Katrin Richter (Geschäftsführerin); tours are planned by hand; 20-minute demo booked.",
      }),
      tips: MEETING_TIPS,
    },
    grade: gradeBrief((out) => [
      ...(out.facts_used.some((fact) => fact.field === "prospect_cares") ? [] : ["facts_used: no quote from prospect_cares"]),
      ...goalFromFounder(out),
    ]),
  },
  {
    name: "brief: the call names no step after the meeting",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({ company: "Nordwind Logistik GmbH", city: "Leipzig", employees: "240", person_name: "Lutz Hartwig", person_role: "Leiter Disposition" }),
      history: [],
      review: review({
        decision: "meeting",
        prospect_cares: ["Every late van means replanning by hand: \"Jede Verspätung baue ich von Hand um.\""],
        next_steps: ["Video call to see how late changes are handled today."],
        summary: "Reached Lutz Hartwig (Leiter Disposition); he replans every late tour himself; video call booked.",
      }),
      tips: MEETING_TIPS,
    },
    grade: gradeBrief(goalFromFounder),
  },
  {
    name: "brief: reception booked it, the owner told me nothing",
    input: {
      founder: FOUNDER,
      icp: null,
      record: record({ company: "Lange Haustechnik GmbH", city: "Plauen", employees: "110", note: "Montagebetrieb mit 18 Servicewagen laut Website.", person_name: "Uwe Lange", person_role: "Geschäftsführer" }),
      history: ["Reception said Herr Lange is in the workshop in the mornings."],
      review: review({
        who: "gatekeeper",
        gatekeeper: { name: "Frau Vogt", said: "Herr Lange hat Dienstag Zeit, ich trage Sie ein." },
        decision: "meeting",
        next_steps: ["Reception put a 20-minute demo with Herr Lange in his calendar."],
        summary: "Reception (Frau Vogt) booked 20 minutes with Uwe Lange (Geschäftsführer); he was not reached.",
      }),
      tips: MEETING_TIPS,
    },
    grade: gradeBrief((_out, said) => has(said, SPOKE_WORDS).map((word) => `says the owner told me something: "${word}"`)),
  },
];

export type Job = "fix" | "worst" | "coach" | "prep" | "brief";
export type Verdict = { case: string; run: number; bucket: "correct" | "wrong" | "unparseable"; misses: string[]; raw: unknown };

// german = the lines the founder reads, each checked by englishLines; [] for a job whose free text only an AI reads.
async function runCases<I, O>(cases: JobCase<I, O>[], call: (input: I) => Promise<unknown>, parse: (raw: unknown, input: I) => O, german: (out: O) => string[], repeats: number, only?: string): Promise<Verdict[]> {
  const verdicts: Verdict[] = [];
  for (const item of cases.filter((entry) => only === undefined || only.split("|").some((part) => entry.name.includes(part)))) {
    for (let run = 1; run <= repeats; run += 1) {
      let raw: unknown = null;
      try {
        raw = await call(item.input);
        const out = parse(raw, item.input);
        const misses = [...item.grade(out), ...englishLines("line", german(out))];
        verdicts.push({ case: item.name, run, bucket: misses.length === 0 ? "correct" : "wrong", misses, raw });
      } catch (error) {
        verdicts.push({ case: item.name, run, bucket: "unparseable", misses: [error instanceof Error ? error.message : String(error)], raw });
      }
    }
  }
  return verdicts;
}

// realTips: the folder's tips as production reads them, in place of the fixed shortened copy (fix, worst, coach, prep).
const withTips = <I extends { tips: Tip[] }, O>(cases: JobCase<I, O>[], realTips: Tip[] | undefined): JobCase<I, O>[] =>
  realTips === undefined ? cases : cases.map((item) => ({ ...item, input: { ...item.input, tips: realTips } }));

export function runJobEval(job: Job, ask: Ask, model: string, repeats: number, only?: string, realTips?: Tip[]): Promise<Verdict[]> {
  if (job === "fix") return runCases(withTips(FIX_CASES, realTips), (input) => ask(model, fixPrompt(input), fixSchema), (raw, input) => parseFixOutput(raw, input.tips), (out) => [out.fix, out.why], repeats, only);
  if (job === "worst") return runCases(withTips(WORST_CASES, realTips), (input) => ask(model, worstPrompt(input), worstSchema), parseWorstOutput, () => [], repeats, only);
  if (job === "coach") {
    const coachLines = (out: CoachOutput): string[] => [...out.went_well, ...out.fix].map((item) => item.line).concat(out.verdict === null ? [] : [out.verdict.line]);
    return runCases(withTips(COACH_CASES, realTips), (input) => ask(model, coachPrompt(input.setup, input.turns, input.tips, input.founder), coachSchema(input.setup.mode)), (raw, input) => parseCoachOutput(raw, input.tips, input.setup.mode), coachLines, repeats, only);
  }
  // Production's prep sees only the call files (prepTips); the fixed TIPS are already that shape. No opener test in an eval.
  if (job === "prep") return runCases(withTips(PREP_CASES, realTips === undefined ? undefined : prepTips(realTips, null)), (input) => ask(model, prepPrompt(input), prepSchema), parsePrepOutput, (out) => out.talk_track.map((item) => item.step), repeats, only);
  return runCases(BRIEF_CASES, (input) => ask(model, briefPrompt(input), briefSchema), parseBriefOutput, (out) => [out.goal], repeats, only);
}
