import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Tip } from "../shared/types.ts";

// Tips from the sales-knowledge folder: read in place, never written here.

export const MIN_TIP_SCORE = 2.5;

const TIP_HEADING = /^### (.+) — (\d+(?:\.\d+)?)\/5(?:\s.*)?$/; // a note after the score ("2.4/5 (below the cut-off)") is allowed
const ANY_HEADING = /^#{1,6} /;
const TAGS_LINE = /^- \*\*Tags:\*\*(.*)$/m;
const DECEPTION = "⚠ deception";
const TAG_SEPARATOR = "·";

// Every `### <name> — <score>/5` item of one file; its text runs to the next heading of any level (a `##` section note is not the item's).
export function parseTips(file: string, markdown: string): Tip[] {
  const tips: Tip[] = [];
  let open: { name: string; score: number; lines: string[] } | null = null;
  const close = (): void => {
    if (open !== null) tips.push({ file, name: open.name, score: open.score, text: open.lines.join("\n").trim() });
    open = null;
  };
  for (const line of markdown.split(/\r?\n/)) {
    const heading = TIP_HEADING.exec(line);
    if (heading !== null) {
      close();
      open = { name: (heading[1] as string).trim(), score: Number(heading[2]), lines: [] };
    } else if (ANY_HEADING.test(line)) {
      close();
    } else {
      open?.lines.push(line);
    }
  }
  close();
  return tips;
}

// The Tags line names `wanted` as one tag, the score reaches the cut-off, nothing is flagged as deception.
function isEligibleFor(tip: Tip, wanted: string): boolean {
  if (tip.score < MIN_TIP_SCORE) return false;
  const tags = TAGS_LINE.exec(tip.text)?.[1] ?? "";
  if (tip.name.includes(DECEPTION) || tags.includes(DECEPTION)) return false;
  return tags.split(TAG_SEPARATOR).some((tag) => tag.trim().toLowerCase() === wanted);
}

// Shown on the phone: tagged `phone`.
export const isEligible = (tip: Tip): boolean => isEligibleFor(tip, "phone");

// Every .md of the folder, file name order then document order. Read on each call, so a new tip shows up with no restart.
export function readTips(folder: string): Tip[] {
  const files = readdirSync(folder).filter((name) => name.endsWith(".md")).sort();
  return files.flatMap((file) => parseTips(file, readFileSync(join(folder, file), "utf8"))).filter(isEligible);
}

const MEETING_TIPS_FILE = "discovery.md";

// What the `brief` job may follow: the meeting tips of discovery.md, whether or not they are also phone tips.
export function readMeetingTips(folder: string): Tip[] {
  return parseTips(MEETING_TIPS_FILE, readFileSync(join(folder, MEETING_TIPS_FILE), "utf8")).filter((tip) => isEligibleFor(tip, "meeting"));
}

const EMAIL_TIPS_FILE = "email-writing.md";

// What the review's email draft follows: the email tips of email-writing.md.
export function readEmailTips(folder: string): Tip[] {
  return parseTips(EMAIL_TIPS_FILE, readFileSync(join(folder, EMAIL_TIPS_FILE), "utf8")).filter((tip) => isEligibleFor(tip, "email"));
}

// --- the result line, written only when the founder taps "write" ---

const FIELD_LINE = /^- \*\*Field:\*\*/;
const RESULTS_ROW = /^\| Results \|/;
const HEADING_UP_TO_3 = /^#{1,3} /;

export type WriteOutcome = "written" | "notFound";

// Replaces the one line `target` matches inside the one section `opens` matches (the section runs to the next line `closes` matches).
// Any other count, of sections or of lines: null, so nothing is written. Line endings and every other byte stay as they were.
function replaceOneLine(markdown: string, opens: (line: string) => boolean, closes: RegExp, target: RegExp, replacement: string): string | null {
  const parts = markdown.split(/(\r?\n)/); // lines at the even indexes, their line endings between
  const lineIndexes = parts.map((_, index) => index).filter((index) => index % 2 === 0);
  const sections = lineIndexes.filter((index) => opens(parts[index] as string));
  if (sections.length !== 1) return null;
  const start = sections[0] as number;
  const end = lineIndexes.find((index) => index > start && closes.test(parts[index] as string)) ?? parts.length;
  const targets = lineIndexes.filter((index) => index > start && index < end && target.test(parts[index] as string));
  if (targets.length !== 1) return null;
  parts[targets[0] as number] = replacement;
  return parts.join("");
}

// Opener test: the `- **Field:**` line of the tip called `tipName` (its item runs to the next heading of any level, as in parseTips).
export function setFieldLine(markdown: string, tipName: string, value: string): string | null {
  const opens = (line: string): boolean => TIP_HEADING.exec(line)?.[1]?.trim() === tipName;
  return replaceOneLine(markdown, opens, ANY_HEADING, FIELD_LINE, `- **Field:** ${value}`);
}

// ICP result: the `| Results |` table row under `### ICP <icp>` (a `: <description>` may follow the name), up to the next heading of level 1-3.
export function setResultsRow(markdown: string, icp: string, value: string): string | null {
  const heading = `### ICP ${icp}`;
  const opens = (line: string): boolean => line.trim() === heading || line.startsWith(`${heading}:`);
  return replaceOneLine(markdown, opens, HEADING_UP_TO_3, RESULTS_ROW, `| Results | ${value} |`);
}

// A missing file has no such heading either: notFound. The file is only rewritten when the line was found.
function rewriteFile(file: string, change: (markdown: string) => string | null): WriteOutcome {
  let markdown: string;
  try {
    markdown = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "notFound";
    throw error;
  }
  const changed = change(markdown);
  if (changed === null) return "notFound";
  writeFileSync(file, changed, "utf8");
  return "written";
}

export const writeFieldLine = (file: string, tipName: string, value: string): WriteOutcome => rewriteFile(file, (markdown) => setFieldLine(markdown, tipName, value));
export const writeResultsRow = (file: string, icp: string, value: string): WriteOutcome => rewriteFile(file, (markdown) => setResultsRow(markdown, icp, value));
