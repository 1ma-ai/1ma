import { describe, expect, it } from "vitest";
import {
  computeInitialNextRunAt,
  computeNextScheduledTime,
  validateOnceDefinition,
} from "./schedule-helpers.js";

describe("schedule helpers", () => {
  it.each([
    [
      "0 9 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T14:00:00.000Z",
    ],
    [
      "0 3 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T08:00:00.000Z",
    ],
    [
      "0 1 * * *",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T07:00:00.000Z",
    ],
    [
      "0 9 * * *",
      "America/New_York",
      "2027-03-13T16:00:00Z",
      "2027-03-14T13:00:00.000Z",
    ],
    [
      "0 9 * * *",
      "Europe/London",
      "2027-03-27T16:00:00Z",
      "2027-03-28T08:00:00.000Z",
    ],
    [
      "0 9 * * 0",
      "America/Chicago",
      "2027-03-13T16:00:00Z",
      "2027-03-14T14:00:00.000Z",
    ],
  ])(
    "keeps the spring-forward run for %s in %s",
    (cron, timezone, now, expected) => {
      const next = computeNextScheduledTime({
        cron,
        timezone,
        now: Date.parse(now),
      });
      expect(new Date(next).toISOString()).toBe(expected);
    },
  );

  it("validates and computes once triggers", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(() => validateOnceDefinition({ runAt: now, now })).toThrow(
      "One-shot run time must be in the future",
    );
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: true,
        now,
      }),
    ).toBe(now + 1_000);
    expect(
      computeInitialNextRunAt({
        trigger: { triggerType: "once", runAt: now + 1_000 },
        enabled: false,
        now,
      }),
    ).toBeNull();
  });
});
