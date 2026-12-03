import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { CompanyRow, NumberRow, PersonRow } from "../shared/types.ts";
import { CSV_FIELDS, loadConfig } from "./config.ts";
import { formatCsv, parseCsv } from "./csv.ts";
import type { Config } from "./config.ts";
import { openDb } from "./db.ts";
import { importCsv } from "./import.ts";

// Built from the repo's own config, never a hand copy.
const COLUMNS = loadConfig(join(import.meta.dirname, "..", "..", "powerhour.config.json")).csvColumns;
const HEADER: string[] = [...CSV_FIELDS];
const TEMP = mkdtempSync(join(tmpdir(), "powerhour-import-test-"));
after(() => rmSync(TEMP, { recursive: true, force: true }));
const REJECTED = mkdtempSync(join(TEMP, "rejected-"));

function quote(cell: string): string {
  return /[;"\n\r]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell;
}

function csvText(header: string[], rows: Record<string, string>[]): string {
  const lines = [header, ...rows.map((row) => header.map((name) => row[name] ?? ""))];
  return `${lines.map((cells) => cells.map(quote).join(";")).join("\n")}\n`;
}

function load(database: DatabaseSync, rows: Record<string, string>[], header = HEADER, columns: Config["csvColumns"] = COLUMNS) {
  return importCsv(database, csvText(header, rows), columns, REJECTED);
}

function all<T>(database: DatabaseSync, sql: string): T[] {
  return database.prepare(sql).all() as unknown as T[];
}
const companies = (database: DatabaseSync) => all<CompanyRow>(database, "SELECT * FROM company ORDER BY id");
const numbers = (database: DatabaseSync) => all<NumberRow>(database, "SELECT * FROM number ORDER BY id");
const people = (database: DatabaseSync) => all<PersonRow>(database, "SELECT * FROM person ORDER BY id");

const ALPHA = { company_name: "Alpha GmbH", city: "Chemnitz", register_id: "HRB1", domain: "alpha.de", switchboard: "030 23125456" };

function block(database: DatabaseSync): void {
  database.exec("UPDATE company SET blocked_at = '2026-11-01T10:00:00Z', blocked_reason = 'do not call'");
}

describe("importCsv: matching a row to a stored company", () => {
  it("matches by register_id alone and fills the keys the stored row lacks", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", city: "Chemnitz", register_id: "HRB1", switchboard: "030 23125456" }]);
    const second = load(database, [{ register_id: "HRB1", domain: "alpha.de", switchboard: "030 23125999" }]);
    assert.equal(second.added, 0);
    assert.equal(second.updated, 1);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].domain, "alpha.de");
    assert.equal(companies(database)[0].name, "Alpha GmbH");
    assert.equal(numbers(database).length, 2);
  });

  it("matches by domain alone (written as a URL) and fills the register_id", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", city: "Chemnitz", domain: "alpha.de", switchboard: "030 23125456" }]);
    const second = load(database, [{ domain: "https://www.Alpha.de/kontakt", register_id: "HRB1", switchboard: "030 23125999" }]);
    assert.equal(second.added, 0);
    assert.equal(second.updated, 1);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].register_id, "HRB1");
  });

  it("matches by name + city alone, ignoring case and spacing, and fills the domain", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", city: "Chemnitz", switchboard: "030 23125456" }]);
    const second = load(database, [{ company_name: " ALPHA  gmbh ", city: "chemnitz", domain: "alpha.de", switchboard: "030 23125999" }]);
    assert.equal(second.added, 0);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].domain, "alpha.de");
  });

  it("matches by a stored phone number alone and fills the register_id", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", switchboard: "030 23125456" }]);
    const second = load(database, [{ register_id: "HRB1", switchboard: "+493023125456" }]);
    assert.equal(second.added, 0);
    assert.equal(second.updated, 1);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].register_id, "HRB1");
  });

  it("does not match on a name without a city: it falls through to the phone number", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", city: "Chemnitz", switchboard: "030 23125456" }]);
    const other = load(database, [{ company_name: "Alpha GmbH", switchboard: "030 23125999" }]);
    assert.equal(other.added, 1);
    assert.equal(companies(database).length, 2);
    const samePhone = load(database, [{ company_name: "Alpha GmbH", switchboard: "030 23125456" }]);
    assert.equal(samePhone.added, 0);
    assert.equal(companies(database).length, 2);
    assert.equal(numbers(database).filter((number) => number.company_id === companies(database)[0].id).length, 1);
  });

  it("makes a new company when the register_id differs from the hit's, and lists no merge", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    const second = load(database, [{ ...ALPHA, company_name: "Beta GmbH", register_id: "HRB2" }]);
    assert.equal(second.added, 1);
    assert.deepEqual(second.merged, []);
    const [alpha, beta] = companies(database);
    assert.equal(alpha.domain, "alpha.de");
    assert.equal(beta.register_id, "HRB2");
    assert.equal(beta.domain, null); // the website is already held by the first firm
  });

  it("lists a domain match whose company name differs under merged, with the line and the stored name", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    const second = load(database, [{ company_name: "Alpha Elektro", domain: "alpha.de", switchboard: "030 23125999" }]);
    assert.equal(second.updated, 1);
    assert.deepEqual(second.merged, [{ line: 2, into: "Alpha GmbH" }]);
  });

  it("lists a phone match whose name differs under merged, e.g. two firms on one switchboard", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    const second = load(database, [{ company_name: "Beta GmbH", switchboard: "030 23125456" }]);
    assert.equal(second.added, 0);
    assert.deepEqual(second.merged, [{ line: 2, into: "Alpha GmbH" }]);
    assert.equal(companies(database).length, 1);
  });

  it("does not list a phone match whose name is the same or whose row has no name", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    const second = load(database, [{ company_name: "alpha gmbh", switchboard: "030 23125456" }, { switchboard: "030 23125456" }]);
    assert.deepEqual(second.merged, []);
  });

  it("does not list a phone match onto a nameless stored company: the name fills the gap", () => {
    const database = openDb(":memory:");
    load(database, [{ switchboard: "030 23125456" }]);
    const second = load(database, [{ company_name: "Alpha GmbH", switchboard: "030 23125456" }]);
    assert.deepEqual(second.merged, []);
    assert.equal(companies(database)[0].name, "Alpha GmbH");
  });

  it("does not list a domain match whose name is the same", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    const second = load(database, [{ company_name: "alpha gmbh", domain: "alpha.de", switchboard: "030 23125999" }]);
    assert.deepEqual(second.merged, []);
  });
});

describe("importCsv: a blocked company stays blocked", () => {
  it("keeps a company blocked when it is re-sent with only its domain, and counts it", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    block(database);
    const second = load(database, [{ domain: "alpha.de", switchboard: "030 23125999" }]);
    assert.equal(second.keptBlocked, 1);
    assert.equal(second.added, 0);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].blocked_at, "2026-11-01T10:00:00Z");
  });

  it("keeps a company blocked when it is re-sent with only its switchboard number, and counts it", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    block(database);
    const second = load(database, [{ switchboard: "030 23125456" }]);
    assert.equal(second.keptBlocked, 1);
    assert.equal(companies(database).length, 1);
    assert.equal(companies(database)[0].blocked_reason, "do not call");
  });

  it("counts a blocked company once however many of its rows are re-sent", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA]);
    block(database);
    const second = load(database, [
      { ...ALPHA, name: "Anna", contact_no: "1" },
      { ...ALPHA, name: "Bernd", contact_no: "2" },
    ]);
    assert.equal(second.keptBlocked, 1);
    assert.equal(second.updated, 1);
  });

  it("never clears blocked_at, archived, no_answers, came_back or dead on a re-import", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, name: "Anna", contact_no: "1", phone_direct: "030 23125555" }]);
    block(database);
    database.exec("UPDATE number SET no_answers = 4, archived = 'soft', archived_at = '2026-10-01T00:00:00Z', came_back = 1, dead = 1");
    const before = { companies: companies(database), numbers: numbers(database) };
    load(database, [{ ...ALPHA, name: "Anna", contact_no: "1", phone_direct: "030 23125555" }]);
    assert.deepEqual(numbers(database), before.numbers);
    assert.equal(companies(database)[0].blocked_at, before.companies[0].blocked_at);
    assert.equal(companies(database)[0].blocked_reason, before.companies[0].blocked_reason);
  });
});

describe("importCsv: updating a stored company", () => {
  it("keeps the stored value when a cell is empty and replaces it when the row carries one", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, employees: "10-49", note: "first" }]);
    load(database, [{ ...ALPHA, employees: "", note: "" }]);
    assert.equal(companies(database)[0].employees, "10-49");
    assert.equal(companies(database)[0].note, "first");
    load(database, [{ ...ALPHA, employees: "50-99" }]);
    assert.equal(companies(database)[0].employees, "50-99");
    assert.equal(companies(database)[0].note, "first");
  });

  it("takes a newer ad_since from a re-import", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, ad_since: "2026-01-10" }]);
    load(database, [{ ...ALPHA, ad_since: "2026-11-20" }]);
    assert.equal(companies(database)[0].ad_since, "2026-11-20");
  });

  it("imports the same file twice: the second run is all updated and nothing is duplicated", () => {
    const database = openDb(":memory:");
    const rows = [
      { ...ALPHA, name: "Anna", contact_no: "1", phone_direct: "030 23125555" },
      { ...ALPHA, name: "Bernd", contact_no: "2", phone_mobile: "0171 3920012" },
      { company_name: "Beta GmbH", city: "Dresden", switchboard: "040 66969123" },
    ];
    const first = load(database, rows);
    assert.deepEqual([first.added, first.updated], [2, 0]);
    const snapshot = { companies: companies(database).length, people: people(database).length, numbers: numbers(database).length };
    const second = load(database, rows);
    assert.deepEqual([second.added, second.updated], [0, 2]);
    assert.deepEqual({ companies: companies(database).length, people: people(database).length, numbers: numbers(database).length }, snapshot);
  });

  it("numbers new companies in file order after the stored ones", () => {
    const database = openDb(":memory:");
    load(database, [ALPHA, { company_name: "Beta GmbH", switchboard: "040 66969123" }]);
    load(database, [{ company_name: "Gamma GmbH", switchboard: "0221 4710123" }]);
    assert.deepEqual(companies(database).map((company) => company.import_order), [1, 2, 3]);
  });

  it("imports a file with no ICP at all: the firm is stored with no ICP column and no ICP row is made", () => {
    const database = openDb(":memory:");
    const result = importCsv(database, csvText(HEADER, [ALPHA]), COLUMNS, REJECTED);
    assert.equal(result.added, 1);
    assert.equal("icp" in companies(database)[0], false);
    assert.equal((database.prepare("SELECT count(*) AS n FROM icp").get() as { n: number }).n, 0);
  });

  it("stores industry, state and country, and keeps the stored value when a re-import leaves the cell empty", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, industry: "Metallbau", state: "Sachsen", country: "Deutschland" }]);
    load(database, [{ ...ALPHA, industry: "", state: "Thüringen", country: "" }]);
    const [alpha] = companies(database);
    assert.deepEqual([alpha.industry, alpha.state, alpha.country], ["Metallbau", "Thüringen", "Deutschland"]);
  });

  it("stores the big city beside the town, and a later file fills it into a firm imported without one", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, city: "Wurzen" }], HEADER.filter((name) => name !== "metro"));
    assert.equal(companies(database)[0].metro, null);
    load(database, [{ ...ALPHA, city: "Wurzen", metro: "Leipzig" }]);
    load(database, [{ ...ALPHA, city: "Wurzen", metro: "" }]);
    const [alpha] = companies(database);
    assert.deepEqual([alpha.city, alpha.metro], ["Wurzen", "Leipzig"]);
  });
});

describe("importCsv: the size columns", () => {
  const sizeOf = (database: DatabaseSync) => companies(database).map((company) => [company.employees, company.employees_min, company.employees_max]);

  it("parses the employees cell into min and max and keeps the text as written, an estimate's ~ included", () => {
    const database = openDb(":memory:");
    load(database, [
      { ...ALPHA, employees: "~50-99" },
      { company_name: "Beta GmbH", switchboard: "040 66969123", employees: "1.200" },
      { company_name: "Gamma GmbH", switchboard: "0221 4710123", employees: "unbekannt" },
      { company_name: "Delta GmbH", switchboard: "0221 4710654" },
    ]);
    assert.deepEqual(sizeOf(database), [["~50-99", 50, 99], ["1.200", 1200, 1200], ["unbekannt", null, null], [null, null, null]]);
  });

  it("keeps min and max when a re-import leaves the employees cell empty, and replaces both when the cell has a new value", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, employees: "10-49" }]);
    load(database, [{ ...ALPHA, employees: "" }]);
    assert.deepEqual(sizeOf(database), [["10-49", 10, 49]]);
    load(database, [{ ...ALPHA, employees: "160" }]);
    assert.deepEqual(sizeOf(database), [["160", 160, 160]]);
  });

  it("imports a v24 file whose header lacks industry, state and country, and names the three under missingColumns", () => {
    const database = openDb(":memory:");
    const header = HEADER.filter((name) => !["industry", "state", "country"].includes(name));
    const result = load(database, [{ ...ALPHA, employees: "50", industry: "ignored" }], header);
    assert.deepEqual(result.missingColumns, ["industry", "state", "country"]);
    assert.equal(result.added, 1);
    assert.equal(companies(database)[0].industry, null);
  });
});

describe("importCsv: people", () => {
  it("matches a person on re-import by contact_no, even when the name changed", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, name: "Anna Beispiel", contact_no: "1", role: "Inhaberin" }]);
    load(database, [{ ...ALPHA, name: "Anna Muster", contact_no: "1", email: "anna@example.org" }]);
    assert.equal(people(database).length, 1);
    assert.equal(people(database)[0].name, "Anna Muster");
    assert.equal(people(database)[0].role, "Inhaberin");
    assert.equal(people(database)[0].email, "anna@example.org");
  });

  it("matches a person without contact_no by name, ignoring case, in the same company only", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, name: "Anna Beispiel" }]);
    load(database, [{ ...ALPHA, name: "ANNA BEISPIEL", role: "Inhaberin" }]);
    assert.equal(people(database).length, 1);
    load(database, [{ company_name: "Beta GmbH", switchboard: "040 66969123", name: "Anna Beispiel" }]);
    assert.equal(people(database).length, 2);
  });

  it("puts a direct number on its person and the switchboard on the company", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, name: "Anna", phone_direct: "030 23125555" }]);
    const byKind = Object.fromEntries(numbers(database).map((number) => [number.kind, number.person_id]));
    assert.equal(byKind.switchboard, null);
    assert.equal(byKind.direct, people(database)[0].id);
  });

  it("keeps a row without a name on the company: its numbers have no person, the kinds stay", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", phone_direct: "0171 3920012", phone_mobile: "0171 3920021" }]);
    assert.equal(people(database).length, 0);
    assert.deepEqual(numbers(database).map((number) => [number.kind, number.person_id]), [["direct", null], ["mobile", null]]);
  });

  it("gives a known number its person when a later row names one", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", register_id: "HRB1", phone_direct: "0171 3920012" }]);
    load(database, [{ register_id: "HRB1", name: "Anna", phone_direct: "0171 3920012" }]);
    assert.equal(numbers(database).length, 1);
    assert.equal(numbers(database)[0].person_id, people(database)[0].id);
  });
});

describe("importCsv: cells", () => {
  it("strips one leading ' before = + - @ and keeps every other leading '", () => {
    const database = openDb(":memory:");
    const cases: [string, string][] = [["'=a", "=a"], ["'+b", "+b"], ["'-c", "-c"], ["'@d", "@d"], ["'abc", "'abc"], ["''=e", "''=e"]];
    const rows = cases.map(([cell], position) => ({ company_name: `Firma ${position}`, switchboard: `030 2312545${position}`, note: cell }));
    load(database, rows);
    assert.deepEqual(companies(database).map((company) => company.note), cases.map(([, expected]) => expected));
  });

  it("strips the ' from a phone cell too", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", switchboard: "'+493023125456" }]);
    assert.equal(numbers(database)[0].e164, "+493023125456");
  });
});

describe("importCsv: phone numbers", () => {
  it("normalises German forms to E.164", () => {
    const database = openDb(":memory:");
    const cases: [string, string][] = [
      ["030 23125456", "+493023125456"],
      ["0049 30/23125-457", "+493023125457"],
      ["+49 (30) 23125458", "+493023125458"],
      ["+49 (0)30 23125459", "+493023125459"],
      ["030.23125460", "+493023125460"],
      ["+43 0 0000000", "+4300000000"],
    ];
    load(database, cases.map(([input], position) => ({ company_name: `Firma ${position}`, switchboard: input })));
    assert.deepEqual(numbers(database).map((number) => number.e164), cases.map(([, expected]) => expected));
  });

  it("lists 12 and abc under droppedNumbers and still imports the row on its other number", () => {
    const database = openDb(":memory:");
    const result = load(database, [{ company_name: "Alpha GmbH", switchboard: "030 23125456", phone_direct: "12", phone_mobile: "abc" }]);
    assert.deepEqual(result.droppedNumbers, [
      { line: 2, value: "12", reason: "not a phone number" },
      { line: 2, value: "abc", reason: "not a phone number" },
    ]);
    assert.equal(result.added, 1);
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(numbers(database).map((number) => number.e164), ["+493023125456"]);
  });

  it("never stores 0900 or 0137 numbers, in any spelling, and lists them", () => {
    const database = openDb(":memory:");
    const result = load(database, [
      { company_name: "Alpha GmbH", switchboard: "030 23125456", phone_direct: "0900 1234567", phone_mobile: "0137 123456" },
      { company_name: "Beta GmbH", switchboard: "040 66969123", phone_direct: "+49 900 1234567", phone_mobile: "0049137123457" },
    ]);
    assert.deepEqual(numbers(database).map((number) => number.e164), ["+493023125456", "+494066969123"]);
    assert.deepEqual(result.droppedNumbers.map((dropped) => [dropped.line, dropped.reason]), [
      [2, "premium-rate number"],
      [2, "premium-rate number"],
      [3, "premium-rate number"],
      [3, "premium-rate number"],
    ]);
  });

  it("refuses a number with 6 digits and one with 16, accepts 7 and 15", () => {
    const database = openDb(":memory:");
    const result = load(database, [
      { company_name: "Six", switchboard: "+123456" },
      { company_name: "Seven", switchboard: "+1234567" },
      { company_name: "Fifteen", switchboard: "+123456789012345" },
      { company_name: "Sixteen", switchboard: "+1234567890123456" },
    ]);
    assert.deepEqual(companies(database).map((company) => company.name), ["Seven", "Fifteen"]);
    assert.deepEqual(result.rejected.map((error) => error.line), [2, 5]);
  });
});

describe("importCsv: a row needs only one usable phone number", () => {
  it("imports a row that carries nothing but a phone number, as a nameless company", () => {
    const database = openDb(":memory:");
    const result = load(database, [{ switchboard: "030 23125456" }]);
    assert.equal(result.added, 1);
    assert.deepEqual(result.rejected, []);
    const company = companies(database)[0];
    assert.equal(company.name, null);
    assert.equal(company.city, null);
    assert.equal(numbers(database).length, 1);
    assert.equal(numbers(database)[0].company_id, company.id);
  });

  it("rejects a row with no usable number, names its line, and imports the others", () => {
    const database = openDb(":memory:");
    const result = load(database, [
      { company_name: "Good One", switchboard: "030 23125456" },
      { company_name: "Bad Number", phone_direct: "12" },
      { company_name: "No Number At All" },
      { company_name: "Good Two", switchboard: "040 66969123" },
    ]);
    assert.deepEqual(result.rejected, [
      { line: 3, reason: "no usable phone number" },
      { line: 4, reason: "no usable phone number" },
    ]);
    assert.equal(result.added, 2);
    assert.deepEqual(companies(database).map((company) => company.name), ["Good One", "Good Two"]);
  });

  it("saves the rejected rows as they came under the file's header + reject_reason, and the file re-imports", () => {
    const database = openDb(":memory:");
    const dir = mkdtempSync(join(TEMP, "rejected-"));
    const result = importCsv(database, csvText(HEADER, [ALPHA, { company_name: "No Number", city: "Zwickau", name: "Dieter", note: "=SUM(A1)" }]), COLUMNS, dir);
    assert.ok(result.rejectedFile !== null);
    assert.deepEqual(readdirSync(dir).map((name) => join(dir, name)), [result.rejectedFile]);
    const rows = parseCsv(readFileSync(result.rejectedFile, "utf8"));
    assert.deepEqual(rows[0], [...HEADER, "reject_reason"]);
    const saved = Object.fromEntries(rows[0].map((name, column) => [name, rows[1][column]]));
    assert.deepEqual([saved.company_name, saved.city, saved.name, saved.note, saved.reject_reason], ["No Number", "Zwickau", "Dieter", "'=SUM(A1)", "no usable phone number"]);
    assert.equal(rows.length, 2);

    // The founder adds a number to the saved line and imports the file again; reject_reason is ignored.
    const again = importCsv(database, formatCsv([rows[0], rows[0].map((name) => (name === "switchboard" ? "089 99998123" : saved[name]))]), COLUMNS, dir);
    assert.deepEqual([again.added, again.rejected.length, again.rejectedFile], [1, 0, null]);
    assert.equal(companies(database)[1].note, "=SUM(A1)");
  });

  it("writes no rejected file when every row imports", () => {
    const dir = mkdtempSync(join(TEMP, "rejected-"));
    const result = importCsv(openDb(":memory:"), csvText(HEADER, [ALPHA]), COLUMNS, dir);
    assert.equal(result.rejectedFile, null);
    assert.deepEqual(readdirSync(dir), []);
  });

  it("imports nothing when the rejected rows cannot be saved", () => {
    const database = openDb(":memory:");
    const notADir = join(mkdtempSync(join(TEMP, "rejected-")), "file");
    writeFileSync(notADir, "");
    assert.throws(() => importCsv(database, csvText(HEADER, [ALPHA, { company_name: "No Number" }]), COLUMNS, notADir));
    assert.equal(companies(database).length, 0);
    assert.equal(database.isTransaction, false);
  });

  it("skips a row whose cells are all empty without an error", () => {
    const database = openDb(":memory:");
    const result = importCsv(database, `${HEADER.join(";")}\n${";".repeat(HEADER.length - 1)}\n`, COLUMNS, REJECTED);
    assert.deepEqual(result.rejected, []);
    assert.equal(result.added, 0);
  });
});

describe("importCsv: the header", () => {
  it("reads headers from the config: renamed headers import the same as the default ones", () => {
    const renamed: Config["csvColumns"] = { ...COLUMNS, company_name: ["firma"], city: ["ort"], switchboard: ["telefon", "zentrale"] };
    const plain = openDb(":memory:");
    const custom = openDb(":memory:");
    const row = { company_name: "Alpha GmbH", city: "Chemnitz", switchboard: "030 23125456" };
    const plainResult = load(plain, [row]);
    const customResult = importCsv(custom, csvText(["Firma", " ORT ", "Telefon"], [{ Firma: row.company_name, " ORT ": row.city, Telefon: row.switchboard }]), renamed, REJECTED);
    assert.deepEqual(companies(custom), companies(plain));
    assert.deepEqual(numbers(custom), numbers(plain));
    assert.deepEqual([customResult.added, customResult.updated], [plainResult.added, plainResult.updated]);
    assert.ok(!customResult.missingColumns.includes("company_name"));
    assert.ok(!customResult.missingColumns.includes("switchboard"));
  });

  it("does not know the default header names once the config renames them", () => {
    const renamed: Config["csvColumns"] = { ...COLUMNS, company_name: ["firma"] };
    const database = openDb(":memory:");
    const result = importCsv(database, csvText(["company_name", "switchboard"], [{ company_name: "Alpha GmbH", switchboard: "030 23125456" }]), renamed, REJECTED);
    assert.ok(result.missingColumns.includes("company_name"));
    assert.equal(companies(database)[0].name, null);
  });

  it("lists the fields whose header the file lacks under missingColumns and imports the rows", () => {
    const database = openDb(":memory:");
    const header = HEADER.filter((name) => name !== "role" && name !== "email");
    const result = load(database, [{ ...ALPHA, name: "Anna", role: "ignored", email: "ignored@example.org" }], header);
    assert.deepEqual(result.missingColumns, ["role", "email"]);
    assert.equal(result.added, 1);
    assert.equal(people(database)[0].role, null);
    assert.equal(people(database)[0].email, null);
  });

  it("imports a file that has only one phone column and a name", () => {
    const database = openDb(":memory:");
    const result = load(database, [{ company_name: "Alpha GmbH", phone_mobile: "0171 3920012" }], ["company_name", "phone_mobile"]);
    assert.equal(result.added, 1);
    assert.equal(result.missingColumns.length, CSV_FIELDS.length - 2);
    assert.equal(numbers(database)[0].kind, "mobile");
  });

  it("refuses a file with none of the four phone columns, names them, and writes nothing", () => {
    const database = openDb(":memory:");
    const header = HEADER.filter((name) => !["switchboard", "phone_direct", "phone_mobile", "phone_other"].includes(name));
    assert.throws(() => load(database, [{ company_name: "Alpha GmbH" }], header), /switchboard.*phone_direct.*phone_mobile.*phone_other/);
    assert.equal(companies(database).length, 0);
  });

  it("refuses an empty file the same way", () => {
    assert.throws(() => importCsv(openDb(":memory:"), "", COLUMNS, REJECTED), /no phone column/);
  });
});

describe("importCsv: refusals write nothing", () => {
  it("throws on an unclosed quote, naming the line, and writes nothing", () => {
    const database = openDb(":memory:");
    const text = `${csvText(HEADER, [ALPHA])}"Beta;broken\n`;
    assert.throws(() => importCsv(database, text, COLUMNS, REJECTED), /line 3: a quoted cell is never closed/);
    assert.equal(companies(database).length, 0);
  });

  it("is one transaction per file: a failure on a later row rolls back the earlier ones", () => {
    const database = openDb(":memory:");
    database.exec("CREATE TRIGGER boom BEFORE INSERT ON person WHEN NEW.name = 'Boom' BEGIN SELECT RAISE(ABORT, 'boom'); END");
    assert.throws(() => load(database, [ALPHA, { company_name: "Beta GmbH", switchboard: "040 66969123", name: "Boom" }]), /boom/);
    assert.equal(companies(database).length, 0);
    assert.equal(numbers(database).length, 0);
    assert.equal(database.isTransaction, false);
  });
});

describe("importCsv: a real lead-list export shape", () => {
  // BOM + CRLF are put on in the test so the committed sample stays readable.
  const sample = `﻿${readFileSync(join(import.meta.dirname, "fixtures", "csv-scout-export.csv"), "utf8").replace(/\r?\n/g, "\r\n")}`;

  it("imports companies, people and numbers, strips the ' guard, drops the premium cell and rejects the row without a number", () => {
    const database = openDb(":memory:");
    const result = importCsv(database, sample, COLUMNS, REJECTED);
    assert.ok(result.rejectedFile !== null);
    assert.deepEqual(result, {
      added: 3,
      updated: 0,
      keptBlocked: 0,
      merged: [],
      rejected: [{ line: 7, reason: "no usable phone number" }],
      rejectedFile: result.rejectedFile,
      missingColumns: ["metro", "industry", "about_company", "state", "country", "salutation"], // the v24 export predates these six
      droppedNumbers: [{ line: 6, value: "+499001234567", reason: "premium-rate number" }],
    });
    assert.equal(parseCsv(readFileSync(result.rejectedFile, "utf8"))[1][0], "Ohne Nummer AG");
    assert.deepEqual(companies(database).map((company) => company.name), ["Muster Elektro GmbH", "Bau Schmidt", "Zentrale Leipzig GmbH"]);
    assert.equal(companies(database)[0].note, 'Sucht "Elektriker";\nseit Mai');
    assert.equal(companies(database)[0].ad_title, "Elektriker (m/w/d)");
    assert.equal(companies(database)[1].note, "+Hinweis: Chef nur Mo-Mi");
    assert.deepEqual(people(database).map((person) => person.name), ["Anna Beispiel", "Bernd Zweiter", "Clara Schmidt"]);
    assert.deepEqual(people(database)[1].also_at, "Muster Service GmbH");
    const muster = companies(database)[0];
    assert.deepEqual([muster.news_title, muster.news_since, muster.register_change, muster.register_change_since], [
      "Muster Elektro baut Halle aus", "2026-09-15", "Neuer Geschäftsführer eingetragen", "2026-08-01",
    ]);
    assert.deepEqual(people(database).map((person) => person.note), ["seit 2019 Geschäftsführerin (https://muster-elektro.example/team)", null, null]);
    const bernd = people(database)[1].id;
    assert.deepEqual(numbers(database).filter((number) => number.person_id === bernd).map((number) => [number.e164, number.kind]), [
      ["+4917604069022", "mobile"],
      ["+493023125012", "other"],
    ]);
    assert.equal(numbers(database).length, 8);
  });

  it("imports the sample twice without duplicating anything", () => {
    const database = openDb(":memory:");
    importCsv(database, sample, COLUMNS, REJECTED);
    const second = importCsv(database, sample, COLUMNS, REJECTED);
    assert.deepEqual([second.added, second.updated], [0, 3]);
    assert.equal(companies(database).length, 3);
    assert.equal(people(database).length, 3);
    assert.equal(numbers(database).length, 8);
  });
});

describe("importCsv: the lead-list tool's firm list (one line per firm, people in c1_ … c4_ columns)", () => {
  const PERSON = ["name", "role", "phone_direct", "phone_mobile", "phone_other", "email", "source", "note"];
  const FIRM_LIST = [
    "company_name", "city", "domain", "register_id", "switchboard", "general_email", "employees", "source_url",
    "ad_title", "ad_since", "ad_source", "news_title", "news_since", "news_source", "register_change", "register_change_since",
    "note", "workflow_log",
    ...[1, 2, 3, 4].flatMap((slot) => PERSON.map((field) => `c${slot}_${field}`)),
    "status", "created_at",
  ];
  const MUSTER = {
    company_name: "Muster Elektro GmbH", city: "Chemnitz", register_id: "Chemnitz|HRB11111", switchboard: "+493023125010", note: "Firmennotiz",
    c1_name: "Anna Beispiel", c1_role: "Geschäftsführerin", c1_phone_direct: "+493023125011", c1_note: "seit 2019 GF",
    c2_name: "Bernd Zweiter", c2_phone_mobile: "+4917604069022", c2_phone_other: "+493023125012", c2_email: "bernd@example.com",
  };

  it("makes one company and a person per filled slot, slot number as contact_no, each number on its person", () => {
    const database = openDb(":memory:");
    const result = load(database, [MUSTER], FIRM_LIST);
    assert.deepEqual([result.added, result.rejected.length], [1, 0]);
    assert.deepEqual(result.missingColumns, ["metro", "industry", "about_company", "state", "country", "salutation", "also_at"]);
    assert.equal(companies(database)[0].note, "Firmennotiz");
    assert.deepEqual(people(database).map((person) => [person.name, person.contact_no, person.role, person.email, person.note]), [
      ["Anna Beispiel", "1", "Geschäftsführerin", null, "seit 2019 GF"],
      ["Bernd Zweiter", "2", null, "bernd@example.com", null],
    ]);
    const [anna, bernd] = people(database).map((person) => person.id);
    assert.deepEqual(numbers(database).map((number) => [number.e164, number.kind, number.person_id]), [
      ["+493023125010", "switchboard", null],
      ["+493023125011", "direct", anna],
      ["+4917604069022", "mobile", bernd],
      ["+493023125012", "other", bernd],
    ]);
  });

  it("imports the same firm list twice without duplicating anything", () => {
    const database = openDb(":memory:");
    load(database, [MUSTER], FIRM_LIST);
    const second = load(database, [MUSTER], FIRM_LIST);
    assert.deepEqual([second.added, second.updated], [0, 1]);
    assert.deepEqual([companies(database).length, people(database).length, numbers(database).length], [1, 2, 4]);
  });

  it("takes a line whose only number is in a later slot, keeps people without a number, and rejects a line with none", () => {
    const database = openDb(":memory:");
    const result = load(database, [
      { company_name: "Nur Handy KG", city: "Plauen", c1_name: "Ohne Nummer", c3_name: "Erik Dritter", c3_phone_mobile: "0171 3920012" },
      { company_name: "Ohne Nummer AG", city: "Zwickau", c1_name: "Dieter Dunkel", c1_phone_direct: "12" },
    ], FIRM_LIST);
    assert.deepEqual(result.rejected, [{ line: 3, reason: "no usable phone number" }]);
    assert.deepEqual(companies(database).map((company) => company.name), ["Nur Handy KG"]);
    assert.deepEqual(people(database).map((person) => [person.name, person.contact_no]), [["Ohne Nummer", "1"], ["Erik Dritter", "3"]]);
    assert.deepEqual(numbers(database).map((number) => [number.e164, number.person_id]), [["+491713920012", people(database)[1].id]]);
  });

  it("keeps a stored person note when a re-import leaves the cell empty", () => {
    const database = openDb(":memory:");
    load(database, [MUSTER], FIRM_LIST);
    load(database, [{ ...MUSTER, c1_note: "" }], FIRM_LIST);
    assert.equal(people(database)[0].note, "seit 2019 GF");
  });

  it("keeps a number two people share once, on the first of them", () => {
    const database = openDb(":memory:");
    load(database, [{ company_name: "Alpha GmbH", c1_name: "Anna", c1_phone_direct: "030 23125111", c2_name: "Bernd", c2_phone_direct: "030 23125111" }], FIRM_LIST);
    assert.deepEqual(numbers(database).map((number) => number.person_id), [people(database)[0].id]);
  });

  it("refuses a firm list that has no phone column at all", () => {
    const header = FIRM_LIST.filter((name) => !/switchboard|phone/.test(name));
    assert.throws(() => load(openDb(":memory:"), [{ company_name: "Alpha GmbH" }], header), /no phone column/);
  });
});

describe("importCsv: salutation", () => {
  const REQUEST_HEADER = ["company_name", "switchboard", "contact_no", "salutation", "name", "role", "phone_direct"];
  const KRAUSE = { company_name: "Krause Präzisionstechnik GmbH", switchboard: "+49 30 23125450" };
  const REQUEST_ROWS = [
    { ...KRAUSE, contact_no: "1", salutation: "Herr Dr.", name: "Jens Krause", role: "Geschäftsführer" },
    { ...KRAUSE, contact_no: "2", salutation: "Frau", name: "Petra Lang", role: "Kaufmännische Leiterin" },
    { ...KRAUSE, contact_no: "3", salutation: "", name: "Kim Weber", role: "Leitung Einkauf" },
  ];

  it("imports the request file's example: one firm, three people with their salutations (empty = null), only the switchboard as number", () => {
    const database = openDb(":memory:");
    const result = load(database, REQUEST_ROWS, REQUEST_HEADER);
    assert.deepEqual([result.added, result.rejected.length], [1, 0]);
    assert.deepEqual(people(database).map((person) => [person.name, person.salutation]), [
      ["Jens Krause", "Herr Dr."],
      ["Petra Lang", "Frau"],
      ["Kim Weber", null],
    ]);
    assert.deepEqual(numbers(database).map((number) => [number.e164, number.kind, number.person_id]), [["+493023125450", "switchboard", null]]);
  });

  it("reads the salutation of a firm-list slot, c5 included", () => {
    const database = openDb(":memory:");
    const header = ["company_name", "switchboard", "c1_name", "c1_salutation", "c5_name", "c5_salutation"];
    load(database, [{ ...KRAUSE, c1_name: "Jens Krause", c1_salutation: "Herr Dr.", c5_name: "Eva Fünf", c5_salutation: "Frau Prof. Dr." }], header);
    assert.deepEqual(people(database).map((person) => [person.name, person.contact_no, person.salutation]), [
      ["Jens Krause", "1", "Herr Dr."],
      ["Eva Fünf", "5", "Frau Prof. Dr."],
    ]);
  });

  it("keeps the stored salutation when a re-import leaves the cell empty", () => {
    const database = openDb(":memory:");
    load(database, REQUEST_ROWS, REQUEST_HEADER);
    load(database, [{ ...REQUEST_ROWS[0], salutation: "" }], REQUEST_HEADER);
    assert.equal(people(database).length, 3);
    assert.equal(people(database)[0].salutation, "Herr Dr.");
  });

  it("replaces the stored salutation when a re-import brings a new one", () => {
    const database = openDb(":memory:");
    load(database, REQUEST_ROWS, REQUEST_HEADER);
    load(database, [{ ...REQUEST_ROWS[2], salutation: "Herr" }], REQUEST_HEADER);
    assert.deepEqual(people(database).map((person) => person.salutation), ["Herr Dr.", "Frau", "Herr"]);
  });

  it("imports a file without any salutation column as before and lists the column as missing", () => {
    const database = openDb(":memory:");
    const header = HEADER.filter((name) => name !== "salutation");
    const result = load(database, [{ ...ALPHA, name: "Anna", salutation: "Frau" }], header);
    assert.equal(result.added, 1);
    assert.deepEqual(result.missingColumns, ["salutation"]);
    assert.equal(people(database)[0].salutation, null);
  });
});

describe("importCsv: about_company (Scout template v33)", () => {
  const ABOUT = "Gegründet 1987; Wartung von Heizungsanlagen";
  const aboutOf = (database: DatabaseSync) => companies(database).map((company) => company.about_company);

  it("stores the cell on the company, trimmed like every text cell", () => {
    const database = openDb(":memory:");
    const result = load(database, [{ ...ALPHA, about_company: `  ${ABOUT} ` }]);
    assert.equal(result.added, 1);
    assert.deepEqual(aboutOf(database), [ABOUT]);
  });

  it("keeps the stored text when a re-import leaves the cell empty", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, about_company: ABOUT }]);
    load(database, [{ ...ALPHA, about_company: "" }]);
    assert.equal(companies(database).length, 1);
    assert.deepEqual(aboutOf(database), [ABOUT]);
  });

  it("replaces the stored text when a re-import brings a new one", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, about_company: ABOUT }]);
    load(database, [{ ...ALPHA, about_company: "Familienbetrieb seit 3 Generationen" }]);
    assert.deepEqual(aboutOf(database), ["Familienbetrieb seit 3 Generationen"]);
  });

  it("imports a file without the column as before, lists it as missing and stores null", () => {
    const database = openDb(":memory:");
    const result = load(database, [{ ...ALPHA, about_company: ABOUT }], HEADER.filter((name) => name !== "about_company"));
    assert.equal(result.added, 1);
    assert.deepEqual(result.missingColumns, ["about_company"]);
    assert.deepEqual(aboutOf(database), [null]);
  });
});

describe("importCsv: phone_other", () => {
  it("stores the person's further number with kind other", () => {
    const database = openDb(":memory:");
    load(database, [{ ...ALPHA, name: "Anna", phone_other: "030 23125777" }]);
    assert.deepEqual(numbers(database).map((number) => [number.e164, number.kind, number.person_id]), [
      ["+493023125456", "switchboard", null],
      ["+493023125777", "other", people(database)[0].id],
    ]);
  });
});
