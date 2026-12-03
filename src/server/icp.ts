import type { DatabaseSync } from "node:sqlite";
import type { CompanyRow, IcpBody, IcpFilter, IcpOverlap, IcpRow, StartAnswer } from "../shared/types.ts";

// What an ICP means: a saved filter over the firms' data minus the firms it leaves to another ICP
// Pure functions, plus the `icp` table.

export interface NamedIcp {
  name: string;
  filter: IcpFilter;
  excluded: number[];
}

// --- employees ---

// One number, or two joined by - – — bis to. A dot between digits is a thousands separator. No number = size unknown.
// The text after the numbers is ignored ("50-99 (2023)"), because the source is a model's free text.
const EMPLOYEES = /(\d+(?:\.\d{3})*)(?!\d)(?:\s*(?:-|–|—|bis|to)\s*(\d+(?:\.\d{3})*)(?!\d))?/i;

const toCount = (digits: string): number => Number(digits.replaceAll(".", ""));

export function parseEmployees(text: string | null): { min: number | null; max: number | null } {
  const match = text === null ? null : EMPLOYEES.exec(text);
  if (match === null) return { min: null, max: null };
  const first = toCount(match[1] as string);
  const second = match[2] === undefined ? first : toCount(match[2]);
  return { min: Math.min(first, second), max: Math.max(first, second) };
}

// --- matching ---

const normalized = (text: string): string => text.trim().toLowerCase();

function textFits(value: string | null, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (value === null) return false;
  const key = normalized(value);
  return allowed.some((entry) => normalized(entry) === key);
}

// A firm's size is its min–max; unknown (both null) passes, and so does a bound the filter leaves open.
function sizeFits(company: CompanyRow, filter: IcpFilter): boolean {
  const low = company.employees_min ?? company.employees_max;
  const high = company.employees_max ?? company.employees_min;
  if (low === null || high === null) return true;
  return (filter.employeesMin === null || high >= filter.employeesMin) && (filter.employeesMax === null || low <= filter.employeesMax);
}

// The city an ICP filters on: the big city when the file names one (one tick covers its small towns), else the firm's own town.
export function areaOf(company: Pick<CompanyRow, "metro" | "city">): string | null {
  return company.metro !== null && company.metro.trim() !== "" ? company.metro : company.city;
}

export function matchesIcp(company: CompanyRow, filter: IcpFilter): boolean {
  return (
    sizeFits(company, filter) &&
    textFits(company.industry, filter.industries) &&
    textFits(company.state, filter.states) &&
    textFits(areaOf(company), filter.cities) &&
    textFits(company.country, filter.countries)
  );
}

// An exclusion defers, it never drops: an ICP that leaves a firm out takes it again once no other ICP in `all` (every stored ICP,
// not only today's session) matches it without leaving it out too. `all` may or may not hold `icp` itself.
export function takes(company: CompanyRow, icp: NamedIcp, all: NamedIcp[]): boolean {
  if (!matchesIcp(company, icp.filter)) return false;
  if (!icp.excluded.includes(company.id)) return true;
  return !all.some((other) => other.name !== icp.name && matchesIcp(company, other.filter) && !other.excluded.includes(company.id));
}

// The first ICP in the given order that takes a firm, judged against `all`; a firm no ICP takes has no entry.
export function icpOf(companies: CompanyRow[], icps: NamedIcp[], all: NamedIcp[]): Record<number, string> {
  const placed: Record<number, string> = {};
  for (const company of companies) {
    const first = icps.find((icp) => takes(company, icp, all));
    if (first !== undefined) placed[company.id] = first.name;
  }
  return placed;
}

// By name (German collation), a firm without a name last, a tie by id.
function byNameThenId(first: { id: number; name: string | null }, second: { id: number; name: string | null }): number {
  if (first.name === null || second.name === null) {
    if (first.name !== second.name) return first.name === null ? 1 : -1;
  } else {
    const order = first.name.localeCompare(second.name, "de");
    if (order !== 0) return order;
  }
  return first.id - second.id;
}

// The firms an ICP's filter matches that it hands to another ICP right now: they are not in its count, so the start screen names them.
export function leftOutOf(companies: CompanyRow[], icp: NamedIcp, all: NamedIcp[]): { id: number; name: string | null; city: string | null }[] {
  return companies
    .filter((company) => matchesIcp(company, icp.filter) && icp.excluded.includes(company.id) && !takes(company, icp, all))
    .map(({ id, name, city }) => ({ id, name, city }))
    .sort(byNameThenId);
}

// --- what the start screen offers ---

// Distinct values with their firm counts, by value (case-insensitive). "dresden" and "Dresden " are one value, shown as the first firm's spelling.
function countValues(values: (string | null)[]): StartAnswer["values"]["cities"] {
  const counted = new Map<string, { value: string; firms: number }>();
  for (const raw of values) {
    const value = raw === null ? "" : raw.trim();
    if (value === "") continue;
    const key = normalized(value);
    const entry = counted.get(key);
    if (entry === undefined) counted.set(key, { value, firms: 1 });
    else entry.firms += 1;
  }
  return [...counted.entries()].sort(([first], [second]) => first.localeCompare(second, "de")).map(([, entry]) => entry);
}

export function filterValues(companies: CompanyRow[]): StartAnswer["values"] {
  const blank = (value: string | null): boolean => value === null || value.trim() === "";
  const without = (read: (company: CompanyRow) => string | null): number => companies.filter((company) => blank(read(company))).length;
  return {
    industries: countValues(companies.map((company) => company.industry)),
    states: countValues(companies.map((company) => company.state)),
    cities: countValues(companies.map(areaOf)),
    countries: countValues(companies.map((company) => company.country)),
    missing: {
      industry: without((company) => company.industry),
      state: without((company) => company.state),
      city: without(areaOf),
      country: without((company) => company.country),
      employees: companies.filter((company) => company.employees_min === null && company.employees_max === null).length,
    },
  };
}

// --- the icp table ---

function cleanList(values: string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (value === "" || seen.has(normalized(value))) continue;
    seen.add(normalized(value));
    kept.push(value);
  }
  return kept;
}

// Created order, so the start screen and a session's rotation are stable.
export function readIcps(db: DatabaseSync): NamedIcp[] {
  const rows = db.prepare("SELECT * FROM icp ORDER BY created_at, name").all() as unknown as IcpRow[];
  return rows.map((row) => ({
    name: row.name,
    filter: {
      employeesMin: row.employees_min,
      employeesMax: row.employees_max,
      industries: JSON.parse(row.industries) as string[],
      states: JSON.parse(row.states) as string[],
      cities: JSON.parse(row.cities) as string[],
      countries: JSON.parse(row.countries) as string[],
    },
    excluded: JSON.parse(row.excluded) as number[],
  }));
}

const cleanIds = (ids: number[]): number[] => [...new Set(ids)].sort((first, second) => first - second);

function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// "Move here": every other ICP whose filter matches a moved firm leaves it out; one whose filter does not match is untouched.
function handOverFirms(db: DatabaseSync, body: IcpBody): void {
  const moved = body.moveHere.flatMap((id) => {
    const company = db.prepare("SELECT * FROM company WHERE id = ?").get(id) as unknown as CompanyRow | undefined;
    return company === undefined ? [] : [company];
  });
  for (const other of readIcps(db).filter((icp) => icp.name !== body.name)) {
    const added = moved.filter((company) => matchesIcp(company, other.filter)).map((company) => company.id);
    if (added.some((id) => !other.excluded.includes(id))) {
      db.prepare("UPDATE icp SET excluded = ? WHERE name = ?").run(JSON.stringify(cleanIds([...other.excluded, ...added])), other.name);
    }
  }
}

// "exists" = the name is held and nothing was written, the firms to move included.
export function createIcp(db: DatabaseSync, body: IcpBody, now: string): "created" | "exists" {
  const { filter } = body;
  return inTransaction(db, () => {
    const inserted = db
      .prepare(
        `INSERT INTO icp (name, employees_min, employees_max, industries, states, cities, countries, excluded, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (name) DO NOTHING`,
      )
      .run(
        body.name,
        filter.employeesMin,
        filter.employeesMax,
        JSON.stringify(cleanList(filter.industries)),
        JSON.stringify(cleanList(filter.states)),
        JSON.stringify(cleanList(filter.cities)),
        JSON.stringify(cleanList(filter.countries)),
        JSON.stringify(cleanIds(body.excluded)),
        now,
      );
    if (inserted.changes === 0) return "exists";
    handOverFirms(db, body);
    return "created";
  });
}

// "unknown" = no ICP of that name, nothing was written. `excluded` is replaced whole: an id not in the body is taken again.
export function replaceIcp(db: DatabaseSync, body: IcpBody): "replaced" | "unknown" {
  const { filter } = body;
  return inTransaction(db, () => {
    const updated = db
      .prepare("UPDATE icp SET employees_min = ?, employees_max = ?, industries = ?, states = ?, cities = ?, countries = ?, excluded = ? WHERE name = ?")
      .run(
        filter.employeesMin,
        filter.employeesMax,
        JSON.stringify(cleanList(filter.industries)),
        JSON.stringify(cleanList(filter.states)),
        JSON.stringify(cleanList(filter.cities)),
        JSON.stringify(cleanList(filter.countries)),
        JSON.stringify(cleanIds(body.excluded)),
        body.name,
      );
    if (updated.changes === 0) return "unknown";
    handOverFirms(db, body);
    return "replaced";
  });
}

// What saving `body` would put in two ICPs at once: the stored ICPs with the body replacing its namesake
// (a new name goes last, as created order will have it). Writes nothing.
export function overlapOf(db: DatabaseSync, body: IcpBody): IcpOverlap {
  const draft: NamedIcp = { name: body.name, filter: body.filter, excluded: body.excluded };
  const stored = readIcps(db);
  const all = stored.some((icp) => icp.name === body.name) ? stored.map((icp) => (icp.name === body.name ? draft : icp)) : [...stored, draft];
  const firms: IcpOverlap["firms"] = [];
  for (const company of (db.prepare("SELECT * FROM company").all() as unknown as CompanyRow[])) {
    if (!takes(company, draft, all)) continue;
    const others = all.filter((icp) => icp.name !== draft.name && takes(company, icp, all)).map((icp) => icp.name);
    if (others.length > 0) firms.push({ id: company.id, name: company.name, city: company.city, icps: others });
  }
  return { firms: firms.sort(byNameThenId) };
}

// "in_use" = the open session holds it (it keeps rotating over its name); history in `call.icp` keeps the name of a deleted one.
export function deleteIcp(db: DatabaseSync, name: string): "deleted" | "unknown" | "in_use" {
  if (db.prepare("SELECT 1 FROM icp WHERE name = ?").get(name) === undefined) return "unknown";
  const open = db.prepare("SELECT icps FROM session WHERE ended_at IS NULL").all() as unknown as { icps: string }[];
  if (open.some((session) => (JSON.parse(session.icps) as string[]).includes(name))) return "in_use";
  db.prepare("DELETE FROM icp WHERE name = ?").run(name);
  return "deleted";
}
