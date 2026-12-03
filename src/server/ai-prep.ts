// The `prep` job: prompt, schema and the grounding check.
// The check is code, not prompt: a made-up fact said to a prospect loses the call, and tips come only from the list.
import type { PrepField, PrepInput, PrepOutput } from "../shared/types.ts";
import { HOW_ONLY, fold, knownTip, numbersIn, outputCheck, tipBlock } from "./ai-check.ts";
import type { Ask } from "./ai.ts";

export const PREP_FIELDS: readonly PrepField[] = [
  "company", "city", "employees", "about_company", "ad_title", "ad_since", "news_title", "news_since", "register_change", "register_change_since", "note",
  "person_salutation", "person_name", "person_role", "person_note", "person_also_at",
];
const QUOTABLE: readonly string[] = [...PREP_FIELDS, "history"];
export const MAX_PREP_OBJECTIONS = 3;
export const MAX_GLANCE = 3; // the ringing card's fact lines: what fits one glance
export const MAX_GATEKEEPER_QUESTIONS = 3;
const TIP_CHARS = Number.POSITIVE_INFINITY; // the card's words are adapted from the tip's own words, which sit late in the long How lines

const text = { type: "string" } as const;
const tipped = (field: string) => ({
  type: "object", additionalProperties: false, required: [field, "tip_name"], properties: { [field]: text, tip_name: text },
});
const answers = (maxItems: number) => ({
  type: "array",
  maxItems,
  items: { type: "object", additionalProperties: false, required: ["likely", "answer", "tip_name"], properties: { likely: text, answer: text, tip_name: text } },
});
const quoted = (extra: Record<string, object>) => ({
  type: "object", additionalProperties: false, required: [...Object.keys(extra), "field", "quote"], properties: { ...extra, field: { type: "string", enum: QUOTABLE }, quote: text },
});

export const prepSchema: object = {
  type: "object",
  additionalProperties: false,
  required: ["glance", "reason", "opener", "objections", "gatekeeper", "gatekeeper_questions", "talk_track", "enough_for_track", "facts_used"],
  properties: {
    glance: { type: "array", maxItems: MAX_GLANCE, items: quoted({ line: text }) },
    reason: text,
    opener: tipped("words"),
    objections: answers(MAX_PREP_OBJECTIONS),
    gatekeeper: tipped("words"),
    gatekeeper_questions: answers(MAX_GATEKEEPER_QUESTIONS),
    talk_track: { type: "array", items: { type: "object", additionalProperties: false, required: ["step", "words"], properties: { step: text, words: text } } },
    enough_for_track: { type: "boolean" },
    facts_used: { type: "array", items: quoted({}) },
  },
};

export function prepPrompt(input: PrepInput): string {
  const firm = PREP_FIELDS.flatMap((field) => (input.record[field] === null ? [] : [`${field}: ${input.record[field]}`])).join("\n");
  // A never-called firm gets a plain line, no <history> block: a placeholder inside the fence was quoted as a history fact.
  const history = input.history.length === 0 ? "I have never called this firm." : `<history>\n${input.history.map((line) => `- ${line}`).join("\n")}\n</history>`;
  const icp = input.icp === null ? "" : `\n<icp>\n${input.icp}\n</icp>\n`;
  // Same for every firm of an ICP first (me, tips, ICP), the firm last: the shared prefix stays identical across preps.
  return `I cold-call German firms for my company (B2B, in German). You write my prep card for one firm: it is on my screen while the phone rings and while I talk, and I glance at it mid-sentence. Your JSON is read by my program.

<me>
${input.founder.trim()}
</me>

${tipBlock(input.tips, TIP_CHARS, "tips", HOW_ONLY)}
${icp}
<firm>
${firm || "(only the phone number is known)"}
</firm>
${input.sourceUrl === null ? "" : `Where the facts come from: ${input.sourceUrl}\n`}
${history}

Facts: about this firm, use only what <firm> and <history> say; about me and my offer, only what <me> says. My program throws the whole card away when a quote is not in its field, a tip name is not in the list, or your words contain a number that is not in <firm>, <history>, <me> or <icp>. Where you would have to guess (size, years, customers, revenue, plans), ask a question instead.
A note is my researcher's log: besides facts about the firm and its people, it records what was searched, not found, still unchecked or in doubt, which is for my researcher, never for my card. The firm facts in it (what they make or sell, sites, size, projects) hold even where the researcher doubts the firm fits.
The cases in <me> come from different kinds of firms: where my words name one, it is the one that fits this firm's work.

How I open, get past reception, answer objections and run the call comes from <tips>: they are the sales knowledge I work from. Leave your own ideas of good selling out. The tips are English; my words carry a tip's meaning, never its words translated one by one, so they sound like a German speaking. An English phrase quoted in a tip shows what to get across at that moment: say what a German caller would naturally say there.

All words are what I say, in German with "Sie": spoken sentences I can take in at a glance. My name and firm are in <me>: say them where a caller naturally does. With a person_salutation in <firm>, it goes before the person's surname; without one, say their first and last name with no Herr or Frau at all (not both either), because a wrong guess loses the call. You can't see my calendar (I pick the slot on my second screen during the call), so no words name a day or time.
- glance: up to ${MAX_GLANCE} facts about this firm I take in with one look while the phone rings, the most useful first; my screen already shows its employees, city, phone numbers and the people I can ask for with their roles. Each line starts with its point (what they build or bought, a size only a note gives) in a few German words, not a sentence; field and quote as in facts_used. A line is about the firm's work or situation, something I can bring up in the talk (what they make or do, for whom, a site, a project); who may sign for the firm (Prokura, sole or joint representation) and what my researcher could not find or wants checked are not. One useful line beats three with filler, and none is fine.
- reason: my one-line answer when they ask "Worum geht's?": why I call this firm now, from its facts.
- opener: words = what I say first after they pick up, short enough to say in one breath: the reason I call in a few words, its detail waits for the talk track; tip_name = the tip it follows.
- gatekeeper: words = what I say when reception answers, to be put through; tip_name = the tip it follows.
- gatekeeper_questions: up to ${MAX_GATEKEEPER_QUESTIONS} questions reception is most likely to ask before putting me through (likely = their words in German), each with my answer and the tip it follows.
- objections: up to ${MAX_PREP_OBJECTIONS} this firm is most likely to raise (likely = their words in German), each with my answer and the tip it follows. Objections already heard in <history> come first.
- enough_for_track: true only when <firm> gives something concrete to build the call on (a job ad, a news item, a register change, what the firm's own pages say in about_company, or a note about the firm or the person). Name, city and employees alone are not enough.
- talk_track: when enough_for_track is true, the call from after my opener (my screen already shows it) to my ask, step by step as the tips run a call: step = a short German label, words = what I say aloud to them, never a note to myself. When false: [].
- facts_used: every fact about this firm or person your words use, as {field, quote}: field = the name before the colon in <firm>, or "history"; quote = the words copied exactly from that field.
- Every tip_name is a heading copied exactly from the list (the text after "### ", without the file and score line).`;
}

export function parsePrepOutput(raw: unknown, input: PrepInput): PrepOutput {
  const { fail, str, objects, object } = outputCheck("prep");
  const o = object(raw, "answer");
  const tip = (value: unknown, field: string): string => {
    const name = str(value, field);
    return knownTip(input.tips, name) ?? fail(`${field} "${name}" is not an eligible tip`);
  };
  const tipped = (value: unknown, field: string) => {
    const item = object(value, field);
    return { words: str(item.words, `${field}.words`), tip_name: tip(item.tip_name, `${field}.tip_name`) };
  };

  const answered = (value: unknown, field: string, max: number) => {
    const items = objects(value, field);
    if (items.length > max) fail(`more than ${max} ${field}`);
    return items.map((item, index) => ({
      likely: str(item.likely, `${field}[${index}].likely`),
      answer: str(item.answer, `${field}[${index}].answer`),
      tip_name: tip(item.tip_name, `${field}[${index}].tip_name`),
    }));
  };

  const opener = tipped(o.opener, "opener");
  const gatekeeper = tipped(o.gatekeeper, "gatekeeper");
  const objections = answered(o.objections, "objections", MAX_PREP_OBJECTIONS);
  const gatekeeperQuestions = answered(o.gatekeeper_questions, "gatekeeper_questions", MAX_GATEKEEPER_QUESTIONS);
  if (typeof o.enough_for_track !== "boolean") fail("enough_for_track must be true or false");
  const enough = o.enough_for_track === true;
  const track = objects(o.talk_track, "talk_track").map((item, index) => ({ step: str(item.step, `talk_track[${index}].step`), words: str(item.words, `talk_track[${index}].words`) }));
  if (enough && track.length === 0) fail("enough_for_track is true but talk_track is empty");

  const sources: Record<string, string> = { history: fold(input.history.join("\n")) };
  for (const field of PREP_FIELDS) sources[field] = fold(input.record[field] ?? "");
  const grounded = (item: Record<string, unknown>, at: string): { field: PrepField | "history"; quote: string } => {
    const field = str(item.field, `${at}.field`);
    const quote = str(item.quote, `${at}.quote`);
    if (!QUOTABLE.includes(field)) fail(`${at}.field "${field}" is not a record field`);
    if (!sources[field]?.includes(fold(quote))) fail(`${at}: "${quote}" is not in ${field}`);
    return { field: field as PrepField | "history", quote };
  };
  const factsUsed = objects(o.facts_used, "facts_used").map((item, index) => grounded(item, `facts_used[${index}]`));
  const glanceItems = objects(o.glance, "glance");
  if (glanceItems.length > MAX_GLANCE) fail(`more than ${MAX_GLANCE} glance lines`);
  const glance = glanceItems.map((item, index) => ({ line: str(item.line, `glance[${index}].line`), ...grounded(item, `glance[${index}]`) }));

  const reason = str(o.reason, "reason");
  // A dropped track (enough false) is never shown, so its words are not checked.
  const shown = [
    ...glance.map((item) => item.line), reason, opener.words, gatekeeper.words,
    ...[...objections, ...gatekeeperQuestions].flatMap((item) => [item.likely, item.answer]), ...(enough ? track.map((step) => step.words) : []),
  ];
  const known = fold([...Object.values(input.record).filter((value) => value !== null), ...input.history, input.icp ?? "", input.founder].join("\n"));
  for (const number of shown.flatMap(numbersIn)) if (!known.includes(number)) fail(`the number "${number}" is in no fact given`);

  return { glance, reason, opener, objections, gatekeeper, gatekeeper_questions: gatekeeperQuestions, talk_track: enough ? track : [], enough_for_track: enough, facts_used: factsUsed };
}

export async function runPrep(ask: Ask, model: string, input: PrepInput): Promise<PrepOutput> {
  return parsePrepOutput(await ask(model, prepPrompt(input), prepSchema), input);
}
