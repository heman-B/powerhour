import type { AskFor, CallView, Tip } from "../shared/types.ts";
import { tipLabel, tipWords } from "../shared/tip-labels.ts";
import { addressOf } from "./ask-for.ts";
import { tipLines } from "./briefing.ts";

// What the call screen's prep panel shows.

export interface SpokenLine {
  words: string;
  tip: string | null; // the tip's name, shown small under the words
}

export interface PrepPanel {
  noPrep: boolean; // the prep failed: the mark is shown beside the standard opener
  from: string | null; // date of the stored prep; null = no prep row
  glance: string[]; // the AI's short facts about the firm, ringing and talking
  reason: string | null; // ringing only
  gatekeeper: SpokenLine | null; // ringing on a shared line only: on an own number the person answers
  reception: { they: string; you: string; tip: string }[]; // as gatekeeper: reception's likely questions
  opener: SpokenLine | null;
  track: { step: string; words: string }[]; // talking only
  objections: { they: string; you: string; tip: string }[]; // talking only
}

// The card's bullets: the record's size/industry/place first, then the prep's glance lines, else the trigger title.
export function cardFacts(card: CallView["card"], panel: PrepPanel | null): string[] {
  const facts = panel !== null && panel.glance.length > 0 ? panel.glance : [card.fact];
  return [card.basics, ...facts].filter((line): line is string => line !== null);
}

const NAME_PLACEHOLDER = "Herr/Frau [Name]";

// The standard opener tip as one spoken line: its German line, else its English exact words, else its label alone.
// The placeholder becomes the call's person ("Frau Lang") when their salutation is known; else it stays as written.
function openerLine(tip: Tip | null, person: AskFor | undefined): SpokenLine | null {
  if (tip === null) return null;
  const words = tipWords(tip.name) ?? tipLines(tip).words;
  if (words === null) return { words: tipLabel(tip.name), tip: null };
  const address = person === undefined ? null : addressOf(person);
  return { words: address === null ? words : words.split(NAME_PLACEHOLDER).join(address), tip: tipLabel(tip.name) };
}

// null = nothing to show: the firm has no prep and no standard opener exists.
export function prepPanel(call: Pick<CallView, "prep" | "openerTip" | "askFor" | "sharedLine">, talking: boolean): PrepPanel | null {
  const { prep, openerTip } = call;
  const reception = call.sharedLine && !talking;
  const person = call.askFor[0];
  if (prep === null) {
    const opener = openerLine(openerTip, person);
    return opener === null ? null : { noPrep: false, from: null, glance: [], reason: null, gatekeeper: null, reception: [], opener, track: [], objections: [] };
  }
  const from = prep.at.slice(0, 10);
  const card = prep.card;
  if (card === null) return { noPrep: true, from, glance: [], reason: null, gatekeeper: null, reception: [], opener: openerLine(openerTip, person), track: [], objections: [] };
  return {
    noPrep: false,
    from,
    glance: card.glance.map((item) => item.line),
    reason: talking ? null : card.reason,
    gatekeeper: reception ? { words: card.gatekeeper.words, tip: tipLabel(card.gatekeeper.tip_name) } : null,
    reception: reception ? card.gatekeeper_questions.map((item) => ({ they: item.likely, you: item.answer, tip: tipLabel(item.tip_name) })) : [],
    opener: { words: card.opener.words, tip: tipLabel(card.opener.tip_name) },
    track: talking ? card.talk_track : [],
    objections: talking ? card.objections.map((objection) => ({ they: objection.likely, you: objection.answer, tip: tipLabel(objection.tip_name) })) : [],
  };
}
