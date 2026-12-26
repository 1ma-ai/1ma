import { CronExpression } from "cron-parser";
import { describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS } from "../limits.js";
import { dueSlot, nextRunAfter, validateTrigger, type RoutineTrigger } from "./schedule.js";

const WARSAW = "Europe/Warsaw";
const at = (iso: string) => Date.parse(iso);
const schedule = (cron: string): RoutineTrigger => ({ type: "schedule", cron, timezone: WARSAW });

function runs(cron: string, from: string, count: number): string[] {
  const out: string[] = [];
  let after = at(from);
  for (let index = 0; index < count; index += 1) {
    after = nextRunAfter(schedule(cron), after)!;
    out.push(new Date(after).toISOString());
  }
  return out;
}

describe("a schedule at the clock changes in Europe/Warsaw", () => {
  it.each([
    ["2026", "2026-03-28T12:00:00Z", "2026-03-29T01:00:00.000Z", "2026-03-30T00:30:00.000Z"],
    ["2027", "2027-03-27T12:00:00Z", "2027-03-28T01:00:00.000Z", "2027-03-29T00:30:00.000Z"],
  ])("runs a skipped spring time once, right after the gap (%s)", (_, from, gapEnd, nextDay) => {
    expect(runs("30 2 * * *", from, 2)).toEqual([gapEnd, nextDay]);
  });

  it("runs every time inside the spring gap once, at its end", () => {
    expect(runs("0,15,30,45 2 * * *", "2026-03-28T12:00:00Z", 2)).toEqual([
      "2026-03-29T01:00:00.000Z",
      "2026-03-30T00:00:00.000Z",
    ]);
  });

  it.each([
    ["2026", "2026-10-24T12:00:00Z", "2026-10-25T00:30:00.000Z", "2026-10-26T01:30:00.000Z"],
    ["2027", "2027-10-30T12:00:00Z", "2027-10-31T00:30:00.000Z", "2027-11-01T01:30:00.000Z"],
  ])("runs a repeated autumn time once (%s)", (_, from, first, nextDay) => {
    expect(runs("30 2 * * *", from, 2)).toEqual([first, nextDay]);
  });

  it("keeps an hour between hourly runs through both changes", () => {
    expect(runs("0 * * * *", "2026-03-28T23:30:00Z", 3)).toEqual([
      "2026-03-29T00:00:00.000Z",
      "2026-03-29T01:00:00.000Z",
      "2026-03-29T02:00:00.000Z",
    ]);
    expect(runs("0 * * * *", "2026-10-24T23:30:00Z", 4)).toEqual([
      "2026-10-25T00:00:00.000Z",
      "2026-10-25T01:00:00.000Z",
      "2026-10-25T02:00:00.000Z",
      "2026-10-25T03:00:00.000Z",
    ]);
  });

  it.each([
    "2026-03-29T00:40:00Z",
    "2026-10-25T00:40:00Z",
    "2027-03-28T00:40:00Z",
    "2027-10-31T00:40:00Z",
  ])("keeps 15 minutes between quarter-hour runs (%s)", (from) => {
    const times = runs("*/15 * * * *", from, 6).map(at);
    expect(times.slice(1).map((time, index) => time - times[index]!)).toEqual(
      Array(5).fill(15 * 60_000),
    );
  });
});

describe("a schedule is refused", () => {
  const now = at("2026-12-08T10:00:00Z");
  it.each([
    ["*/10 * * * *", /15 minutes/],
    ["0,10 9 * * *", /15 minutes/],
    ["55 23 * * *", null],
    ["0,50 0,23 * * *", /15 minutes/],
    ["0 9 30 * *", /1 to 28/],
    ["0 9 1,29 * *", /1 to 28/],
    ["0 9 28 * *", null],
    ["0 9 L * *", null],
    ["H 9 * * *", /H/],
    ["0 9 * * THU", null],
    ["0 9 * * 5L", /plain days/],
    ["0 9 * * 1#1", /plain days/],
    ["0 9 * * MON-FRI", null],
    ["0 9 * *", /5 fields/],
    ["10,50 1,2 * * *", /15 minutes/],
    ["10,50 1,2 26 3 *", /15 minutes/],
    ["10,50 1,2 * * SUN", /15 minutes/],
    ["*/15 * * * *", null],
    ["0 * * * *", null],
  ])("%s", (cron, refused) => {
    const check = () => validateTrigger(schedule(cron), now);
    if (refused === null) expect(check).not.toThrow();
    else expect(check).toThrow(refused);
  });

  it("when the spring change brings two runs closer than 15 minutes", () => {
    expect(() => validateTrigger(schedule("10,50 1,2 * * *"), at("2026-03-01T10:00:00Z"))).toThrow(
      /15 minutes/,
    );
    expect(() =>
      validateTrigger(schedule("10,50 1 * * *"), at("2026-03-01T10:00:00Z")),
    ).not.toThrow();
  });

  it("in an unknown zone", () => {
    expect(() =>
      validateTrigger({ type: "schedule", cron: "0 9 * * *", timezone: "Mars/Olympus" }, now),
    ).toThrow(/timezone/i);
  });

  it("once in the past", () => {
    expect(() => validateTrigger({ type: "once", runAt: now }, now)).toThrow(/future/);
  });
});

describe("checking a batch of schedules", () => {
  const now = at("2026-12-08T10:00:00Z");

  it("checks the runs next to a clock change without replaying days of quarter-hour runs", () => {
    const next = vi.spyOn(CronExpression.prototype, "next");
    try {
      for (const cron of ["*/15 * * * *", "5-59/15 * * * *", "15,45 1,2 * * *"])
        validateTrigger(schedule(cron), now);
      expect(() => validateTrigger(schedule("10,50 1,2 * * *"), now)).toThrow(/15 minutes/);
      expect(next.mock.calls.length).toBeLessThan(32);
    } finally {
      next.mockRestore();
    }
  });

  it("shares the zone scan while keeping the exact open start and inclusive 366-day end", () => {
    // These two spring changes are 371 days apart.
    const start = at("2029-03-25T01:00:00Z");
    const end = at("2030-03-31T01:00:00Z") - 366 * DAY_MS;
    for (const [boundary, enters] of [
      [start, false],
      [end, true],
    ] as const) {
      const check = (time: number) => validateTrigger(schedule("10,50 1,2 * * *"), time);
      validateTrigger(schedule("0 9 * * 1"), boundary - 1);
      const parts = vi.spyOn(Intl.DateTimeFormat.prototype, "formatToParts");
      try {
        expect(() => check(enters ? boundary - 1 : boundary)).not.toThrow();
        expect(() => check(enters ? boundary : boundary - 1)).toThrow(/15 minutes/);
        expect(parts.mock.calls.length).toBeLessThan(500);
      } finally {
        parts.mockRestore();
      }
    }
  });

  it("reuses the result for a half-hour shift without sharing it with another schedule", () => {
    const timezone = "Australia/Lord_Howe";
    const check = (cron: string) => validateTrigger({ type: "schedule", cron, timezone }, now);
    check("15,45 1,2 * * *");
    expect(() => check("10,50 1,2 * * *")).toThrow(/15 minutes/);
    const next = vi.spyOn(CronExpression.prototype, "next");
    try {
      check("15,45 1,2 * * *");
      expect(() => check("10,50 1,2 * * *")).toThrow(/15 minutes/);
      expect(next).not.toHaveBeenCalled();
    } finally {
      next.mockRestore();
    }
  });
});

describe("after downtime", () => {
  it("three missed hourly slots give one run, of the latest", () => {
    const hourly = schedule("0 * * * *");
    expect(dueSlot(hourly, at("2026-12-08T07:00:00Z"), at("2026-12-08T10:20:00Z"))).toEqual({
      scheduledFor: at("2026-12-08T10:00:00Z"),
      missed: false,
      next: at("2026-12-08T11:00:00Z"),
    });
  });

  it("a slot later than its interval is missed", () => {
    const hourly = schedule("0 * * * *");
    expect(dueSlot(hourly, at("2026-12-08T10:00:00Z"), at("2026-12-08T10:59:00Z"))?.missed).toBe(
      false,
    );
    const weekly = schedule("0 9 * * 1");
    expect(dueSlot(weekly, at("2026-12-07T08:00:00Z"), at("2026-12-09T08:00:00Z"))).toEqual({
      scheduledFor: at("2026-12-07T08:00:00Z"),
      missed: true,
      next: at("2026-12-14T08:00:00Z"),
    });
  });

  it("catches up a weekly run within 24 hours, not later", () => {
    const weekly = schedule("0 9 * * 1");
    const slot = at("2026-12-07T08:00:00Z");
    expect(dueSlot(weekly, slot, slot + 23 * HOUR_MS)?.missed).toBe(false);
    expect(dueSlot(weekly, slot, slot + 24 * HOUR_MS)?.missed).toBe(true);
  });

  it("a slot not yet due is nothing", () => {
    expect(
      dueSlot(schedule("0 * * * *"), at("2026-12-08T11:00:00Z"), at("2026-12-08T10:59:59Z")),
    ).toBeNull();
  });

  it("a one-time run is caught up within a day and has no next time", () => {
    const runAt = at("2026-12-08T09:00:00Z");
    expect(dueSlot({ type: "once", runAt }, runAt, runAt + HOUR_MS)).toEqual({
      scheduledFor: runAt,
      missed: false,
      next: null,
    });
    expect(dueSlot({ type: "once", runAt }, runAt, runAt + 25 * HOUR_MS)?.missed).toBe(true);
  });
});
