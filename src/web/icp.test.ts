import assert from "node:assert/strict";
import { test } from "node:test";
import type { IcpBody, IcpFilter, IcpOverlap, StartAnswer } from "../shared/types.ts";
import type { IcpDraft, OverlapChoice } from "./icp.ts";
import { allPicked, bodyFrom, chooseAll, countFirms, draftFrom, optionsOf, summary, toggleAll, withChoices } from "./icp.ts";

const VALUES: StartAnswer["values"] = {
  industries: [
    { value: "Elektro", firms: 4 },
    { value: "Metall", firms: 9 },
  ],
  states: [
    { value: "NRW", firms: 3 },
    { value: "Sachsen", firms: 21 },
  ],
  cities: [
    { value: "Chemnitz", firms: 5 },
    { value: "Dresden", firms: 8 },
    { value: "Leipzig", firms: 8 },
  ],
  countries: [{ value: "DE", firms: 24 }],
  missing: { industry: 0, state: 0, city: 0, country: 0, employees: 0 },
};

const ANY: IcpFilter = { employeesMin: null, employeesMax: null, industries: [], states: [], cities: [], countries: [] };

const LEFT_OUT_FIRMS: StartAnswer["icps"][number]["leftOut"] = [
  { id: 31, name: "Muster Wohnungsbaugesellschaft mbH & Co. KG", city: "Bautzen" },
  { id: 7, name: null, city: null },
];

const OVERLAP_FIRMS: IcpOverlap["firms"] = [
  { id: 4, name: "Alpha GmbH", city: "Leipzig", icps: ["Sachsen"] },
  { id: 9, name: "Beta AG", city: null, icps: ["Sachsen", "Metall"] },
  { id: 15, name: null, city: "Dresden", icps: ["Metall"] },
];

const BASE_BODY: IcpBody = { name: "Leipzig", filter: ANY, excluded: [], moveHere: [] };

function chosen(...choices: [number, OverlapChoice][]): Map<number, OverlapChoice> {
  return new Map(choices);
}

function blank(overrides: Partial<IcpDraft> = {}): IcpDraft {
  return { ...draftFrom(null), name: "Sachsen", ...overrides };
}

test("bodyFrom turns a full draft into the exact IcpBody, name trimmed", () => {
  const draft = blank({
    name: "  Sachsen 50–250  ",
    employeesMin: " 50 ",
    employeesMax: "250",
    industries: new Set(["Metall", "Elektro"]),
    states: new Set(["Sachsen"]),
    cities: new Set(["Leipzig"]),
    countries: new Set(["DE"]),
  });
  assert.deepEqual(bodyFrom(draft, VALUES), {
    name: "Sachsen 50–250",
    filter: {
      employeesMin: 50,
      employeesMax: 250,
      industries: ["Elektro", "Metall"],
      states: ["Sachsen"],
      cities: ["Leipzig"],
      countries: ["DE"],
    },
    excluded: [],
    moveHere: [],
  });
});

test("bodyFrom refuses an empty name and a name of spaces", () => {
  assert.equal(bodyFrom(blank({ name: "" }), VALUES), "Give the ICP a name.");
  assert.equal(bodyFrom(blank({ name: "   " }), VALUES), "Give the ICP a name.");
});

test("bodyFrom refuses a bound that is not a whole number of 0 or more", () => {
  for (const bad of ["-1", "2.5", "abc", "1e3", "99999999999999999999"]) {
    assert.equal(bodyFrom(blank({ employeesMin: bad }), VALUES), "Employees from must be a whole number of 0 or more, or empty.", `from ${bad}`);
    assert.equal(bodyFrom(blank({ employeesMax: bad }), VALUES), "Employees to must be a whole number of 0 or more, or empty.", `to ${bad}`);
  }
});

test("bodyFrom accepts 0 as a bound", () => {
  const body = bodyFrom(blank({ employeesMin: "0", employeesMax: "0" }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : [body.filter.employeesMin, body.filter.employeesMax], [0, 0]);
});

test("bodyFrom refuses a minimum larger than the maximum, accepts equal bounds", () => {
  assert.equal(bodyFrom(blank({ employeesMin: "251", employeesMax: "250" }), VALUES), "Employees from must not be larger than employees to.");
  assert.equal(typeof bodyFrom(blank({ employeesMin: "250", employeesMax: "250" }), VALUES), "object");
});

test("bodyFrom reads empty bounds as null", () => {
  const body = bodyFrom(blank({ employeesMin: "", employeesMax: "  " }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : [body.filter.employeesMin, body.filter.employeesMax], [null, null]);
});

test("bodyFrom sends picked values in the order of values, not the order of the ticks", () => {
  const body = bodyFrom(blank({ cities: new Set(["Leipzig", "Chemnitz", "Dresden"]) }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : body.filter.cities, ["Chemnitz", "Dresden", "Leipzig"]);
});

test("bodyFrom keeps a picked value no firm carries any more, after the listed ones", () => {
  const body = bodyFrom(blank({ cities: new Set(["Zwickau", "Dresden"]) }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : body.filter.cities, ["Dresden", "Zwickau"]);
});

test("draftFrom a stored ICP round-trips through bodyFrom to the same filter", () => {
  const filter: IcpFilter = {
    employeesMin: 50,
    employeesMax: null,
    industries: ["Metall"],
    states: ["Sachsen"],
    cities: ["Chemnitz", "Leipzig"],
    countries: [],
  };
  assert.deepEqual(bodyFrom(draftFrom({ name: "Sachsen", filter, leftOut: [] }), VALUES), { name: "Sachsen", filter, excluded: [], moveHere: [] });
  assert.deepEqual(bodyFrom(draftFrom({ name: "Alle", filter: ANY, leftOut: [] }), VALUES), { name: "Alle", filter: ANY, excluded: [], moveHere: [] });
});

test("draftFrom takes the ids of the left-out firms into excluded", () => {
  const draft = draftFrom({ name: "Leipzig", filter: ANY, leftOut: LEFT_OUT_FIRMS });
  assert.deepEqual([...draft.excluded].sort((a, b) => a - b), [7, 31]);
});

test("draftFrom a new ICP has no excluded firms", () => {
  assert.equal(draftFrom(null).excluded.size, 0);
});

test("bodyFrom sends excluded in ascending order and moveHere empty", () => {
  const body = bodyFrom(blank({ excluded: new Set([31, 7, 12]) }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : [body.excluded, body.moveHere], [[7, 12, 31], []]);
});

test("draftFrom a stored ICP with left-out firms round-trips through bodyFrom to the same excluded ids", () => {
  const body = bodyFrom(draftFrom({ name: "Leipzig", filter: ANY, leftOut: LEFT_OUT_FIRMS }), VALUES);
  assert.deepEqual(typeof body === "string" ? null : body.excluded, [7, 31]);
});

test("unticking a left-out firm removes its id from the next body", () => {
  const draft = draftFrom({ name: "Leipzig", filter: ANY, leftOut: LEFT_OUT_FIRMS });
  draft.excluded.delete(31);
  const body = bodyFrom(draft, VALUES);
  assert.deepEqual(typeof body === "string" ? null : body.excluded, [7]);
});

test("draftFrom null is an empty form", () => {
  const draft = draftFrom(null);
  assert.equal(draft.name, "");
  assert.equal(draft.employeesMin, "");
  assert.equal(draft.employeesMax, "");
  assert.equal(draft.industries.size + draft.states.size + draft.cities.size + draft.countries.size, 0);
});

test("draftFrom copies the stored lists: editing the form never changes the stored filter", () => {
  const filter: IcpFilter = { ...ANY, cities: ["Dresden"] };
  draftFrom({ name: "x", filter, leftOut: [] }).cities.add("Leipzig");
  assert.deepEqual(filter.cities, ["Dresden"]);
});

test("summary of a filter with every dimension open is the size alone", () => {
  assert.equal(summary(ANY), "any size");
});

test("summary shows both bounds as a range", () => {
  assert.equal(summary({ ...ANY, employeesMin: 50, employeesMax: 250 }), "50–250 employees");
});

test("summary shows an open upper bound as from, an open lower bound as up to", () => {
  assert.equal(summary({ ...ANY, employeesMin: 50 }).split(" · ")[0], "from 50 employees");
  assert.equal(summary({ ...ANY, employeesMax: 250 }).split(" · ")[0], "up to 250 employees");
});

test("summary names a single value and counts several", () => {
  assert.equal(
    summary({ employeesMin: 50, employeesMax: 250, industries: ["Metall", "Elektro"], states: ["Sachsen"], cities: [], countries: ["DE"] }),
    "50–250 employees · 2 industries · Sachsen · DE",
  );
  assert.equal(summary({ ...ANY, cities: ["Chemnitz", "Dresden", "Leipzig"] }), "any size · 3 cities");
});

test("optionsOf lists the stale picked values with 0 firms after the listed ones", () => {
  assert.deepEqual(optionsOf(VALUES.countries, new Set(["AT", "DE"])), [
    { value: "DE", firms: 24 },
    { value: "AT", firms: 0 },
  ]);
});

test("toggleAll picks everything, and picks nothing once everything is picked", () => {
  const all = toggleAll(VALUES.cities, new Set(["Dresden"]));
  assert.deepEqual([...all], ["Chemnitz", "Dresden", "Leipzig"]);
  assert.equal(allPicked(VALUES.cities, all), true);
  assert.equal(toggleAll(VALUES.cities, all).size, 0);
});

test("allPicked is false for a group with no values", () => {
  assert.equal(allPicked([], new Set()), false);
  assert.equal(toggleAll([], new Set()).size, 0);
});

test("countFirms writes 1 firm and N firms", () => {
  assert.equal(countFirms(1), "1 firm");
  assert.equal(countFirms(0), "0 firms");
  assert.equal(countFirms(13), "13 firms");
});

const PICK_EACH = "Pick what happens to each firm that is in another ICP.";

function listsOf(result: IcpBody | string): [number[], number[]] | string {
  return typeof result === "string" ? result : [result.excluded, result.moveHere];
}

test("withChoices puts a left-out firm into excluded and nowhere else", () => {
  assert.deepEqual(listsOf(withChoices(BASE_BODY, OVERLAP_FIRMS, chosen([4, "leave"], [9, "both"], [15, "both"]))), [[4], []]);
});

test("withChoices puts a moved firm into moveHere and nowhere else", () => {
  assert.deepEqual(listsOf(withChoices(BASE_BODY, OVERLAP_FIRMS, chosen([4, "both"], [9, "move"], [15, "both"]))), [[], [9]]);
});

test("withChoices keeps a firm in both ICPs by touching neither list", () => {
  assert.deepEqual(listsOf(withChoices(BASE_BODY, OVERLAP_FIRMS, chosen([4, "both"], [9, "both"], [15, "both"]))), [[], []]);
});

test("withChoices keeps both lists ascending whatever the order of the firms", () => {
  const body: IcpBody = { ...BASE_BODY, excluded: [20] };
  assert.deepEqual(listsOf(withChoices(body, [...OVERLAP_FIRMS].reverse(), chosen([4, "leave"], [9, "move"], [15, "leave"]))), [[4, 15, 20], [9]]);
});

test("withChoices names the missing pick when one firm has no choice", () => {
  assert.equal(withChoices(BASE_BODY, OVERLAP_FIRMS, chosen([4, "leave"], [9, "move"])), PICK_EACH);
  assert.equal(withChoices(BASE_BODY, OVERLAP_FIRMS, chosen()), PICK_EACH);
});

test("withChoices lists an id already in excluded once when the firm is left out again", () => {
  const body: IcpBody = { ...BASE_BODY, excluded: [4] };
  assert.deepEqual(listsOf(withChoices(body, OVERLAP_FIRMS, chosen([4, "leave"], [9, "both"], [15, "both"]))), [[4], []]);
});

test("withChoices takes a moved firm out of excluded, so the two lists never share an id", () => {
  const body: IcpBody = { ...BASE_BODY, excluded: [4, 9] };
  assert.deepEqual(listsOf(withChoices(body, OVERLAP_FIRMS, chosen([4, "move"], [9, "both"], [15, "both"]))), [[9], [4]]);
});

test("withChoices leaves the name and the filter of the body alone", () => {
  const body = withChoices(BASE_BODY, OVERLAP_FIRMS, chosen([4, "leave"], [9, "leave"], [15, "leave"]));
  assert.deepEqual(typeof body === "string" ? null : [body.name, body.filter], ["Leipzig", ANY]);
});

test("withChoices with nothing to choose returns the body's own lists", () => {
  assert.deepEqual(listsOf(withChoices({ ...BASE_BODY, excluded: [12, 3] }, [], chosen())), [[3, 12], []]);
});

test("chooseAll gives every firm the same choice, for each choice", () => {
  for (const choice of ["leave", "move", "both"] as const) {
    const all = chooseAll(OVERLAP_FIRMS, choice);
    assert.deepEqual([...all.keys()], [4, 9, 15]);
    assert.deepEqual([...new Set(all.values())], [choice]);
  }
  assert.equal(chooseAll([], "leave").size, 0);
});
