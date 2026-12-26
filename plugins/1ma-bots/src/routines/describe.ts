import { CronExpressionParser } from "cron-parser";
import { lastOrNthWeekday, type RoutineTrigger } from "./schedule.js";

export type Language = "en" | "ru";

const SUNDAY = Date.UTC(2026, 0, 4);
const TIMES_LISTED_MAX = 8;

const pad = (value: number) => String(value).padStart(2, "0");
const clock = (minutes: number) => `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;

function names(language: Language, values: readonly number[], kind: "weekday" | "month") {
  const format = new Intl.DateTimeFormat(language, {
    [kind]: "long",
    timeZone: "UTC",
  } as Intl.DateTimeFormatOptions);
  return values
    .map((value) =>
      format.format(
        kind === "weekday" ? SUNDAY + value * 86_400_000 : Date.UTC(2026, value - 1, 15),
      ),
    )
    .join(", ");
}

function evenStep(values: readonly number[], size: number): number | null {
  if (values.length < 2 || values[0] !== 0) return null;
  const step = values[1]!;
  return size % step === 0 && values.every((value, index) => value === index * step) ? step : null;
}

function plural(language: Language, count: number, forms: readonly [string, string, string]) {
  if (language === "en") return count === 1 ? forms[0] : forms[1];
  const tens = count % 100;
  const ones = count % 10;
  if (tens >= 11 && tens <= 14) return forms[2];
  if (ones === 1) return forms[0];
  return ones >= 2 && ones <= 4 ? forms[1] : forms[2];
}

const words = {
  en: {
    once: (at: string) => `once, ${at}`,
    everyMinutes: (n: number) => `every ${n} ${plural("en", n, ["minute", "minutes", ""])}`,
    everyHour: (minute: number) => `every hour at :${pad(minute)}`,
    everyHours: (n: number, minute: number) => `every ${n} hours at :${pad(minute)}`,
    at: (times: string) => `at ${times}`,
    everyDay: "every day",
    weekdays: "on weekdays",
    onDays: (days: string) => `every ${days}`,
    lastDay: "on the last day of the month",
    monthDays: (days: string) => `on day ${days} of the month`,
    inMonths: (months: string) => `in ${months}`,
    onEvent: "when an event comes",
    inSetup: "when an event comes (setting up)",
  },
  ru: {
    once: (at: string) => `один раз, ${at}`,
    everyMinutes: (n: number) => `каждые ${n} ${plural("ru", n, ["минуту", "минуты", "минут"])}`,
    everyHour: (minute: number) => `каждый час в :${pad(minute)}`,
    everyHours: (n: number, minute: number) =>
      `каждые ${n} ${plural("ru", n, ["час", "часа", "часов"])} в :${pad(minute)}`,
    at: (times: string) => `в ${times}`,
    everyDay: "каждый день",
    weekdays: "по будням",
    onDays: (days: string) => `по дням: ${days}`,
    lastDay: "в последний день месяца",
    monthDays: (days: string) => `${days} числа каждого месяца`,
    inMonths: (months: string) => `в месяцы: ${months}`,
    onEvent: "когда приходит событие",
    inSetup: "когда приходит событие (настраивается)",
  },
} as const;

// A routine's times as a person reads them, in the routine's own zone; a
// schedule these words do not cover is shown as it is written.
export function scheduleInWords(trigger: RoutineTrigger, language: Language): string {
  return scheduleFormatter(language)(trigger);
}

// One formatter per response. Dates in the same zone share the locale data.
export function scheduleFormatter(language: Language) {
  const text = words[language];
  const dates = new Map<string, Intl.DateTimeFormat>();
  return (trigger: RoutineTrigger): string => {
    if (trigger.type === "once") {
      const timezone = trigger.timezone ?? "UTC";
      let formatter = dates.get(timezone);
      if (!formatter) {
        formatter = new Intl.DateTimeFormat(language, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: timezone,
        });
        dates.set(timezone, formatter);
      }
      return `${text.once(formatter.format(trigger.runAt))} (${timezone})`;
    }
    if (trigger.type === "event") return trigger.filter === null ? text.inSetup : text.onEvent;
    const written = `cron ${trigger.cron} (${trigger.timezone})`;
    try {
      const when = cronInWords(trigger.cron, trigger.timezone, language);
      return when === null ? written : `${when} (${trigger.timezone})`;
    } catch {
      return written;
    }
  };
}

function cronInWords(cron: string, timezone: string, language: Language): string | null {
  if (lastOrNthWeekday(cron)) return null;
  const text = words[language];
  const { fields } = CronExpressionParser.parse(cron, { tz: timezone });
  const minutes = fields.minute.values.map(Number);
  const hours = fields.hour.values.map(Number);
  const minuteStep = fields.hour.isWildcard ? evenStep(minutes, 60) : null;
  const hourStep = minutes.length === 1 ? evenStep(hours, 24) : null;
  let times: string;
  let interval = true;
  if (minuteStep !== null) times = text.everyMinutes(minuteStep);
  else if (fields.hour.isWildcard && minutes.length === 1) times = text.everyHour(minutes[0]!);
  else if (hourStep !== null) times = text.everyHours(hourStep, minutes[0]!);
  else if (hours.length * minutes.length <= TIMES_LISTED_MAX) {
    interval = false;
    times = text.at(
      hours
        .flatMap((hour) => minutes.map((minute) => hour * 60 + minute))
        .sort((a, b) => a - b)
        .map(clock)
        .join(", "),
    );
  } else return null;
  const dayOfMonth = fields.dayOfMonth;
  const weekdays = [...new Set(fields.dayOfWeek.values.map((day) => Number(day) % 7))].sort();
  let days: string;
  if (dayOfMonth.isWildcard && fields.dayOfWeek.isWildcard) days = text.everyDay;
  else if (!dayOfMonth.isWildcard && !fields.dayOfWeek.isWildcard) return null;
  else if (!fields.dayOfWeek.isWildcard)
    days =
      weekdays.join() === "1,2,3,4,5"
        ? text.weekdays
        : text.onDays(names(language, weekdays, "weekday"));
  else if (dayOfMonth.values.length === 1 && dayOfMonth.values[0] === "L") days = text.lastDay;
  else days = text.monthDays(dayOfMonth.values.join(", "));
  const months = fields.month.isWildcard
    ? ""
    : ` ${text.inMonths(names(language, fields.month.values.map(Number), "month"))}`;
  return interval && days === text.everyDay && months === "" ? times : `${days}${months} ${times}`;
}
