// The coaching jobs' prompts, schemas and output checks: `fix`, `worst`, the role-play persona and the
// coaching after a role-play. Tips come only from the list given.
import type { CoachOutput, FixInput, FixOutput, RoleplaySetup, RoleplayTurn, Segment, Tip, WorstInput, WorstOutput } from "../shared/types.ts";
import { fold, knownTip, outputCheck, tipBlock, tippedLineList } from "./ai-check.ts";
import { transcriptBlock } from "./ai.ts";
import type { Ask } from "./ai.ts";

const text = { type: "string" } as const;
const textOrNull = { type: ["string", "null"] } as const;

const TIP_CHARS = 300; // naming a tip needs its gist, not its script
const me = (founder: string): string => `<me>\n${founder.trim()}\n</me>`;
const TIP_EXAMPLES = "The names and firms in the tips are their authors' examples: never put them in my mouth.";
const TO_ME = `I read your lines in German: write them to me as "du", never "ich". ${TIP_EXAMPLES}`;
const TIP_NAME = 'tip_name: the heading of the tip that teaches it, copied exactly from the list (the text after "### ", without the file and score line); null when no tip in the list teaches it. A name that is not in the list is thrown away.';

// --- fix: the one thing to change today ---

export const fixSchema: object = {
  type: "object",
  additionalProperties: false,
  required: ["fix", "tip_name", "why"],
  properties: { fix: text, tip_name: textOrNull, why: text },
};

export function fixPrompt(input: FixInput): string {
  return `I cold-call German firms. Before today's calling hour my program shows me one thing to change today, picked by you from yesterday's call reviews. Your JSON is read by that program.

${me(input.founder)}

<yesterday_fix_notes>
${input.meFix.map((line) => `- ${line}`).join("\n")}
</yesterday_fix_notes>

${tipBlock(input.tips, TIP_CHARS)}

Pick the one change that comes up most often in the notes; on a tie, the one that costs me the most conversations.
- fix: one German sentence I can act on in the next call (what to say or do, and when).
- ${TIP_NAME}
- why: one German sentence naming the notes it comes from.
${TO_ME}`;
}

export function parseFixOutput(raw: unknown, tips: Tip[]): FixOutput {
  const { str, strOrNull, object } = outputCheck("fix");
  const o = object(raw, "answer");
  return { fix: str(o.fix, "fix"), tip_name: knownTip(tips, strOrNull(o.tip_name, "tip_name")), why: str(o.why, "why") };
}

// No notes yesterday = nothing to pick from: the caller does not run the job.
export async function runFix(ask: Ask, model: string, input: FixInput): Promise<FixOutput> {
  if (input.meFix.length === 0) throw new Error("fix: no me_fix notes to pick from");
  return parseFixOutput(await ask(model, fixPrompt(input), fixSchema), input.tips);
}

// --- worst: the moment to replay after the review ---

export const worstSchema: object = {
  type: "object",
  additionalProperties: false,
  required: ["call_id", "moment", "persona", "tip_name"],
  properties: { call_id: { type: "integer" }, moment: text, persona: text, tip_name: textOrNull },
};

export function worstPrompt(input: WorstInput): string {
  const calls = input.calls.map((call) => {
    const review = call.review;
    const objections = review.objections.map((item) => `- "${item.said}" → I answered: ${item.my_answer}`).join("\n") || "(none)";
    return `<call id="${call.callId}">
Review: ${review.summary}
Decision: ${review.decision}. ${review.reason}
Objections:
${objections}
What I should fix: ${review.me_fix.map((item) => item.line).join(" · ") || "(nothing noted)"}

${transcriptBlock(call.transcripts)}
</call>`;
  });
  return `I cold-call German firms. After my calling hour I replay the one moment where I lost the most, in a role-play against an AI that plays the other person. You pick that moment from today's conversations. Your JSON is read by my program. Transcripts are speech-to-text and contain recognition errors.

${me(input.founder)}

${calls.join("\n\n")}

${tipBlock(input.tips, TIP_CHARS)}

The moment I lost the most: the sentence after which a conversation went wrong or a chance to get a meeting was missed (an objection I answered badly, a question I didn't ask, a pitch that made them end the call).
- call_id: the id of that call.
- moment: 1–2 sentences copied word for word from that call's my_side or other_side transcript (not my_note). My program checks the quote against the transcript.
- persona: 2–3 English sentences for an AI to play the other person in German: their role, mood, what they cared about and how they pushed back, only from that call.
- ${TIP_NAME}
${TIP_EXAMPLES}`;
}

const spoken = (segments: Segment[] | null): string => (segments ?? []).map((segment) => segment.text).join(" ");

export function parseWorstOutput(raw: unknown, input: WorstInput): WorstOutput {
  const { fail, str, strOrNull, object } = outputCheck("worst");
  const o = object(raw, "answer");
  const call = input.calls.find((candidate) => candidate.callId === o.call_id);
  if (call === undefined) return fail(`call_id ${String(o.call_id)} is not one of today's calls`);
  const moment = str(o.moment, "moment");
  const said = fold(`${spoken(call.transcripts.mic)} ${spoken(call.transcripts.other)}`);
  if (!said.includes(fold(moment))) fail(`moment is not in call ${call.callId}'s transcript: "${moment}"`);
  return { call_id: call.callId, moment, persona: str(o.persona, "persona"), tip_name: knownTip(input.tips, strOrNull(o.tip_name, "tip_name")) };
}

export async function runWorst(ask: Ask, model: string, input: WorstInput): Promise<WorstOutput> {
  if (input.calls.length === 0) throw new Error("worst: no reviewed conversations");
  return parseWorstOutput(await ask(model, worstPrompt(input), worstSchema), input);
}

// --- role-play: the system prompt of the long-lived chat process ---

const GENERIC_PERSONA = 'Someone at one of the firms I call (<me>, "Who gets called"): for each call pick the firm, its industry and your role, and stay with them for that call. Busy, little time, wary of callers, but polite.';
// What real prospects say most, as the objection tips name it; the role-play words it in German itself.
const STANDARD_PUSHBACK = ["asks what the call is about", "says they are not interested", "asks for an email instead"];

const personaOf = (setup: RoleplaySetup): string => (setup.persona.trim() === "" ? GENERIC_PERSONA : setup.persona.trim());

function realCall(setup: RoleplaySetup): string {
  if (setup.real === null) throw new Error("a replay needs the real call's transcripts");
  return `<real_call>\n${transcriptBlock(setup.real)}\n</real_call>`;
}

export function roleplaySystemPrompt(setup: RoleplaySetup, founder: string): string {
  const pushback = [...setup.situations, ...STANDARD_PUSHBACK].map((line) => `- ${line}`).join("\n");
  const start = setup.mode === "replay"
    ? `This is a replay of a real call: you are the other person in it. The real call, as speech-to-text with recognition errors:

${realCall(setup)}

The conversation reached this moment: "${setup.moment ?? ""}". Your first reply starts the call again just before that moment, as that person, so I get a second try at it.`
    : `You pick up the phone. Your first reply is only your firm's name and a greeting. You may be the person I want or the person at reception who puts calls through.
When a call ends (either of us says goodbye, or we agree on a meeting), my next words start a new call to another firm: pick up the same way, as a new person who knows nothing of the calls before.`;
  return `You play a person I cold-call in German, so I can practise. I speak to you through speech recognition, which makes errors: answer what I meant. Your replies are read aloud by a German voice.

${me(founder)}
That is me and what I sell. The person you play knows none of it until I say it on the call.

Who you are: ${personaOf(setup)}

${start}

Push back the way people really do. Use these, in your own words, when they fit:
${pushback}

- Answer in German with "Sie", in 1–2 short spoken sentences, the first one very short. No lists, stage directions, emojis or quotation marks.
- Never step out of the role, also not to coach, explain or say you are an AI: that ends the practice. Instead: answer as the person would.
- React to what I say the way this person really would: you have your own work, and you decide whether this call is worth your time.
- When you end the call or agree to a meeting, say one short closing line.`;
}

// --- coaching after a role-play ---

const coachLines = { went_well: tippedLineList, fix: tippedLineList };
const verdictSchema = { type: "object", additionalProperties: false, required: ["better", "line"], properties: { better: { type: "boolean" }, line: text } };

// Only a replay has a real call to compare against, so only its schema asks for the verdict.
export function coachSchema(mode: RoleplaySetup["mode"]): object {
  return mode === "practice"
    ? { type: "object", additionalProperties: false, required: ["went_well", "fix"], properties: coachLines }
    : { type: "object", additionalProperties: false, required: ["went_well", "fix", "verdict"], properties: { ...coachLines, verdict: verdictSchema } };
}

export function coachPrompt(setup: RoleplaySetup, turns: RoleplayTurn[], tips: Tip[], founder: string): string {
  const lines = turns.map((turn) => `${turn.speaker === "me" ? "Me" : "Them"}: ${turn.text}`).join("\n");
  const what = setup.mode === "practice"
    ? `I just practised cold calls against an AI playing: ${personaOf(setup)}\nWhen the AI ended a call, my next words started a new call with a new person, so the practice can hold several calls.`
    : `I just replayed the moment where I lost the most in a real call, against an AI playing the other person: ${personaOf(setup)}
The moment: "${setup.moment ?? ""}"
The real call, as speech-to-text with recognition errors:

${realCall(setup)}`;
  const verdict = setup.mode === "practice"
    ? ""
    : `\n- verdict: better = true when my second try handled the moment better than I did in the real call, judged by the tips, so that the call went further than the real one did; a better step that still ends the call where the real one ended is not better. line = one German sentence comparing what I said there with what I said now.`;
  return `I cold-call German firms. ${what}
Coach me. Your JSON is shown to me on screen.

${me(founder)}

<practice_call>
${lines}
</practice_call>

${tipBlock(tips, TIP_CHARS)}

Judge the practice call by the tips: they are the sales knowledge I work from, so leave your own ideas of good selling out.
- went_well: up to 3 things I actually said that worked (quote them in German).
- fix: up to 3, the most important first, each saying what to do instead.
Each item: line = one short German line; ${TIP_NAME} Where no tip covers it, the line is your own view: I add those to my list of missing sales knowledge.${verdict}
${TO_ME}`;
}

export function parseCoachOutput(raw: unknown, tips: Tip[], mode: RoleplaySetup["mode"]): CoachOutput {
  const { object, str, tipped, fail } = outputCheck("coach");
  const o = object(raw, "answer");
  const lines = { went_well: tipped(o.went_well, "went_well", tips), fix: tipped(o.fix, "fix", tips) };
  if (mode === "practice") return { ...lines, verdict: null };
  const verdict = object(o.verdict, "verdict");
  if (typeof verdict.better !== "boolean") return fail("verdict.better must be true or false");
  return { ...lines, verdict: { better: verdict.better, line: str(verdict.line, "verdict.line") } };
}

export async function runCoach(ask: Ask, model: string, setup: RoleplaySetup, turns: RoleplayTurn[], tips: Tip[], founder: string): Promise<CoachOutput> {
  return parseCoachOutput(await ask(model, coachPrompt(setup, turns, tips, founder), coachSchema(setup.mode)), tips, setup.mode);
}
