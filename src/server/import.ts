import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";
import { FIRM_FIELDS, PERSON_FIELDS } from "./config.ts";
import type { Config, CsvField, FirmField, PersonField } from "./config.ts";
import { formatCsv, readCsv } from "./csv.ts";
import { parseEmployees } from "./icp.ts";
import type { CompanyRow, ImportResult, NumberKind, NumberRow, PersonRow } from "../shared/types.ts";

type Columns = Config["csvColumns"];
type FirmCells = Record<FirmField, string | null>;
type PersonCells = Record<PersonField, string | null>;
type KeyColumn = "register_id" | "domain" | "name_city";

// One person's columns. slot = the cN of a firm-list header (c1_name …), null on a one-person-per-line file.
interface PersonGroup {
  slot: string | null;
  index: Record<PersonField, number | null>;
}

interface Layout {
  firm: Record<FirmField, number | null>;
  people: PersonGroup[];
}

interface RowNumber {
  e164: string;
  kind: Exclude<NumberKind, "learned">;
}

interface RowPerson {
  cells: PersonCells;
  numbers: RowNumber[];
}

interface Row {
  line: number;
  raw: string[];
  firm: FirmCells;
  registerId: string | null;
  domain: string | null;
  nameCity: string | null;
  switchboards: RowNumber[];
  people: RowPerson[];
  numbers: RowNumber[]; // every usable number on the line, switchboard and people
}

// Everything a run counts; companies, not rows: a company with three people on three lines is one.
interface Run {
  nextOrder: number;
  addedIds: Set<number>;
  updatedIds: Set<number>;
  keptBlockedIds: Set<number>;
  rejected: Row[];
  result: ImportResult;
}

// [company column, CSV field]: the plain text fields a row may update.
const TEXT_COLUMNS = [
  ["name", "company_name"],
  ["city", "city"],
  ["metro", "metro"],
  ["employees", "employees"],
  ["industry", "industry"],
  ["about_company", "about_company"],
  ["state", "state"],
  ["country", "country"],
  ["source_url", "source_url"],
  ["note", "note"],
  ["ad_title", "ad_title"],
  ["ad_since", "ad_since"],
  ["ad_source", "ad_source"],
  ["news_title", "news_title"],
  ["news_since", "news_since"],
  ["register_change", "register_change"],
  ["register_change_since", "register_change_since"],
] as const;

const KEY_COLUMNS: KeyColumn[] = ["register_id", "domain", "name_city"];

const PERSON_PHONES = [
  ["phone_direct", "direct"],
  ["phone_mobile", "mobile"],
  ["phone_other", "other"],
] as const;

// The lead-list tool's firm list holds up to four people per line as c1_name, c1_phone_direct … c4_…; the rest is a person field's header.
const SLOT_HEADER = /^c(\d+)_(.+)$/;
// Inside a cN_ group the firm's note header means the person's note: the lead-list tool renames it contact_note only on the dialer list.
const SLOT_ALIASES: Partial<Record<PersonField, FirmField>> = { contact_note: "note" };

const NO_NUMBER = "no usable phone number";

const PREMIUM_PREFIXES = ["+49900", "+49137"];

function many<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}

function one<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | undefined {
  const row: Record<string, SQLOutputValue> | undefined = db.prepare(sql).get(...params);
  return row as unknown as T | undefined;
}

// A lead-list export prefixes a cell that starts with = + - @ with a single ' (spreadsheet formula guard).
function cleanCell(raw: string): string | null {
  const text = raw.trim().replace(/^'(?=[=+\-@])/, "");
  return text === "" ? null : text;
}

function cellAt(cells: string[], column: number | null): string | null {
  return column === null ? null : cleanCell(cells[column] ?? "");
}

export function normalizePhone(value: string): { e164: string } | { reason: string } {
  let digits = value.replace(/[\s\-/().]/g, "");
  if (digits.startsWith("00")) digits = `+${digits.slice(2)}`;
  else if (digits.startsWith("0")) digits = `+49${digits.slice(1)}`;
  // "+49 (0)30": the trunk 0 is written out, and no German area code starts with 0.
  if (digits.startsWith("+490")) digits = `+49${digits.slice(4)}`;
  if (!/^\+\d{7,15}$/.test(digits)) return { reason: "not a phone number" };
  if (PREMIUM_PREFIXES.some((prefix) => digits.startsWith(prefix))) return { reason: "premium-rate number" };
  return { e164: digits };
}

function normalizeDomain(value: string | null): string | null {
  if (value === null) return null;
  const host = value.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0];
  return host === "" ? null : host;
}

function squash(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ");
}

function emptyPersonIndex(): Record<PersonField, number | null> {
  return Object.fromEntries(PERSON_FIELDS.map((field) => [field, null])) as Record<PersonField, number | null>;
}

function findLayout(header: string[], columns: Columns): Layout {
  const names = header.map((cell) => cell.trim().toLowerCase());
  const position = (field: CsvField): number | null => {
    const found = names.findIndex((name) => columns[field].includes(name));
    return found === -1 ? null : found;
  };

  const firm = Object.fromEntries(FIRM_FIELDS.map((field) => [field, position(field)])) as Record<FirmField, number | null>;
  const plain = Object.fromEntries(PERSON_FIELDS.map((field) => [field, position(field)])) as Record<PersonField, number | null>;

  const slots = new Map<string, Record<PersonField, number | null>>();
  names.forEach((name, column) => {
    const match = SLOT_HEADER.exec(name);
    if (match === null) return;
    const means = (candidate: PersonField) => {
      const alias = SLOT_ALIASES[candidate];
      return columns[candidate].includes(match[2]) || (alias !== undefined && columns[alias].includes(match[2]));
    };
    const field = PERSON_FIELDS.find(means);
    if (field === undefined) return;
    const index = slots.get(match[1]) ?? emptyPersonIndex();
    slots.set(match[1], index);
    index[field] ??= column;
  });

  const people: PersonGroup[] = [];
  if (PERSON_FIELDS.some((field) => plain[field] !== null)) people.push({ slot: null, index: plain });
  for (const [slot, index] of [...slots].sort(([a], [b]) => Number(a) - Number(b))) people.push({ slot, index });
  return { firm, people };
}

function missingColumns(layout: Layout): CsvField[] {
  const personFound = (field: PersonField) =>
    layout.people.some((group) => group.index[field] !== null || (field === "contact_no" && group.slot !== null));
  return [...FIRM_FIELDS.filter((field) => layout.firm[field] === null), ...PERSON_FIELDS.filter((field) => !personFound(field))];
}

function refuseWithoutPhoneColumn(layout: Layout, columns: Columns): void {
  if (layout.firm.switchboard !== null) return;
  if (layout.people.some((group) => PERSON_PHONES.some(([field]) => group.index[field] !== null))) return;
  const wanted = ["switchboard", ...PERSON_PHONES.map(([field]) => field)] as const;
  const named = wanted.map((field) => `${field} ("${columns[field].join('" / "')}")`).join(", ");
  throw new Error(`the header has no phone column; it needs at least one of ${named}`);
}

function parseRow(line: number, raw: string[], layout: Layout, result: ImportResult): Row {
  const numbers: RowNumber[] = [];
  // A number already on the line (the switchboard, or another person's) is kept once, where it came first.
  const take = (value: string | null, kind: RowNumber["kind"]): RowNumber[] => {
    if (value === null) return [];
    const phone = normalizePhone(value);
    if ("reason" in phone) {
      result.droppedNumbers.push({ line, value, reason: phone.reason });
      return [];
    }
    if (numbers.some((number) => number.e164 === phone.e164)) return [];
    const number = { e164: phone.e164, kind };
    numbers.push(number);
    return [number];
  };

  const firm = Object.fromEntries(FIRM_FIELDS.map((field) => [field, cellAt(raw, layout.firm[field])])) as FirmCells;
  const switchboards = take(firm.switchboard, "switchboard");

  const people: RowPerson[] = [];
  for (const group of layout.people) {
    const cells = Object.fromEntries(PERSON_FIELDS.map((field) => [field, cellAt(raw, group.index[field])])) as PersonCells;
    cells.contact_no ??= group.slot;
    const own = PERSON_PHONES.flatMap(([field, kind]) => take(cells[field], kind));
    if (cells.name !== null || own.length > 0) people.push({ cells, numbers: own });
  }

  const name = firm.company_name;
  const city = firm.city;
  return {
    line,
    raw,
    firm,
    registerId: firm.register_id,
    domain: normalizeDomain(firm.domain),
    nameCity: name !== null && city !== null ? `${squash(name)}|${squash(city)}` : null,
    switchboards,
    people,
    numbers,
  };
}

// Register ID, then domain, then name + city, then any stored number; the first acceptable hit wins.
// A hit holding a different register ID is no hit: two firms never merge across register IDs.
function findCompany(db: DatabaseSync, row: Row): { company: CompanyRow; via: "register_id" | "domain" | "name_city" | "phone" } | undefined {
  const acceptable = (company: CompanyRow) => row.registerId === null || company.register_id === null || company.register_id === row.registerId;
  const tiers: ["register_id" | "domain" | "name_city" | "phone", CompanyRow[]][] = [
    ["register_id", row.registerId === null ? [] : many<CompanyRow>(db, "SELECT * FROM company WHERE register_id = ?", row.registerId)],
    ["domain", row.domain === null ? [] : many<CompanyRow>(db, "SELECT * FROM company WHERE domain = ?", row.domain)],
    ["name_city", row.nameCity === null ? [] : many<CompanyRow>(db, "SELECT * FROM company WHERE name_city = ?", row.nameCity)],
    ["phone", row.numbers.flatMap((number) => many<CompanyRow>(db, "SELECT c.* FROM company c JOIN number n ON n.company_id = c.id WHERE n.e164 = ? ORDER BY c.id", number.e164))],
  ];
  for (const [via, candidates] of tiers) {
    const company = candidates.find(acceptable);
    if (company !== undefined) return { company, via };
  }
  return undefined;
}

// Keys are unique; one held by another company (two firms on one website) stays unset rather than failing the file.
function keyIsFree(db: DatabaseSync, column: KeyColumn, value: string, exceptCompanyId: number | null): boolean {
  return one(db, `SELECT 1 AS taken FROM company WHERE ${column} = ? AND id IS NOT ?`, value, exceptCompanyId) === undefined;
}

function rowKey(row: Row, column: KeyColumn): string | null {
  return { register_id: row.registerId, domain: row.domain, name_city: row.nameCity }[column];
}

// The size columns follow the employees cell: written when it holds text, untouched when it is empty.
function sizeOf(row: Row): { min: number | null; max: number | null } | null {
  return row.firm.employees === null ? null : parseEmployees(row.firm.employees);
}

function insertCompany(db: DatabaseSync, run: Run, row: Row): number {
  const keys = KEY_COLUMNS.map((column) => {
    const value = rowKey(row, column);
    return value !== null && keyIsFree(db, column, value, null) ? value : null;
  });
  const size = sizeOf(row);
  const columns = [...KEY_COLUMNS, ...TEXT_COLUMNS.map(([column]) => column), "employees_min", "employees_max", "import_order"];
  const values = [...keys, ...TEXT_COLUMNS.map(([, field]) => row.firm[field]), size?.min ?? null, size?.max ?? null, run.nextOrder];
  run.nextOrder += 1;
  const inserted = one<{ id: number }>(db, `INSERT INTO company (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) RETURNING id`, ...values);
  if (inserted === undefined) throw new Error("company insert returned no id");
  return inserted.id;
}

// A cell the row leaves empty keeps the stored value; keys only fill a gap, never replace.
function updateCompany(db: DatabaseSync, company: CompanyRow, row: Row): void {
  const size = sizeOf(row);
  const sets = TEXT_COLUMNS.map(([column]) => `${column} = COALESCE(?, ${column})`);
  const values: SQLInputValue[] = TEXT_COLUMNS.map(([, field]) => row.firm[field]);
  if (size !== null) {
    sets.push("employees_min = ?", "employees_max = ?");
    values.push(size.min, size.max);
  }
  db.prepare(`UPDATE company SET ${sets.join(", ")} WHERE id = ?`).run(...values, company.id);
  for (const column of KEY_COLUMNS) {
    const value = rowKey(row, column);
    if (company[column] === null && value !== null && keyIsFree(db, column, value, company.id)) {
      db.prepare(`UPDATE company SET ${column} = ? WHERE id = ?`).run(value, company.id);
    }
  }
}

function upsertPerson(db: DatabaseSync, companyId: number, cells: PersonCells): number | null {
  const name = cells.name;
  if (name === null) return null;
  const known = many<PersonRow>(db, "SELECT * FROM person WHERE company_id = ?", companyId);
  const person =
    (cells.contact_no === null ? undefined : known.find((candidate) => candidate.contact_no === cells.contact_no)) ??
    known.find((candidate) => squash(candidate.name) === squash(name));
  if (person === undefined) {
    const inserted = one<{ id: number }>(
      db,
      "INSERT INTO person (company_id, name, salutation, role, email, contact_no, also_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      companyId, name, cells.salutation, cells.role, cells.email, cells.contact_no, cells.also_at, cells.contact_note,
    );
    if (inserted === undefined) throw new Error("person insert returned no id");
    return inserted.id;
  }
  db.prepare(
    "UPDATE person SET name = ?, salutation = COALESCE(?, salutation), role = COALESCE(?, role), email = COALESCE(?, email), contact_no = COALESCE(contact_no, ?), also_at = COALESCE(?, also_at), note = COALESCE(?, note) WHERE id = ?",
  ).run(name, cells.salutation, cells.role, cells.email, cells.contact_no, cells.also_at, cells.contact_note, person.id);
  return person.id;
}

// Never touches no_answers, archived or dead of a stored number; a known number only gains its person.
function upsertNumber(db: DatabaseSync, companyId: number, personId: number | null, number: RowNumber): void {
  const stored = one<NumberRow>(db, "SELECT * FROM number WHERE company_id = ? AND e164 = ?", companyId, number.e164);
  if (stored === undefined) {
    db.prepare("INSERT INTO number (company_id, person_id, e164, kind) VALUES (?, ?, ?, ?)").run(companyId, personId, number.e164, number.kind);
  } else if (stored.person_id === null && personId !== null) {
    db.prepare("UPDATE number SET person_id = ? WHERE id = ?").run(personId, stored.id);
  }
}

function importRow(db: DatabaseSync, run: Run, row: Row): void {
  if (row.numbers.length === 0) {
    run.rejected.push(row);
    run.result.rejected.push({ line: row.line, reason: NO_NUMBER });
    return;
  }

  const hit = findCompany(db, row);
  let companyId: number;
  if (hit === undefined) {
    companyId = insertCompany(db, run, row);
    run.addedIds.add(companyId);
  } else {
    const { company, via } = hit;
    const rowName = row.firm.company_name;
    if ((via === "domain" || via === "phone") && rowName !== null && company.name !== null && squash(company.name) !== squash(rowName)) {
      run.result.merged.push({ line: row.line, into: company.name });
    }
    if (company.blocked_at !== null) run.keptBlockedIds.add(company.id);
    if (!run.addedIds.has(company.id)) run.updatedIds.add(company.id);
    updateCompany(db, company, row);
    companyId = company.id;
  }

  for (const number of row.switchboards) upsertNumber(db, companyId, null, number);
  for (const person of row.people) {
    const personId = upsertPerson(db, companyId, person.cells);
    for (const number of person.numbers) upsertNumber(db, companyId, personId, number);
  }
}

// The rejected lines as they came, under the file's own header, so the file re-imports once a number is added.
function writeRejected(dir: string, header: string[], rows: Row[]): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rejected-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`);
  const lines = rows.map((row) => [...header.map((_, column) => row.raw[column] ?? ""), ...row.raw.slice(header.length), NO_NUMBER]);
  writeFileSync(file, formatCsv([[...header, "reject_reason"], ...lines]), { flag: "wx" });
  return file;
}

// Refusals (an unclosed quote, no phone column) throw; the whole file is one transaction, so nothing is written then.
// The rejected file is written before the commit: if it cannot be saved, nothing is imported.
export function importCsv(db: DatabaseSync, text: string, columns: Columns, rejectedDir: string): ImportResult {
  const [header, ...records] = readCsv(text);
  const headerCells = header === undefined ? [] : header.cells;
  const layout = findLayout(headerCells, columns);
  refuseWithoutPhoneColumn(layout, columns);

  const result: ImportResult = {
    added: 0,
    updated: 0,
    keptBlocked: 0,
    merged: [],
    rejected: [],
    rejectedFile: null,
    missingColumns: missingColumns(layout),
    droppedNumbers: [],
  };

  db.exec("BEGIN");
  try {
    const top = one<{ top: number }>(db, "SELECT COALESCE(MAX(import_order), 0) AS top FROM company");
    if (top === undefined) throw new Error("import_order query returned no row");
    const run: Run = { nextOrder: top.top + 1, addedIds: new Set(), updatedIds: new Set(), keptBlockedIds: new Set(), rejected: [], result };
    for (const record of records) {
      if (record.cells.every((cell) => cell.trim() === "")) continue;
      importRow(db, run, parseRow(record.line, record.cells, layout, result));
    }
    result.added = run.addedIds.size;
    result.updated = run.updatedIds.size;
    result.keptBlocked = run.keptBlockedIds.size;
    if (run.rejected.length > 0) result.rejectedFile = writeRejected(rejectedDir, headerCells, run.rejected);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return result;
}
