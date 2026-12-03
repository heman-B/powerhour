// The `brief` job: the prep for a meeting the call booked.
// Same checks as `prep` (code, not prompt): quotes must be in their field, tips in the list, numbers in the facts.
import type { BriefField, BriefInput, BriefOutput, ReviewOutput } from "../shared/types.ts";
import { fold, knownTip, numbersIn, outputCheck, tipBlock } from "./ai-check.ts";
import { PREP_FIELDS } from "./ai-prep.ts";
import type { Ask } from "./ai.ts";

export const MAX_BRIEF_QUESTIONS = 5;
const TIP_CHARS = 700; // the words are adapted from the tip's exact words
const CALL_LISTS = ["prospect_cares", "objections", "signals", "next_steps", "summary"] as const;
const QUOTABLE: readonly string[] = [...PREP_FIELDS, "history", ...CALL_LISTS];

const text = { type: "string" } as const;
const tipped = { type: "object", additionalProperties: false, required: ["words", "tip_name"], properties: { words: text, tip_name: text } } as const;

export const briefSchema: object = {
  type: "object",
  additionalProperties: false,
  required: ["goal", "opening", "questions", "facts_used"],
  properties: {
    goal: text,
    opening: tipped,
    questions: { type: "array", maxItems: MAX_BRIEF_QUESTIONS, items: tipped }, // the minimum is checked in code
    facts_used: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["field", "quote"], properties: { field: { type: "string", enum: QUOTABLE }, quote: text } },
    },
  },
};

// Each <call> list as the model sees it and as its quotes are matched: one line per item.
function callLists(review: ReviewOutput): Record<(typeof CALL_LISTS)[number], string[]> {
  return {
    prospect_cares: review.prospect_cares,
    objections: review.objections.map((item) => `${item.said} → my answer: ${item.my_answer}`),
    signals: review.signals,
    next_steps: review.next_steps,
    summary: [review.summary],
  };
}

const WHO_LINE = { prospect: "the person I asked for", gatekeeper: "reception only", both: "reception, then the person I asked for" } as const;

export function briefPrompt(input: BriefInput): string {
  const firm = PREP_FIELDS.flatMap((field) => (input.record[field] === null ? [] : [`${field}: ${input.record[field]}`])).join("\n");
  const history = input.history.length === 0 ? "(none before this call)" : input.history.map((line) => `- ${line}`).join("\n");
  const icp = input.icp ?? "(no section written for this kind of firm yet)";
  const lists = Object.entries(callLists(input.review))
    .map(([name, lines]) => `${name}:\n${lines.length === 0 ? "(none)" : lines.map((line) => `- ${line}`).join("\n")}`)
    .join("\n");
  const who = input.review.who === null ? "nobody (a mailbox)" : WHO_LINE[input.review.who];
  return `On a cold call I just booked a meeting with this firm. You write my prep for that meeting: I read it the day before and glance at it during the meeting. Your JSON is read by my program; it shows your prep beside the call's review and the meeting time.

<me>
${input.founder.trim()}
</me>

${tipBlock(input.tips, TIP_CHARS)}

<icp>
${icp}
</icp>

<firm>
${firm || "(only the phone number is known)"}
</firm>

<history>
${history}
</history>

<call>
I spoke to: ${who}
${lists}
</call>

Facts: about this firm, use only what <firm>, <history> and <call> say; about me and what I offer, only <me> and <icp>. My program throws the whole prep away when a quote is not in its field, a tip name is not in the list, or your words contain a number that is not in <firm>, <history>, <call>, <me> or <icp>. Where you would have to guess (their tools, their numbers, who else decides), ask a question instead.

How to run the meeting comes only from <tips>: they are the sales knowledge I work from. Leave your own ideas of good selling out; where the tips say nothing that fits this firm, leave that part out.
- goal: one German line written to me as "du": what this meeting should end with, from what <me>, <icp>, <call> and the tips say. The meeting itself is what <call>'s next steps name, so the goal is what comes after it. When none of them names that, say it is not written down yet.
- opening: words = what I say first in the meeting, in German with "Sie", built from the tip it follows (tip_name) and from <call>. Spoken and short enough to glance at.
- questions: what I ask in the meeting, in German with "Sie", each built from the tip it follows (tip_name) and aimed at this firm's facts and <call>. As many as the tips give for this firm, at most ${MAX_BRIEF_QUESTIONS}.
- When I spoke to reception only, the person I meet has told me nothing yet: no words say they told me something or that we spoke.
- Never name a day or a time: my program shows the meeting time.
- facts_used: every fact about this firm, person or call your words use, as {field, quote}: field = the name before the colon in <firm>, "history", or a <call> list name; quote = words copied exactly from that field.
- Every tip_name is a heading copied exactly from the list (the text after "### ", without the file and score line).`;
}

export function parseBriefOutput(raw: unknown, input: BriefInput): BriefOutput {
  const { fail, str, objects, object } = outputCheck("brief");
  const o = object(raw, "answer");
  const tipped = (value: unknown, field: string) => {
    const item = object(value, field);
    const name = str(item.tip_name, `${field}.tip_name`);
    return { words: str(item.words, `${field}.words`), tip_name: knownTip(input.tips, name) ?? fail(`${field}.tip_name "${name}" is not an eligible tip`) };
  };

  const goal = str(o.goal, "goal");
  const opening = tipped(o.opening, "opening");
  const questions = objects(o.questions, "questions").map((item, index) => tipped(item, `questions[${index}]`));
  if (questions.length > MAX_BRIEF_QUESTIONS) fail(`${questions.length} questions, more than the screen's ${MAX_BRIEF_QUESTIONS}`);

  const sources: Record<string, string> = { history: fold(input.history.join("\n")) };
  for (const field of PREP_FIELDS) sources[field] = fold(input.record[field] ?? "");
  for (const [name, lines] of Object.entries(callLists(input.review))) sources[name] = fold(lines.join("\n"));
  const factsUsed = objects(o.facts_used, "facts_used").map((item, index) => {
    const field = str(item.field, `facts_used[${index}].field`);
    const quote = str(item.quote, `facts_used[${index}].quote`);
    if (!QUOTABLE.includes(field)) fail(`facts_used[${index}].field "${field}" is not a fact field`);
    if (!sources[field]?.includes(fold(quote))) fail(`facts_used[${index}]: "${quote}" is not in ${field}`);
    return { field: field as BriefField, quote };
  });

  // The goal is read by me, not said, but a number in it is still a claim about the firm.
  const shown = [goal, opening.words, ...questions.map((item) => item.words)];
  const known = fold([...Object.values(sources), input.icp ?? "", input.founder].join("\n"));
  for (const number of shown.flatMap(numbersIn)) if (!known.includes(number)) fail(`the number "${number}" is in no fact given`);

  return { goal, opening, questions, facts_used: factsUsed };
}

export async function runBrief(ask: Ask, model: string, input: BriefInput): Promise<BriefOutput> {
  return parseBriefOutput(await ask(model, briefPrompt(input), briefSchema), input);
}
