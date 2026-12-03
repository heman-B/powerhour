import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { addDays, berlinTime, businessDaysBetween, daypartOf, holidays, inCallingHours, isBusinessDay, nextCallingMoment, weekdayOf } from "./days.ts";

describe("berlinTime", () => {
  it("reads winter time as UTC+1: 07:00Z is 08:00 on Monday", () => {
    assert.deepEqual(berlinTime(new Date("2026-11-30T07:00:00Z")), { date: "2026-11-30", weekday: 1, minutes: 480 });
  });

  it("reads summer time as UTC+2: 06:00Z is 08:00", () => {
    assert.deepEqual(berlinTime(new Date("2026-07-15T06:00:00Z")), { date: "2026-07-15", weekday: 3, minutes: 480 });
  });

  it("moves to the next Berlin day when UTC is still the day before", () => {
    assert.deepEqual(berlinTime(new Date("2026-11-29T23:30:00Z")), { date: "2026-11-30", weekday: 1, minutes: 30 });
  });

  it("numbers Sunday 7", () => {
    assert.equal(weekdayOf("2026-11-29"), 7);
  });
});

describe("calling hours", () => {
  it("starts at 08:00 sharp: 07:59 is out, 08:00 is in", () => {
    assert.equal(inCallingHours(7 * 60 + 59, undefined), false);
    assert.equal(inCallingHours(8 * 60, undefined), true);
  });

  it("ends at 18:00: 17:59 is in, 18:00 is out", () => {
    assert.equal(inCallingHours(17 * 60 + 59, undefined), true);
    assert.equal(inCallingHours(18 * 60, undefined), false);
  });

  it("uses the ICP's own window when it has one", () => {
    const hours = { from: "09:30", to: "16:00" };
    assert.equal(inCallingHours(9 * 60 + 29, hours), false);
    assert.equal(inCallingHours(9 * 60 + 30, hours), true);
    assert.equal(inCallingHours(16 * 60, hours), false);
  });

  it("refuses a window that is not HH:MM", () => {
    assert.throws(() => inCallingHours(600, { from: "8am", to: "18:00" }), /HH:MM/);
    assert.throws(() => inCallingHours(600, { from: "08:00", to: "25:00" }), /HH:MM/);
  });
});

describe("dayparts", () => {
  it("splits early 08:00–11:00, midday 11:00–14:00, late 14:00–18:00", () => {
    assert.equal(daypartOf(8 * 60), "early");
    assert.equal(daypartOf(10 * 60 + 59), "early");
    assert.equal(daypartOf(11 * 60), "midday");
    assert.equal(daypartOf(13 * 60 + 59), "midday");
    assert.equal(daypartOf(14 * 60), "late");
    assert.equal(daypartOf(17 * 60 + 59), "late");
  });

  it("still names a daypart outside 08–18 (a wider ICP window)", () => {
    assert.equal(daypartOf(7 * 60), "early");
    assert.equal(daypartOf(19 * 60), "late");
  });
});

describe("holidays", () => {
  it("lists 11 days for 2027 with Easter Monday on 29 March", () => {
    const days = holidays(2027);
    assert.equal(days.size, 11);
    for (const day of ["2027-01-01", "2027-03-26", "2027-03-29", "2027-05-01", "2027-05-06", "2027-05-17", "2027-10-03", "2027-10-31", "2027-11-17", "2027-12-25", "2027-12-26"]) {
      assert.ok(days.has(day), day);
    }
  });

  it("computes the Easter-based days for 2026 and 2024", () => {
    for (const day of ["2026-04-03", "2026-04-06", "2026-05-14", "2026-05-25", "2024-03-29", "2024-04-01", "2024-05-09", "2024-05-20"]) {
      assert.ok(holidays(Number(day.slice(0, 4))).has(day), day);
    }
  });

  it("puts Buß- und Bettag on the Wednesday before 23 Nov, a full week back when 23 Nov is itself a Wednesday", () => {
    assert.ok(holidays(2026).has("2026-11-18")); // 23 Nov = Monday
    assert.ok(holidays(2024).has("2024-11-20")); // Saturday
    assert.ok(holidays(2025).has("2025-11-19")); // Sunday
    assert.ok(holidays(2022).has("2022-11-16")); // Wednesday
  });
});

describe("isBusinessDay", () => {
  it("is true on an ordinary weekday and false on Saturday and Sunday", () => {
    assert.equal(isBusinessDay("2026-11-30"), true);
    assert.equal(isBusinessDay("2026-11-28"), false);
    assert.equal(isBusinessDay("2026-11-29"), false);
  });

  it("is false on a national holiday: Easter Monday 2027, 3 Oct on a Monday, Christmas", () => {
    assert.equal(isBusinessDay("2027-03-29"), false);
    assert.equal(isBusinessDay("2022-10-03"), false);
    assert.equal(isBusinessDay("2026-12-25"), false);
  });

  it("is false on Saxony's Reformationstag (a Friday in 2025) and Buß- und Bettag 2026", () => {
    assert.equal(isBusinessDay("2025-10-31"), false);
    assert.equal(isBusinessDay("2025-10-30"), true);
    assert.equal(isBusinessDay("2026-11-18"), false);
    assert.equal(isBusinessDay("2026-11-17"), true);
  });

  it("is true on 24 Dec (not a holiday)", () => {
    assert.equal(isBusinessDay("2026-12-24"), true);
  });
});

describe("businessDaysBetween", () => {
  it("counts days after the first up to and including the second", () => {
    assert.equal(businessDaysBetween("2026-11-30", "2026-11-30"), 0);
    assert.equal(businessDaysBetween("2026-11-30", "2026-12-01"), 1);
    assert.equal(businessDaysBetween("2026-11-30", "2026-12-02"), 2);
  });

  it("skips the weekend: Friday to Monday is 1, to Tuesday 2", () => {
    assert.equal(businessDaysBetween("2026-11-27", "2026-11-30"), 1);
    assert.equal(businessDaysBetween("2026-11-27", "2026-12-01"), 2);
  });

  it("skips holidays: Thursday before Easter 2027 to the Tuesday after is 1", () => {
    assert.equal(businessDaysBetween("2027-03-25", "2027-03-30"), 1);
  });
});

describe("nextCallingMoment", () => {
  const at = (iso: string, hours?: { from: string; to: string }): string => nextCallingMoment(new Date(iso), hours).toISOString();

  it("keeps a moment that is already inside calling hours on a business day, seconds included", () => {
    assert.equal(at("2026-12-02T09:15:42.000Z"), "2026-12-02T09:15:42.000Z");
    assert.equal(at("2026-12-02T07:00:00.000Z"), "2026-12-02T07:00:00.000Z"); // 08:00 Berlin sharp is in
  });

  it("moves 07:59 to 08:00 the same day", () => {
    assert.equal(at("2026-12-02T06:59:00.000Z"), "2026-12-02T07:00:00.000Z");
  });

  it("moves 18:00 sharp (out) to 08:00 the next business day", () => {
    assert.equal(at("2026-12-02T17:00:00.000Z"), "2026-12-03T07:00:00.000Z");
  });

  it("moves a Friday evening and a Saturday to Monday 08:00", () => {
    assert.equal(at("2026-12-04T17:00:00.000Z"), "2026-12-07T07:00:00.000Z");
    assert.equal(at("2026-12-05T09:00:00.000Z"), "2026-12-07T07:00:00.000Z");
  });

  it("skips a national holiday and the weekend: 24 Dec evening goes to Monday 28 Dec", () => {
    assert.equal(at("2026-12-24T17:30:00.000Z"), "2026-12-28T07:00:00.000Z");
  });

  it("skips Easter Monday 2027 and lands on Tuesday in summer time (06:00Z = 08:00 Berlin)", () => {
    assert.equal(at("2027-03-27T10:00:00.000Z"), "2027-03-30T06:00:00.000Z");
  });

  it("opens at 06:00Z in summer time", () => {
    assert.equal(at("2026-07-17T17:00:00.000Z"), "2026-07-20T06:00:00.000Z");
  });

  it("opens at the ICP's own opening time", () => {
    assert.equal(at("2026-12-02T07:00:00.000Z", { from: "09:30", to: "16:00" }), "2026-12-02T08:30:00.000Z");
    assert.equal(at("2026-12-02T15:00:00.000Z", { from: "09:30", to: "16:00" }), "2026-12-03T08:30:00.000Z");
  });
});

describe("addDays", () => {
  it("steps over month and year ends", () => {
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2027-03-01", -1), "2027-02-28");
  });
});
