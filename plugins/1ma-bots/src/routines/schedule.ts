import { CronExpressionParser, type CronExpression } from "cron-parser";
import { BotsError } from "../errors.js";
import { DAY_MS, HOUR_MS } from "../limits.js";
import { agentText } from "../../strings.js";
import { webhookFiltersProblem, type WebhookWhere } from "./orca/webhook-matcher.js";
import { computeNextScheduledTime, validateScheduleDefinition } from "./schedule-helpers.js";

export const EVENTS_PER_HOUR_DEFAULT = 10;
export const EVENTS_PER_HOUR_MAX = 60;

// Which deliveries wake the bot and the fields it sees; null while the
// routine is in setup and collects samples.
export interface EventFilter {
  where?: WebhookWhere[];
  textContains?: string;
  pick: string[];
}

// The webhook 1ma installed in a GitHub repository, and the key it was
// installed with: the routine is connected while that key is its own.
export interface GitHubHook {
  repo: string;
  id: number;
  keyId: string;
}

// A webhook 1ma could not remove from a repository, and why.
export interface GitHubLeft {
  repo: string;
  reason: string;
}

export type EventSignature =
  | { scheme: "none" }
  | { scheme: "standard-webhooks"; keyOrigin: "made" | "imported"; keyId?: string }
  // repo and events are what the routine should receive; hook is what is
  // installed in GitHub, kept until GitHub confirms it is gone.
  | {
      scheme: "github";
      keyId?: string;
      repo: string;
      events: string[];
      hook: GitHubHook | null;
      // Repositories the routine moved away from whose webhooks are not
      // known to be gone yet.
      leaving?: string[];
    };

export interface EventTrigger {
  type: "event";
  // SHA-256 of the address's token; the token itself is shown once.
  tokenHash: string | null;
  issuedAt: number | null;
  signature: EventSignature;
  filter: EventFilter | null;
  maxPerHour: number;
  // Samples are taken until then while the routine is in setup.
  setupUntil: number | null;
  // The owner's Yes on a card that said the runs have full access.
  fullAccessConfirmed: boolean;
}

export type RoutineTrigger =
  | { type: "schedule"; cron: string; timezone: string }
  | { type: "once"; runAt: number; timezone?: string }
  | EventTrigger;

const MINUTE_MS = 60_000;
export const MIN_INTERVAL_MS = 15 * MINUTE_MS;
export const CATCH_UP_MAX_MS = DAY_MS;
const LAST_DAY_SAFE = 28;
// A clock change moves local time by at most an hour; three cover every zone.
const SHIFT_SEARCH_MS = 3 * HOUR_MS;
// Past this, a slot is late beyond any catch-up window.
const LOOK_BACK_MS = CATCH_UP_MAX_MS + 2 * HOUR_MS;
const SLOTS_SCANNED_MAX = 10_000;
const YEAR_MS = 366 * DAY_MS;
const HASHED = /(^|[\s,])H(?=$|[\s,/(])/iu;

function parse(cron: string, timezone: string): CronExpression {
  return CronExpressionParser.parse(cron, { tz: timezone });
}

function refuse(error: unknown): never {
  throw new BotsError("invalid", error instanceof Error ? error.message : String(error));
}

function minutesOfDay(expression: CronExpression): number[] {
  const { minute, hour } = expression.fields;
  return hour.values.flatMap((h) => minute.values.map((m) => h * 60 + m)).sort((a, b) => a - b);
}

// Day-of-week as "the last Friday" (5L) or "the first Monday" (1#1).
export function lastOrNthWeekday(cron: string): boolean {
  return /[L#]/iu.test(cron.trim().split(/\s+/u)[4] ?? "");
}

function validateEvent(trigger: EventTrigger): void {
  const { maxPerHour, filter } = trigger;
  if (!Number.isInteger(maxPerHour) || maxPerHour < 1 || maxPerHour > EVENTS_PER_HOUR_MAX)
    throw new BotsError("invalid", agentText.routines.perHour(EVENTS_PER_HOUR_MAX));
  if (filter === null) return;
  const problem = webhookFiltersProblem(filter);
  if (problem !== null) throw new BotsError("invalid", problem);
}

export function validateTrigger(trigger: RoutineTrigger, now: number): void {
  if (trigger.type === "event") {
    validateEvent(trigger);
    return;
  }
  if (trigger.type === "once") {
    if (!Number.isFinite(trigger.runAt) || trigger.runAt <= now)
      throw new BotsError("invalid", agentText.routines.onceInPast);
    if (trigger.timezone !== undefined)
      try {
        validateScheduleDefinition({ cron: "0 0 * * *", timezone: trigger.timezone });
      } catch (error) {
        refuse(error);
      }
    return;
  }
  const { cron, timezone } = trigger;
  try {
    validateScheduleDefinition({ cron, timezone });
  } catch (error) {
    refuse(error);
  }
  if (HASHED.test(cron)) throw new BotsError("invalid", agentText.routines.hashed);
  if (lastOrNthWeekday(cron)) throw new BotsError("invalid", agentText.routines.plainWeekdays);
  const expression = parse(cron, timezone);
  const days = expression.fields.dayOfMonth;
  const lastDayOnly = days.values.length === 1 && days.values[0] === "L";
  if (
    !days.isWildcard &&
    !lastDayOnly &&
    !days.values.every((day) => day !== "L" && day <= LAST_DAY_SAFE)
  )
    throw new BotsError("invalid", agentText.routines.monthDay);
  const times = minutesOfDay(expression);
  const gaps = times.map((time, index) =>
    index === 0 ? time + 24 * 60 - times.at(-1)! : time - times[index - 1]!,
  );
  if (
    Math.min(...gaps) * MINUTE_MS < MIN_INTERVAL_MS ||
    tooCloseAtClockChange(cron, timezone, now, times)
  )
    throw new BotsError("invalid", agentText.routines.minInterval(MIN_INTERVAL_MS / MINUTE_MS));
}

// A spring change runs the skipped times when the gap ends, which can bring
// two runs closer than the minimum. The times of day are checked around each
// change of the coming year as they will happen, on every day: a date in the
// expression meets a change in some later year.
function tooCloseAtClockChange(
  cron: string,
  timezone: string,
  now: number,
  times: number[],
): boolean {
  const [minutes, hours] = cron.trim().split(/\s+/u);
  const daily = `${minutes} ${hours} * * *`;
  // cron-parser can also expand H inside a range on each parse.
  const fixedTimes = daily.includes("H") ? null : times;
  for (const change of clockChanges(timezone, now)) {
    let tooClose = change.results.get(daily);
    if (tooClose === undefined) {
      tooClose = hasShortInterval(daily, timezone, fixedTimes, change);
      if (fixedTimes) remember(change.results, daily, tooClose);
    }
    if (tooClose) return true;
  }
  return false;
}

interface ClockChange {
  at: number;
  before: number;
  after: number;
  results: Map<string, boolean>;
}

function hasShortInterval(
  daily: string,
  timezone: string,
  times: number[] | null,
  change: ClockChange,
): boolean {
  const { at, before, after } = change;
  const local = at + before * MINUTE_MS;
  const wholeHour = times !== null && local % HOUR_MS === 0 && Math.abs(after - before) === 60;
  let previous: number | null = null;
  if (wholeHour) {
    // At a constant offset the daily gaps were already checked, including
    // midnight. Resume at the last slot before the jump, on the old clock.
    const minute = (local - Math.floor(local / DAY_MS) * DAY_MS) / MINUTE_MS;
    const last = times.findLast((time) => time < minute) ?? times.at(-1)! - 24 * 60;
    const slot = at - (minute - last) * MINUTE_MS;
    if (slot > at - DAY_MS) previous = slot;
  }
  // Keep the full parser walk for irregular shifts. For a whole hour,
  // only the crossing and a run moved to the gap end can shorten a gap.
  for (
    let run = nextScheduled(daily, timezone, previous ?? at - DAY_MS);
    run <= at + DAY_MS;
    run = nextScheduled(daily, timezone, run)
  ) {
    if (previous !== null && run - previous < MIN_INTERVAL_MS) return true;
    if (wholeHour && run >= at + MIN_INTERVAL_MS) break;
    previous = run;
  }
  return false;
}

interface Zone {
  format: Intl.DateTimeFormat;
  window?: { day: number; changes: ClockChange[] };
}

const zones = new Map<string, Zone>();
const CACHE_LIMIT = 32;

function remember<T>(cache: Map<string, T>, key: string, value: T): void {
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

function zoneFor(timezone: string): Zone {
  let zone = zones.get(timezone);
  if (zone === undefined) {
    zone = {
      format: new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" }),
    };
    remember(zones, timezone, zone);
  }
  return zone;
}

function clockChanges(timezone: string, from: number): ClockChange[] {
  const zone = zoneFor(timezone);
  const day = Math.floor(from / DAY_MS) * DAY_MS;
  if (zone.window?.day !== day) {
    // Cover every start on this UTC day, then select the exact (from, end]
    // for each validation, including a change on the last day.
    const changes: ClockChange[] = [];
    let before = offsetMinutes(timezone, day);
    for (let at = day + SHIFT_SEARCH_MS; at <= day + YEAR_MS + DAY_MS; at += SHIFT_SEARCH_MS) {
      const after = offsetMinutes(timezone, at);
      if (after !== before)
        changes.push({
          at: offsetChangeBefore(timezone, at) ?? at,
          before,
          after,
          results: new Map(),
        });
      before = after;
    }
    zone.window = { day, changes };
  }
  return zone.window.changes.filter(({ at }) => at > from && at <= from + YEAR_MS);
}

function offsetMinutes(timezone: string, at: number): number {
  const { format } = zoneFor(timezone);
  const name = format
    .formatToParts(new Date(at))
    .find((part) => part.type === "timeZoneName")!.value;
  const match = /GMT([+-])(\d{2}):(\d{2})/u.exec(name);
  if (match === null) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

// The first instant on the new offset, when the offset changed in the hours
// before `at`.
function offsetChangeBefore(timezone: string, at: number): number | null {
  let low = at - SHIFT_SEARCH_MS;
  let high = at;
  const after = offsetMinutes(timezone, high);
  if (offsetMinutes(timezone, low) === after) return null;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (offsetMinutes(timezone, middle) === after) high = middle;
    else low = middle;
  }
  return high;
}

// cron-parser moves a local time the spring change skips by the size of the
// change (02:30 to 03:30); such a slot runs once, when the gap ends.
function nextScheduled(cron: string, timezone: string, after: number): number {
  const expression = parse(cron, timezone);
  let from = after;
  for (let scanned = 0; scanned < SLOTS_SCANNED_MAX; scanned += 1) {
    const candidate = computeNextScheduledTime({ cron, timezone, now: from });
    if (expression.includesDate(new Date(candidate))) return candidate;
    const gapEnd = offsetChangeBefore(timezone, candidate);
    if (gapEnd === null) return candidate;
    if (gapEnd > after) return gapEnd;
    from = candidate;
  }
  throw new Error(`No time of ${cron} in ${timezone} after ${new Date(after).toISOString()}`);
}

export function nextRunAfter(trigger: RoutineTrigger, after: number): number | null {
  if (trigger.type === "event") return null;
  if (trigger.type === "once") return trigger.runAt > after ? trigger.runAt : null;
  return nextScheduled(trigger.cron, trigger.timezone, after);
}

export type DueSlot = {
  // The latest slot that came due; the earlier ones collapse into it.
  scheduledFor: number;
  missed: boolean;
  next: number | null;
};

export function dueSlot(trigger: RoutineTrigger, nextRunAt: number, now: number): DueSlot | null {
  if (nextRunAt > now || trigger.type === "event") return null;
  if (trigger.type === "once") {
    return { scheduledFor: nextRunAt, missed: now - nextRunAt >= CATCH_UP_MAX_MS, next: null };
  }
  let latest = nextRunAt;
  let next = nextRunAfter(trigger, Math.max(nextRunAt, now - LOOK_BACK_MS))!;
  for (let scanned = 0; next <= now && scanned < SLOTS_SCANNED_MAX; scanned += 1) {
    latest = next;
    next = nextRunAfter(trigger, next)!;
  }
  const window = Math.min(next - latest, CATCH_UP_MAX_MS);
  return { scheduledFor: latest, missed: now - latest >= window, next };
}
