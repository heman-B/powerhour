import type { Daypart } from "../shared/types.ts";

// The only file that knows Europe/Berlin. Dates are "YYYY-MM-DD" Berlin dates, times are minutes since Berlin midnight.

export interface BerlinTime {
  date: string;
  weekday: number; // 1 = Monday … 7 = Sunday
  minutes: number;
}

export interface CallingHours {
  from: string; // "HH:MM"
  to: string;
}

const DAY_MS = 86_400_000;
const DEFAULT_HOURS: CallingHours = { from: "08:00", to: "18:00" };
const MIDDAY_FROM = 11 * 60;
const LATE_FROM = 14 * 60;

const berlinFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Berlin",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function berlinTime(at: Date): BerlinTime {
  const parts: Record<string, string> = {};
  for (const part of berlinFormat.formatToParts(at)) parts[part.type] = part.value;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, weekday: weekdayOf(date), minutes: Number(parts.hour) * 60 + Number(parts.minute) };
}

export function weekdayOf(date: string): number {
  const day = utcDate(date).getUTCDay();
  return day === 0 ? 7 : day;
}

// Anything before 11:00 is early and anything from 14:00 is late, so a calling-hours window wider than 08–18 still has a slot.
export function daypartOf(minutes: number): Daypart {
  if (minutes < MIDDAY_FROM) return "early";
  return minutes < LATE_FROM ? "midday" : "late";
}

// Calling hours are [from, to): 08:00 is in, 18:00 is out.
export function inCallingHours(minutes: number, hours: CallingHours | undefined): boolean {
  const window = hours ?? DEFAULT_HOURS;
  return minutes >= toMinutes(window.from) && minutes < toMinutes(window.to);
}

function toMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (match === null || Number(match[1]) > 23 || Number(match[2]) > 59) throw new Error(`calling hours must be "HH:MM", got "${hhmm}"`);
  return Number(match[1]) * 60 + Number(match[2]);
}

function utcDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  return isoDate(new Date(utcDate(date).getTime() + days * DAY_MS));
}

// Anonymous Gregorian algorithm (Meeus/Jones/Butcher).
function easterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// National holidays + Saxony's (Reformationstag, Buß- und Bettag). Regional-only ones (Fronleichnam) are left out.
export function holidays(year: number): Set<string> {
  const easter = easterSunday(year);
  const novemberTwentyThird = `${year}-11-23`;
  const daysBackToWednesday = ((weekdayOf(novemberTwentyThird) - 3 + 7) % 7) || 7;
  return new Set([
    `${year}-01-01`,
    addDays(easter, -2), // Karfreitag
    addDays(easter, 1), // Ostermontag
    `${year}-05-01`,
    addDays(easter, 39), // Christi Himmelfahrt
    addDays(easter, 50), // Pfingstmontag
    `${year}-10-03`,
    `${year}-10-31`, // Reformationstag
    addDays(novemberTwentyThird, -daysBackToWednesday), // Buß- und Bettag: the Wednesday before 23 Nov
    `${year}-12-25`,
    `${year}-12-26`,
  ]);
}

export function isBusinessDay(date: string): boolean {
  return weekdayOf(date) <= 5 && !holidays(Number(date.slice(0, 4))).has(date);
}

// The instant at which the Berlin wall clock shows `date` + `minutes`; a wall time that does not exist (the DST gap) is refused.
function berlinInstant(date: string, minutes: number): Date {
  const wallClockAsUtc = utcDate(date).getTime() + minutes * 60_000;
  for (const offsetMinutes of [60, 120]) {
    const candidate = new Date(wallClockAsUtc - offsetMinutes * 60_000);
    const shown = berlinTime(candidate);
    if (shown.date === date && shown.minutes === minutes) return candidate;
  }
  throw new Error(`${date} ${minutes} min after midnight does not exist in Berlin`);
}

// `at` itself when it lies inside calling hours on a business day, else the next opening of the calling hours.
export function nextCallingMoment(at: Date, hours?: CallingHours): Date {
  const window = hours ?? DEFAULT_HOURS;
  const now = berlinTime(at);
  if (isBusinessDay(now.date) && inCallingHours(now.minutes, window)) return at;
  let date = now.date;
  if (!(isBusinessDay(date) && now.minutes < toMinutes(window.from))) {
    do date = addDays(date, 1);
    while (!isBusinessDay(date));
  }
  return berlinInstant(date, toMinutes(window.from));
}

// Business days after `from`, up to and including `to`: Mon → Wed is 2.
export function businessDaysBetween(from: string, to: string): number {
  let count = 0;
  for (let day = addDays(from, 1); day <= to; day = addDays(day, 1)) if (isBusinessDay(day)) count += 1;
  return count;
}
