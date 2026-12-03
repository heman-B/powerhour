// The ICP editor's rules: form state, the checks a server 400 would make, and the one-line summary. Pure, no React.
import type { FilterValue, IcpBody, IcpFilter, IcpOverlap, StartAnswer } from "../shared/types.ts";

export type TextDimension = "industries" | "states" | "cities" | "countries";

export interface DimensionInfo {
  key: TextDimension;
  one: keyof Omit<StartAnswer["values"]["missing"], "employees">; // also the key of the firms-without count
  many: string;
  heading: string;
  without: string; // "{n} firms without {without}"
}

export const DIMENSIONS: readonly DimensionInfo[] = [
  { key: "industries", one: "industry", many: "industries", heading: "Industry", without: "an industry" },
  { key: "states", one: "state", many: "states", heading: "State", without: "a state" },
  { key: "cities", one: "city", many: "cities", heading: "City", without: "a city" },
  { key: "countries", one: "country", many: "countries", heading: "Country", without: "a country" },
];

// The form as typed: bounds stay raw text until bodyFrom checks them.
export interface IcpDraft {
  name: string;
  employeesMin: string;
  employeesMax: string;
  industries: Set<string>;
  states: Set<string>;
  cities: Set<string>;
  countries: Set<string>;
  excluded: Set<number>; // company ids this ICP leaves to another ICP; only the ids still left out are kept
}

export function draftFrom(entry: { name: string; filter: IcpFilter; leftOut: readonly { id: number }[] } | null): IcpDraft {
  if (entry === null) {
    return {
      name: "",
      employeesMin: "",
      employeesMax: "",
      industries: new Set(),
      states: new Set(),
      cities: new Set(),
      countries: new Set(),
      excluded: new Set(),
    };
  }
  const { name, filter } = entry;
  return {
    excluded: new Set(entry.leftOut.map((firm) => firm.id)),
    name,
    employeesMin: filter.employeesMin === null ? "" : String(filter.employeesMin),
    employeesMax: filter.employeesMax === null ? "" : String(filter.employeesMax),
    industries: new Set(filter.industries),
    states: new Set(filter.states),
    cities: new Set(filter.cities),
    countries: new Set(filter.countries),
  };
}

// A stored filter can name a value no firm carries any more: it stays visible (0 firms) so it can be unticked, and stays in the body.
export function optionsOf(options: readonly FilterValue[], picked: ReadonlySet<string>): FilterValue[] {
  const stale = [...picked].filter((value) => !options.some((option) => option.value === value));
  return [...options, ...stale.map((value) => ({ value, firms: 0 }))];
}

export function allPicked(options: readonly FilterValue[], picked: ReadonlySet<string>): boolean {
  return options.length > 0 && options.every((option) => picked.has(option.value));
}

// Everything, or nothing when everything is already picked.
export function toggleAll(options: readonly FilterValue[], picked: ReadonlySet<string>): Set<string> {
  return allPicked(options, picked) ? new Set() : new Set(options.map((option) => option.value));
}

export function countFirms(count: number): string {
  return `${count} ${count === 1 ? "firm" : "firms"}`;
}

// null = empty input (open bound); "invalid" = not a whole number of 0 or more.
function boundOf(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d+$/.test(trimmed)) return "invalid";
  const value = Number(trimmed);
  return Number.isSafeInteger(value) ? value : "invalid";
}

function pickedInOrder(draft: IcpDraft, values: StartAnswer["values"], key: TextDimension): string[] {
  return optionsOf(values[key], draft[key])
    .filter((option) => draft[key].has(option.value))
    .map((option) => option.value);
}

// A string is the reason shown under the form: every refusal the server would make for the same input.
export function bodyFrom(draft: IcpDraft, values: StartAnswer["values"]): IcpBody | string {
  const name = draft.name.trim();
  if (name === "") return "Give the ICP a name.";
  const employeesMin = boundOf(draft.employeesMin);
  if (employeesMin === "invalid") return "Employees from must be a whole number of 0 or more, or empty.";
  const employeesMax = boundOf(draft.employeesMax);
  if (employeesMax === "invalid") return "Employees to must be a whole number of 0 or more, or empty.";
  if (employeesMin !== null && employeesMax !== null && employeesMin > employeesMax) {
    return "Employees from must not be larger than employees to.";
  }
  return {
    name,
    filter: {
      employeesMin,
      employeesMax,
      industries: pickedInOrder(draft, values, "industries"),
      states: pickedInOrder(draft, values, "states"),
      cities: pickedInOrder(draft, values, "cities"),
      countries: pickedInOrder(draft, values, "countries"),
    },
    excluded: ascending(draft.excluded),
    moveHere: [],
  };
}

function ascending(ids: Iterable<number>): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

export type OverlapChoice = "leave" | "move" | "both";

export function chooseAll(firms: IcpOverlap["firms"], choice: OverlapChoice): Map<number, OverlapChoice> {
  return new Map(firms.map((firm) => [firm.id, choice]));
}

// Leave out: the id joins excluded and leaves moveHere. Move here: the reverse (the two lists never share an id). Keep both: neither list changes.
export function withChoices(body: IcpBody, firms: IcpOverlap["firms"], choices: ReadonlyMap<number, OverlapChoice>): IcpBody | string {
  const excluded = new Set(body.excluded);
  const moveHere = new Set(body.moveHere);
  for (const firm of firms) {
    const choice = choices.get(firm.id);
    if (choice === undefined) return "Pick what happens to each firm that is in another ICP.";
    if (choice === "leave") {
      excluded.add(firm.id);
      moveHere.delete(firm.id);
    }
    if (choice === "move") {
      moveHere.add(firm.id);
      excluded.delete(firm.id);
    }
  }
  return { ...body, excluded: ascending(excluded), moveHere: ascending(moveHere) };
}

function employeesText(filter: IcpFilter): string {
  const { employeesMin: min, employeesMax: max } = filter;
  if (min === null && max === null) return "any size";
  if (min === null) return `up to ${max} employees`;
  if (max === null) return `from ${min} employees`;
  return `${min}–${max} employees`;
}

// One value shows itself, several show their count; an open dimension is left out (the size always shows).
function valuesText(dimension: DimensionInfo, values: readonly string[]): string[] {
  const [only] = values;
  if (only === undefined) return [];
  return [values.length === 1 ? only : `${values.length} ${dimension.many}`];
}

export function summary(filter: IcpFilter): string {
  return [employeesText(filter), ...DIMENSIONS.flatMap((dimension) => valuesText(dimension, filter[dimension.key]))].join(" · ");
}
