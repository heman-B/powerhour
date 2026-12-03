import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import type { CompanyRow, IcpBody, IcpFilter } from "../shared/types.ts";
import { openDb } from "./db.ts";
import type { NamedIcp } from "./icp.ts";
import { areaOf, createIcp, deleteIcp, filterValues, icpOf, matchesIcp, overlapOf, parseEmployees, readIcps, replaceIcp, takes } from "./icp.ts";

const ANY: IcpFilter = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };
const filter = (over: Partial<IcpFilter>): IcpFilter => ({ ...ANY, ...over });

const firm = (over: Partial<CompanyRow> = {}): CompanyRow => ({
  id: 1, register_id: null, domain: null, name_city: null, name: "Alpha GmbH", city: "Chemnitz", metro: null, employees: null, employees_min: null, employees_max: null,
  industry: "Metallbau", about_company: null, state: "Sachsen", country: "Deutschland", ad_title: null, ad_since: null, ad_source: null, news_title: null, news_since: null,
  register_change: null, register_change_since: null, note: null, source_url: null, import_order: 1, blocked_at: null, blocked_reason: null,
  blocked_call_id: null, not_interested_at: null, ...over,
});

const sized = (min: number | null, max: number | null): CompanyRow => firm({ employees_min: min, employees_max: max });

describe("parseEmployees", () => {
  const cases: [string, string, { min: number | null; max: number | null }][] = [
    ["a plain number", "160", { min: 160, max: 160 }],
    ["a hyphen range", "50-99", { min: 50, max: 99 }],
    ["an en dash range", "50–99", { min: 50, max: 99 }],
    ["a 'bis' range", "50 bis 99", { min: 50, max: 99 }],
    ["a dot between digits as thousands separator", "1.200", { min: 1200, max: 1200 }],
    ["a range of thousands", "1.000-2.500", { min: 1000, max: 2500 }],
    ["'ca.' before the number", "ca. 160", { min: 160, max: 160 }],
    ["a ~ estimate", "~80", { min: 80, max: 80 }],
    ["a ~ estimate of a range", "~50-99", { min: 50, max: 99 }],
    ["a range written backwards (swapped)", "99-50", { min: 50, max: 99 }],
    ["text after the numbers (ignored)", "50-99 (2023)", { min: 50, max: 99 }],
    ["a word after the number", "160 Mitarbeiter", { min: 160, max: 160 }],
    ["no digits", "unbekannt", { min: null, max: null }],
    ["an empty text", "", { min: null, max: null }],
  ];
  for (const [name, text, expected] of cases) {
    it(`reads ${name}: "${text}"`, () => {
      assert.deepEqual(parseEmployees(text), expected);
    });
  }

  it("reads null as unknown", () => {
    assert.deepEqual(parseEmployees(null), { min: null, max: null });
  });
});

describe("matchesIcp", () => {
  it("an empty filter matches every firm, one with no values at all too", () => {
    assert.equal(matchesIcp(firm(), ANY), true);
    assert.equal(matchesIcp(firm({ industry: null, state: null, city: null, country: null }), ANY), true);
  });

  const dimensions: [string, keyof IcpFilter, keyof CompanyRow, string, string][] = [
    ["industry", "industries", "industry", "Metallbau", "Elektro"],
    ["state", "states", "state", "Sachsen", "Bayern"],
    ["city", "cities", "city", "Chemnitz", "Leipzig"],
    ["country", "countries", "country", "Deutschland", "Österreich"],
  ];
  for (const [name, listKey, columnKey, hit, miss] of dimensions) {
    it(`${name}: a value in the list hits, a value outside misses, a firm without one misses`, () => {
      const restricted = filter({ [listKey]: [hit, "Anderes"] });
      assert.equal(matchesIcp(firm({ [columnKey]: hit }), restricted), true);
      assert.equal(matchesIcp(firm({ [columnKey]: miss }), restricted), false);
      assert.equal(matchesIcp(firm({ [columnKey]: null }), restricted), false);
    });

    it(`${name}: compares trimmed and case-insensitive on both sides`, () => {
      const restricted = filter({ [listKey]: ["  " + hit.toUpperCase() + " "] });
      assert.equal(matchesIcp(firm({ [columnKey]: " " + hit.toLowerCase() }), restricted), true);
    });
  }

  it("every restricted dimension must hit: a city in the list does not rescue a wrong industry", () => {
    const restricted = filter({ industries: ["Elektro"], cities: ["Chemnitz"] });
    assert.equal(matchesIcp(firm({ industry: "Metallbau", city: "Chemnitz" }), restricted), false);
    assert.equal(matchesIcp(firm({ industry: "Elektro", city: "Chemnitz" }), restricted), true);
  });

  const window = filter({ employeesMin: 50, employeesMax: 250 });
  const sizes: [string, CompanyRow, boolean][] = [
    ["inside the range", sized(100, 100), true],
    ["a range partly overlapping from below", sized(20, 60), true],
    ["a range partly overlapping from above", sized(200, 400), true],
    ["a range covering the filter", sized(10, 1000), true],
    ["touching the lower bound", sized(10, 50), true],
    ["outside, below", sized(10, 49), false],
    ["outside, above", sized(251, 400), false],
    ["unknown size (passes)", sized(null, null), true],
  ];
  for (const [name, company, expected] of sizes) {
    it(`employees ${window.employeesMin}–${window.employeesMax}: ${name} → ${expected}`, () => {
      assert.equal(matchesIcp(company, window), expected);
    });
  }

  it("employees with only a minimum set: a firm above passes, one below misses, unknown passes", () => {
    const atLeast = filter({ employeesMin: 50 });
    assert.equal(matchesIcp(sized(5000, 6000), atLeast), true);
    assert.equal(matchesIcp(sized(10, 49), atLeast), false);
    assert.equal(matchesIcp(sized(null, null), atLeast), true);
  });

  it("employees with only a maximum set: a firm below passes, one above misses, unknown passes", () => {
    const atMost = filter({ employeesMax: 250 });
    assert.equal(matchesIcp(sized(1, 2), atMost), true);
    assert.equal(matchesIcp(sized(251, 300), atMost), false);
    assert.equal(matchesIcp(sized(null, null), atMost), true);
  });

  it("the city filter reads the big city: a ticked Leipzig takes Wurzen's firm, a ticked Wurzen does not", () => {
    const wurzen = firm({ city: "Wurzen", metro: "Leipzig" });
    assert.equal(matchesIcp(wurzen, filter({ cities: ["Leipzig"] })), true);
    assert.equal(matchesIcp(wurzen, filter({ cities: ["Wurzen"] })), false);
  });

  it("the city filter reads the firm's own town when it has no big city, a blank one included", () => {
    assert.equal(matchesIcp(firm({ city: "Kamenz", metro: null }), filter({ cities: ["Kamenz"] })), true);
    assert.equal(matchesIcp(firm({ city: "Kamenz", metro: "  " }), filter({ cities: ["Kamenz"] })), true);
  });
});

describe("areaOf", () => {
  it("is the big city when the firm has one, else its own town, else null", () => {
    assert.equal(areaOf(firm({ city: "Wurzen", metro: "Leipzig" })), "Leipzig");
    assert.equal(areaOf(firm({ city: "Wurzen", metro: "" })), "Wurzen");
    assert.equal(areaOf(firm({ city: null, metro: null })), null);
  });
});

const named = (name: string, over: Partial<IcpFilter> = {}, excluded: number[] = []): NamedIcp => ({ name, filter: filter(over), excluded });

describe("takes", () => {
  const F = firm({ id: 7 });

  it("with no exclusions is matchesIcp", () => {
    const chemnitz = named("A", { cities: ["Chemnitz"] });
    const leipzig = named("B", { cities: ["Leipzig"] });
    assert.equal(takes(F, chemnitz, [chemnitz, leipzig]), matchesIcp(F, chemnitz.filter));
    assert.equal(takes(F, leipzig, [chemnitz, leipzig]), matchesIcp(F, leipzig.filter));
  });

  it("an exclusion defers: A leaves F out and B matches F, so A does not take it and B does", () => {
    const first = named("A", {}, [7]);
    const second = named("B");
    assert.equal(takes(F, first, [first, second]), false);
    assert.equal(takes(F, second, [first, second]), true);
  });

  it("hands the firm back when the other ICP's filter does not match it", () => {
    const first = named("A", {}, [7]);
    const second = named("B", { cities: ["Leipzig"] });
    assert.equal(takes(F, first, [first, second]), true);
    assert.equal(takes(F, second, [first, second]), false);
  });

  it("both ICPs leaving F out: both take it, never neither", () => {
    const first = named("A", {}, [7]);
    const second = named("B", {}, [7]);
    assert.equal(takes(F, first, [first, second]), true);
    assert.equal(takes(F, second, [first, second]), true);
  });

  it("hands the firm back when the ICP that took it is gone from `all`", () => {
    const first = named("A", {}, [7]);
    assert.equal(takes(F, first, [first]), true);
    assert.equal(takes(F, first, []), true);
  });

  it("answers the same whether or not `all` holds the ICP itself", () => {
    const first = named("A", {}, [7]);
    const second = named("B");
    assert.equal(takes(F, first, [second]), takes(F, first, [first, second]));
    assert.equal(takes(F, second, [first]), takes(F, second, [first, second]));
  });

  it("an exclusion for a firm the filter does not match changes nothing", () => {
    const elsewhere = named("A", { cities: ["Leipzig"] }, [7]);
    assert.equal(takes(F, elsewhere, [elsewhere]), false);
  });

  it("with three ICPs, the one that does not leave F out takes it and the two that do not", () => {
    const left = named("A", {}, [7]);
    const alsoLeft = named("B", {}, [7]);
    const kept = named("C");
    const all = [left, alsoLeft, kept];
    assert.deepEqual(all.map((icp) => takes(F, icp, all)), [false, false, true]);
  });
});

describe("icpOf", () => {
  const FIRST = named("Erste", { cities: ["Chemnitz"] });
  const SECOND = named("Zweite", { industries: ["Metallbau"] });

  it("gives a firm that matches two ICPs the first of them, in the given order", () => {
    const both = firm({ id: 5 });
    assert.deepEqual(icpOf([both], [FIRST, SECOND], [FIRST, SECOND]), { 5: "Erste" });
    assert.deepEqual(icpOf([both], [SECOND, FIRST], [FIRST, SECOND]), { 5: "Zweite" });
  });

  it("leaves a firm no ICP matches out, and places the others", () => {
    const icps = [FIRST, SECOND];
    const placed = icpOf([firm({ id: 1 }), firm({ id: 2, city: "Leipzig", industry: "Elektro" }), firm({ id: 3, city: "Leipzig" })], icps, icps);
    assert.deepEqual(placed, { 1: "Erste", 3: "Zweite" });
    assert.equal(2 in placed, false);
  });

  it("places nothing without ICPs", () => {
    assert.deepEqual(icpOf([firm()], [], []), {});
  });

  it("does not place a firm the session's only ICP left out to an ICP outside the session", () => {
    const leaves = named("A", {}, [5]);
    const takesIt = named("B");
    assert.deepEqual(icpOf([firm({ id: 5 })], [leaves], [leaves, takesIt]), {});
    assert.deepEqual(icpOf([firm({ id: 6 })], [leaves], [leaves, takesIt]), { 6: "A" });
  });

  it("places a firm both ICPs keep (keep both: no exclusion anywhere) under the first session ICP", () => {
    const first = named("A");
    const second = named("B");
    assert.deepEqual(icpOf([firm({ id: 5 })], [first, second], [first, second]), { 5: "A" });
    assert.deepEqual(icpOf([firm({ id: 5 })], [second, first], [first, second]), { 5: "B" });
  });

  it("places a firm both ICPs leave out under the first session ICP too, never under none", () => {
    const first = named("A", {}, [5]);
    const second = named("B", {}, [5]);
    assert.deepEqual(icpOf([firm({ id: 5 })], [first, second], [first, second]), { 5: "A" });
    assert.deepEqual(icpOf([firm({ id: 5 })], [second, first], [first, second]), { 5: "B" });
  });
});

describe("filterValues", () => {
  const firms = [
    firm({ id: 1, city: "Chemnitz", industry: "Metallbau", employees_min: 10, employees_max: 20 }),
    firm({ id: 2, city: "chemnitz ", industry: "Elektro" }),
    firm({ id: 3, city: "Dresden", industry: null, state: null, country: null }),
    firm({ id: 4, city: null, industry: "  ", employees_min: 5, employees_max: 5 }),
  ];

  it("counts each value once per firm, merging spellings, sorted by value", () => {
    const values = filterValues(firms);
    assert.deepEqual(values.cities, [{ value: "Chemnitz", firms: 2 }, { value: "Dresden", firms: 1 }]);
    assert.deepEqual(values.industries, [{ value: "Elektro", firms: 1 }, { value: "Metallbau", firms: 1 }]);
    assert.deepEqual(values.states, [{ value: "Sachsen", firms: 3 }]);
  });

  it("counts the firms without a value, a blank one included, and without a size", () => {
    assert.deepEqual(filterValues(firms).missing, { industry: 2, state: 1, city: 1, country: 1, employees: 2 });
  });

  it("offers and counts cities by big city, a firm without one by its own town", () => {
    const values = filterValues([firm({ id: 1, city: "Wurzen", metro: "Leipzig" }), firm({ id: 2, city: "Delitzsch", metro: "Leipzig" }), firm({ id: 3, city: "Kamenz" }), firm({ id: 4, city: null, metro: "Dresden" })]);
    assert.deepEqual(values.cities, [{ value: "Dresden", firms: 1 }, { value: "Kamenz", firms: 1 }, { value: "Leipzig", firms: 2 }]);
    assert.equal(values.missing.city, 0);
  });

  it("sorts German umlauts as letters", () => {
    const sorted = filterValues([firm({ id: 1, country: "Österreich" }), firm({ id: 2, country: "Polen" }), firm({ id: 3, country: "Deutschland" })]).countries;
    assert.deepEqual(sorted.map((entry) => entry.value), ["Deutschland", "Österreich", "Polen"]);
  });
});

describe("the icp table", () => {
  const body = (name: string, over: Partial<IcpBody> = {}): IcpBody => ({ name, filter: ANY, excluded: [], moveHere: [], ...over });
  const BODY: IcpBody = body("Sachsen 50–250", { filter: filter({ employeesMin: 50, employeesMax: 250, cities: ["Chemnitz"] }) });
  const T1 = "2026-12-01T09:00:00.000Z";
  const T2 = "2026-12-01T10:00:00.000Z";

  it("creates an ICP and reads it back with its filter", () => {
    const db = openDb(":memory:");
    assert.equal(createIcp(db, BODY, T1), "created");
    assert.deepEqual(readIcps(db), [{ name: "Sachsen 50–250", filter: BODY.filter, excluded: [] }]);
  });

  it("refuses to create a name that is held, and keeps the stored filter", () => {
    const db = openDb(":memory:");
    createIcp(db, BODY, T1);
    assert.equal(createIcp(db, body(BODY.name), T2), "exists");
    assert.deepEqual(readIcps(db)[0]?.filter, BODY.filter);
  });

  it("reads the ICPs in created order, a tie by name", () => {
    const db = openDb(":memory:");
    createIcp(db, body("Spät"), T2);
    createIcp(db, body("Zwei"), T1);
    createIcp(db, body("Eins"), T1);
    assert.deepEqual(readIcps(db).map((icp) => icp.name), ["Eins", "Zwei", "Spät"]);
  });

  it("replaces the filter of a stored ICP and keeps its place in the order", () => {
    const db = openDb(":memory:");
    createIcp(db, body("A"), T1);
    createIcp(db, body("B"), T2);
    assert.equal(replaceIcp(db, body("A", { filter: filter({ states: ["Bayern"] }) })), "replaced");
    assert.deepEqual(readIcps(db).map((icp) => [icp.name, icp.filter.states]), [["A", ["Bayern"]], ["B", []]]);
  });

  it("answers 'unknown' when it replaces a name that is not stored, and writes nothing", () => {
    const db = openDb(":memory:");
    assert.equal(replaceIcp(db, BODY), "unknown");
    assert.deepEqual(readIcps(db), []);
  });

  it("cleans the lists: trims, drops empty entries, drops case-insensitive duplicates and keeps the first spelling", () => {
    const db = openDb(":memory:");
    createIcp(db, body("A", { filter: filter({ cities: [" Chemnitz ", "", "  ", "chemnitz", "Dresden", "DRESDEN"], industries: ["Metallbau", "metallbau"] }) }), T1);
    assert.deepEqual(readIcps(db)[0]?.filter.cities, ["Chemnitz", "Dresden"]);
    replaceIcp(db, body("A", { filter: filter({ states: ["", " Sachsen", "sachsen "] }) }));
    assert.deepEqual(readIcps(db)[0]?.filter.states, ["Sachsen"]);
  });

  it("deletes a stored ICP", () => {
    const db = openDb(":memory:");
    createIcp(db, BODY, T1);
    assert.equal(deleteIcp(db, BODY.name), "deleted");
    assert.deepEqual(readIcps(db), []);
  });

  it("answers 'unknown' when it deletes a name that is not stored", () => {
    assert.equal(deleteIcp(openDb(":memory:"), "Nope"), "unknown");
  });

  it("refuses to delete an ICP the open session holds, and deletes it once the session has ended", () => {
    const db = openDb(":memory:");
    createIcp(db, BODY, T1);
    createIcp(db, body("Frei"), T1);
    const session = Number(db.prepare("INSERT INTO session (started_at, icps, both_sides, state) VALUES (?, ?, 0, '{}')").run(T1, JSON.stringify([BODY.name])).lastInsertRowid);
    assert.equal(deleteIcp(db, BODY.name), "in_use");
    assert.equal(readIcps(db).length, 2);
    assert.equal(deleteIcp(db, "Frei"), "deleted");
    db.prepare("UPDATE session SET ended_at = ? WHERE id = ?").run(T2, session);
    assert.equal(deleteIcp(db, BODY.name), "deleted");
  });

  const T3 = "2026-12-01T11:00:00.000Z";
  const addFirm = (db: DatabaseSync, name: string | null, city: string): number =>
    Number(db.prepare("INSERT INTO company (name, city, import_order) VALUES (?, ?, 1)").run(name, city).lastInsertRowid);
  const excludedOf = (db: DatabaseSync): Record<string, number[]> => Object.fromEntries(readIcps(db).map((icp) => [icp.name, icp.excluded]));
  const rows = (db: DatabaseSync): unknown[] => db.prepare("SELECT * FROM icp ORDER BY name").all();

  it("stores `excluded` deduped and ascending, on create and on replace", () => {
    const db = openDb(":memory:");
    createIcp(db, body("A", { excluded: [5, 3, 5, 1] }), T1);
    assert.deepEqual(readIcps(db)[0]?.excluded, [1, 3, 5]);
    replaceIcp(db, body("A", { excluded: [9, 2, 9] }));
    assert.deepEqual(readIcps(db)[0]?.excluded, [2, 9]);
  });

  it("replaces `excluded` whole: an id missing from the body is taken again", () => {
    const db = openDb(":memory:");
    createIcp(db, body("A", { excluded: [1, 2] }), T1);
    replaceIcp(db, body("A", { excluded: [2] }));
    assert.deepEqual(readIcps(db)[0]?.excluded, [2]);
    replaceIcp(db, body("A"));
    assert.deepEqual(readIcps(db)[0]?.excluded, []);
  });

  it("moveHere adds the firm to every other ICP that matches it, skips one that does not, and never doubles an id", () => {
    const db = openDb(":memory:");
    const chemnitz = addFirm(db, "Alpha", "Chemnitz");
    createIcp(db, body("Matching", { filter: filter({ cities: ["Chemnitz"] }) }), T1);
    createIcp(db, body("Elsewhere", { filter: filter({ cities: ["Leipzig"] }) }), T1);
    createIcp(db, body("Holds", { excluded: [chemnitz] }), T2);
    assert.equal(createIcp(db, body("New", { moveHere: [chemnitz, chemnitz] }), T3), "created");
    assert.deepEqual(excludedOf(db), { Elsewhere: [], Holds: [chemnitz], Matching: [chemnitz], New: [] });
  });

  it("moveHere on a replace works the same, and leaves the replaced ICP's own list to the body", () => {
    const db = openDb(":memory:");
    const firmId = addFirm(db, "Alpha", "Chemnitz");
    const other = addFirm(db, "Beta", "Chemnitz");
    createIcp(db, body("Other"), T1);
    createIcp(db, body("Mine", { excluded: [other] }), T2);
    assert.equal(replaceIcp(db, body("Mine", { excluded: [other], moveHere: [firmId] })), "replaced");
    assert.deepEqual(excludedOf(db), { Mine: [other], Other: [firmId] });
  });

  it("moveHere with a firm id that does not exist writes nothing and does not throw", () => {
    const db = openDb(":memory:");
    createIcp(db, body("Other"), T1);
    assert.equal(createIcp(db, body("New", { moveHere: [999] }), T2), "created");
    assert.deepEqual(excludedOf(db), { New: [], Other: [] });
  });

  it("create on a held name answers 'exists' and writes nothing anywhere, the firms to move included", () => {
    const db = openDb(":memory:");
    const firmId = addFirm(db, "Alpha", "Chemnitz");
    createIcp(db, body("Held"), T1);
    createIcp(db, body("Other"), T1);
    const before = rows(db);
    assert.equal(createIcp(db, body("Held", { excluded: [firmId], moveHere: [firmId] }), T2), "exists");
    assert.deepEqual(rows(db), before);
  });

  it("replace of an unknown name answers 'unknown' and writes nothing anywhere, the firms to move included", () => {
    const db = openDb(":memory:");
    const firmId = addFirm(db, "Alpha", "Chemnitz");
    createIcp(db, body("Other"), T1);
    const before = rows(db);
    assert.equal(replaceIcp(db, body("Gone", { moveHere: [firmId] })), "unknown");
    assert.deepEqual(rows(db), before);
  });

  describe("overlapOf", () => {
    const names = (db: DatabaseSync, over: Partial<IcpBody>): string[][] => overlapOf(db, body("Draft", over)).firms.map((entry) => entry.icps);

    it("lists a firm the new ICP takes that others take too, with their names in created order", () => {
      const db = openDb(":memory:");
      const shared = addFirm(db, "Alpha GmbH", "Chemnitz");
      addFirm(db, "Beta GmbH", "Leipzig");
      createIcp(db, body("Spät", { filter: filter({ cities: ["Chemnitz"] }) }), T2);
      createIcp(db, body("Früh"), T1);
      createIcp(db, body("Fern", { filter: filter({ cities: ["Leipzig"] }) }), T3);
      assert.deepEqual(overlapOf(db, body("Neu", { filter: filter({ cities: ["Chemnitz"] }) })), {
        firms: [{ id: shared, name: "Alpha GmbH", city: "Chemnitz", icps: ["Früh", "Spät"] }],
      });
    });

    it("does not list a firm the draft leaves out", () => {
      const db = openDb(":memory:");
      const left = addFirm(db, "Alpha", "Chemnitz");
      const kept = addFirm(db, "Beta", "Chemnitz");
      createIcp(db, body("A"), T1);
      assert.deepEqual(overlapOf(db, body("B", { excluded: [left] })).firms.map((entry) => entry.id), [kept]);
    });

    it("does not list a firm another ICP leaves out, because it defers to the draft", () => {
      const db = openDb(":memory:");
      const deferred = addFirm(db, "Alpha", "Chemnitz");
      const shared = addFirm(db, "Beta", "Chemnitz");
      createIcp(db, body("A", { excluded: [deferred] }), T1);
      assert.deepEqual(overlapOf(db, body("B")).firms.map((entry) => entry.id), [shared]);
    });

    it("editing a stored name: its own stored row is not 'another', and the body's list replaces the stored one", () => {
      const db = openDb(":memory:");
      const chemnitz = addFirm(db, "Alpha", "Chemnitz");
      const leipzig = addFirm(db, "Beta", "Leipzig");
      createIcp(db, body("A", { filter: filter({ cities: ["Chemnitz"] }), excluded: [chemnitz] }), T1);
      createIcp(db, body("B", { filter: filter({ cities: ["Leipzig"] }) }), T2);
      const widened = overlapOf(db, body("A", { filter: ANY }));
      assert.deepEqual(widened.firms, [{ id: leipzig, name: "Beta", city: "Leipzig", icps: ["B"] }]);
      assert.deepEqual(overlapOf(db, body("A", { filter: filter({ cities: ["Chemnitz"] }) })).firms, []);
    });

    it("sorts by name, a firm without a name last, a tie by id", () => {
      const db = openDb(":memory:");
      const zeta = addFirm(db, "Zeta", "Chemnitz");
      const nameless = addFirm(db, null, "Chemnitz");
      const umlaut = addFirm(db, "Ärger", "Chemnitz");
      const twinLowId = addFirm(db, "Beta", "Chemnitz");
      const twinHighId = addFirm(db, "Beta", "Chemnitz");
      createIcp(db, body("A"), T1);
      const sorted = overlapOf(db, body("B")).firms.map((entry) => entry.id);
      assert.deepEqual(sorted, [umlaut, twinLowId, twinHighId, zeta, nameless]);
    });

    it("lists nothing when no other ICP takes the firms, and ignores moveHere", () => {
      const db = openDb(":memory:");
      const firmId = addFirm(db, "Alpha", "Chemnitz");
      createIcp(db, body("A", { filter: filter({ cities: ["Leipzig"] }) }), T1);
      assert.deepEqual(names(db, {}), []);
      assert.deepEqual(names(db, { moveHere: [firmId] }), []);
    });

    it("writes nothing: the icp rows are the same after it", () => {
      const db = openDb(":memory:");
      const firmId = addFirm(db, "Alpha", "Chemnitz");
      createIcp(db, body("A"), T1);
      const before = rows(db);
      const companies = db.prepare("SELECT COUNT(*) AS n FROM company").get();
      overlapOf(db, body("A", { excluded: [firmId], moveHere: [firmId] }));
      overlapOf(db, body("New", { moveHere: [firmId] }));
      assert.deepEqual(rows(db), before);
      assert.deepEqual(db.prepare("SELECT COUNT(*) AS n FROM company").get(), companies);
    });
  });
});
