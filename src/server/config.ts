import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

// Every outside choice (vendor, model, binary, folder), so a vendor can be swapped without code.
export interface Config {
  models: { review: string; prep: string; fix: string; worst: string; brief: string; roleplay: string };
  adb: string;
  callSimCarrierId: number; // Android's carrierId of the call SIM (`dumpsys isub`): the only SIM a session may dial from
  whisperCli: string;
  whisperServer: string;
  whisperModel: string;
  speechIn: "edge" | "whisper";
  voice: string;
  knowledge: string;
  icpLibrary: string; // icp-library.md: what I offer per ICP, read by `prep`
  csvColumns: Record<CsvField, string[]>; // field → header names that mean it, matched trimmed + case-insensitive
}

// What import.ts reads from a call-list CSV; which header carries each one is the CSV source's choice.
export const FIRM_FIELDS = [
  "company_name", "city", "metro", "domain", "register_id", "employees", "industry", "about_company", "state", "country", "source_url", "note",
  "ad_title", "ad_since", "ad_source", "news_title", "news_since", "register_change", "register_change_since", "switchboard",
] as const;
export const PERSON_FIELDS = ["contact_no", "name", "salutation", "role", "email", "also_at", "contact_note", "phone_direct", "phone_mobile", "phone_other"] as const;
export const CSV_FIELDS = [...FIRM_FIELDS, ...PERSON_FIELDS] as const;
export type FirmField = (typeof FIRM_FIELDS)[number];
export type PersonField = (typeof PERSON_FIELDS)[number];
export type CsvField = (typeof CSV_FIELDS)[number];

const MODEL_JOBS = ["review", "prep", "fix", "worst", "brief", "roleplay"] as const;
const PATHS = ["adb", "whisperCli", "whisperServer", "whisperModel", "knowledge", "icpLibrary"] as const;
const KEYS = ["models", ...PATHS, "callSimCarrierId", "speechIn", "voice", "csvColumns"];

// Checks shape only; whether a binary or folder exists is reported by the start checks of its user.
// Relative paths resolve against the config file's folder.
export function loadConfig(file: string): Config {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error(`${file}: not a JSON object`);
  const o = raw as Record<string, unknown>;
  const bad = (key: string, why: string) => new Error(`${file}: "${key}" ${why}`);
  const text = (value: unknown, key: string): string => {
    if (typeof value !== "string" || value.trim() === "") throw bad(key, "must be a non-empty string");
    return value;
  };

  for (const key of Object.keys(o)) if (!KEYS.includes(key)) throw bad(key, "is not a known setting");
  for (const key of KEYS) if (!(key in o)) throw bad(key, "is missing");

  const models = o.models;
  if (typeof models !== "object" || models === null || Array.isArray(models)) throw bad("models", "must be an object");
  const m = models as Record<string, unknown>;
  for (const key of Object.keys(m)) if (!(MODEL_JOBS as readonly string[]).includes(key)) throw bad(`models.${key}`, "is not a known job");
  const model = (job: (typeof MODEL_JOBS)[number]) => text(m[job], `models.${job}`);

  if (typeof o.callSimCarrierId !== "number" || !Number.isSafeInteger(o.callSimCarrierId) || o.callSimCarrierId <= 0) {
    throw bad("callSimCarrierId", "must be a positive integer");
  }
  if (o.speechIn !== "edge" && o.speechIn !== "whisper") throw bad("speechIn", 'must be "edge" or "whisper"');
  const root = dirname(resolve(file));
  const path = (key: (typeof PATHS)[number]) => {
    const value = text(o[key], key);
    return isAbsolute(value) ? value : resolve(root, value);
  };

  const columns = o.csvColumns;
  if (typeof columns !== "object" || columns === null || Array.isArray(columns)) throw bad("csvColumns", "must be an object");
  const c = columns as Record<string, unknown>;
  for (const key of Object.keys(c)) if (!(CSV_FIELDS as readonly string[]).includes(key)) throw bad(`csvColumns.${key}`, "is not a known field");
  const seen = new Map<string, string>();
  const csvColumns = {} as Record<CsvField, string[]>;
  for (const field of CSV_FIELDS) {
    const names = c[field];
    if (!Array.isArray(names) || names.length === 0) throw bad(`csvColumns.${field}`, "must be a non-empty list of header names");
    csvColumns[field] = names.map((name: unknown) => {
      const header = text(name, `csvColumns.${field}`).trim().toLowerCase();
      const owner = seen.get(header);
      if (owner !== undefined) throw bad(`csvColumns.${field}`, `header "${header}" is already used by ${owner}`);
      seen.set(header, field);
      return header;
    });
  }

  return {
    csvColumns,
    models: { review: model("review"), prep: model("prep"), fix: model("fix"), worst: model("worst"), brief: model("brief"), roleplay: model("roleplay") },
    adb: path("adb"),
    callSimCarrierId: o.callSimCarrierId,
    whisperCli: path("whisperCli"),
    whisperServer: path("whisperServer"),
    whisperModel: path("whisperModel"),
    speechIn: o.speechIn,
    voice: text(o.voice, "voice"),
    knowledge: path("knowledge"),
    icpLibrary: path("icpLibrary"),
  };
}
