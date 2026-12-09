import { describe, expect, it } from "vitest";
import { scheduleInWords } from "./describe.js";

const zone = "Europe/Warsaw";
const cron = (expression: string) =>
  ({ type: "schedule", cron: expression, timezone: zone }) as const;

describe("a schedule in words", () => {
  it.each([
    ["*/15 * * * *", "en", "every 15 minutes (Europe/Warsaw)"],
    ["0 9 * * 1-5", "en", "on weekdays at 09:00 (Europe/Warsaw)"],
    ["30 8 * * 1", "ru", "по дням: понедельник в 08:30 (Europe/Warsaw)"],
    ["0 18 L * *", "en", "on the last day of the month at 18:00 (Europe/Warsaw)"],
    ["0 7 1,15 * *", "ru", "1, 15 числа каждого месяца в 07:00 (Europe/Warsaw)"],
    ["0 9 1 * 1", "en", "cron 0 9 1 * 1 (Europe/Warsaw)"],
    ["0 9 * * 5L", "en", "cron 0 9 * * 5L (Europe/Warsaw)"],
    ["0 9 * * 1#1", "ru", "cron 0 9 * * 1#1 (Europe/Warsaw)"],
  ] as const)("%s in %s", (expression, language, words) => {
    expect(scheduleInWords(cron(expression), language)).toBe(words);
  });

  it("names a one-time run in the owner's zone", () => {
    const runAt = Date.parse("2026-12-10T08:00:00Z");
    expect(scheduleInWords({ type: "once", runAt, timezone: zone }, "en")).toBe(
      "once, Dec 10, 2026, 9:00 AM (Europe/Warsaw)",
    );
  });
});
