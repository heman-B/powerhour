// What every AI job's output check and prompt share: field readers that throw "<job> output: <why>"
// (the queue retries on a throw), the fold quotes are matched under, and how tips are shown to the model.
import type { Tip, TippedLine } from "../shared/types.ts";

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function outputCheck(job: string) {
  const fail = (why: string): never => {
    throw new Error(`${job} output: ${why}`);
  };
  const str = (value: unknown, field: string): string => {
    if (typeof value !== "string" || value.trim() === "") return fail(`${field} must be a non-empty string`);
    return value.trim();
  };
  const strOrNull = (value: unknown, field: string): string | null => {
    if (value === null || value === undefined) return null;
    if (typeof value !== "string") return fail(`${field} must be a string or null`);
    return value.trim() === "" ? null : value.trim();
  };
  const list = (value: unknown, field: string): string[] => {
    if (!Array.isArray(value)) return fail(`${field} must be a list`);
    return value.map((item, index) => str(item, `${field}[${index}]`));
  };
  const objects = (value: unknown, field: string): Record<string, unknown>[] => {
    if (!Array.isArray(value)) return fail(`${field} must be a list`);
    return value.map((item, index) => (isObject(item) ? item : fail(`${field}[${index}] must be an object`)));
  };
  const object = (value: unknown, field: string): Record<string, unknown> => (isObject(value) ? value : fail(`${field} must be an object`));
  // An unknown tip name becomes null, not a failed answer: the line still stands, as the model's own view (a knowledge gap).
  const tipped = (value: unknown, field: string, tips: Tip[]): TippedLine[] =>
    objects(value, field).map((item, index) => ({ line: str(item.line, `${field}[${index}].line`), tip_name: knownTip(tips, strOrNull(item.tip_name, `${field}[${index}].tip_name`)) }));
  return { fail, str, strOrNull, list, objects, object, tipped };
}

export const tippedLineList = {
  type: "array",
  items: { type: "object", additionalProperties: false, required: ["line", "tip_name"], properties: { line: { type: "string" }, tip_name: { type: ["string", "null"] } } },
} as const;

// Speech-to-text and the model differ in case, spacing and quote marks; a quote is "in" a text under this fold.
export const fold = (text: string): string =>
  text.normalize("NFKC").toLowerCase().replace(/[„“”"«»‚‘’']/g, "").replace(/\s+/g, " ").trim();

// Every digit run in words said to a prospect; each must appear in the facts the model was given.
export const numbersIn = (words: string): string[] => words.match(/\d+(?:[.,]\d+)*/g) ?? [];

// Only the lines that teach go to the model: an item opens with source and score lines (~300 chars) that teach
// nothing, and the four phone files are ~80 KB whole. `chars` cuts each line. A job that writes my German words
// gets `HOW_ONLY`: an English "Exact words" quote pulls a word-for-word translation.
const HOW_IT_WORKS = "- **How it works:**";
const TEACHING = [HOW_IT_WORKS, "- **Exact words:**"];
export const HOW_ONLY: readonly string[] = [HOW_IT_WORKS];

export function tipBlock(tips: Tip[], chars: number, tag = "tips", teaching: readonly string[] = TEACHING): string {
  if (tips.length === 0) return `<${tag}>\n(none)\n</${tag}>`;
  const items = tips.map((tip) => {
    const lines = tip.text.split("\n").map((line) => line.trim()).filter((line) => teaching.some((start) => line.startsWith(start)));
    const body = lines.map((line) => (line.length <= chars ? line : `${line.slice(0, chars)} …`)).join("\n");
    return `### ${tip.name}\n(${tip.file}, score ${tip.score}/5)\n${body}`;
  });
  return `<${tag}>\n${items.join("\n\n")}\n</${tag}>`;
}

const headKey = (name: string): string => fold(name.split(":")[0] ?? "");

// A tip name the model gives counts only when it is one it was shown; the stored name is the tip's own spelling.
// Headings are long, and the model rewords the part after the colon from the tip's body: the text before the
// colon still names the tip when exactly one tip has it.
export function knownTip(tips: Tip[], name: string | null): string | null {
  if (name === null) return null;
  const wanted = fold(name);
  const exact = tips.find((tip) => fold(tip.name) === wanted);
  if (exact !== undefined) return exact.name;
  const byKey = tips.filter((tip) => headKey(tip.name) === headKey(name));
  return byKey.length === 1 ? byKey[0]!.name : null;
}
