import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePrefersReducedMotion } from "@/components/ui/hooks/use-media-query";
import type { Expression, Look } from "./bots/contract.js";

const MINUTE = 60_000;
export const BORED_AFTER = 30 * MINUTE;
export const ASLEEP_AFTER = 120 * MINUTE;
export const GLANCE_EVERY = { min: 5 * MINUTE, max: 12 * MINUTE };
export const GLANCE_FOR = { min: 3_000, max: 5_000 };

const RECENT_GLANCES: readonly Expression[] = [
  "curious",
  "neutral",
  "happy",
  "surprised",
  "confused",
  "proud",
  "shy",
];
const IDLE_GLANCES: readonly Expression[] = ["unimpressed", "sleepy"];

export function restingExpression(chosen: Expression, idleFor: number): Expression {
  if (idleFor >= ASLEEP_AFTER) return "sleepy";
  if (idleFor >= BORED_AFTER) return "unimpressed";
  return chosen;
}

export function glanceExpression(chosen: Expression, idleFor: number, random: () => number) {
  const resting = restingExpression(chosen, idleFor);
  const choices = (idleFor >= BORED_AFTER ? IDLE_GLANCES : RECENT_GLANCES).filter(
    (expression) => expression !== resting,
  );
  return choices[Math.min(choices.length - 1, Math.floor(random() * choices.length))]!;
}

const between = ({ min, max }: { min: number; max: number }, random: () => number) =>
  min + Math.floor(random() * (max - min));

// The next moment the resting face changes, or Infinity once it sleeps.
export function nextRestingChange(idleSince: number, now: number): number {
  for (const mark of [BORED_AFTER, ASLEEP_AFTER]) {
    if (idleSince + mark > now) return idleSince + mark;
  }
  return Infinity;
}

// Last activity as the threads report it.
export function activeAt(
  threads: readonly { updatedAt: number; latestAttentionAt: number }[],
): number | null {
  let latest: number | null = null;
  for (const { updatedAt, latestAttentionAt } of threads) {
    for (const time of [updatedAt, latestAttentionAt]) {
      if (Number.isFinite(time) && time > 0 && (latest === null || time > latest)) latest = time;
    }
  }
  return latest;
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

const usePageVisible = () =>
  useSyncExternalStore(
    subscribeVisibility,
    () => document.visibilityState !== "hidden",
    () => true,
  );

// The face the sidebar shows for a coworker. Awake, it is the chosen one;
// idle, it gets bored, then sleepy, and between those it now and then
// glances with another face, unless its look is still or the system asks
// for reduced motion. One timer per idle coworker, none while the page is
// hidden. The idle clock moves only forward: archiving the latest thread or
// a stale reading does not make the coworker sleepy at once, a time in the
// future is read as now, and the end of work or of a question starts it
// again.
export function useCoworkerExpression({
  look,
  awake,
  lastActive,
  random = Math.random,
}: {
  look: Look;
  awake: boolean;
  lastActive: number | null;
  random?: () => number;
}): Expression {
  const reducedMotion = usePrefersReducedMotion();
  const visible = usePageVisible();
  const glances = look.motion !== "still" && !reducedMotion;
  const chosen = look.expression;
  const clock = useRef<{ since: number; awake: boolean } | null>(null);
  const [shown, setShown] = useState<Expression | null>(null);

  useLayoutEffect(() => {
    const start = Date.now();
    const reported = lastActive === null ? null : Math.min(lastActive, start);
    const last = clock.current;
    const since =
      last === null
        ? (reported ?? start)
        : Math.max(last.since, reported ?? 0, last.awake && !awake ? start : 0);
    clock.current = { since, awake };
    if (awake) return;
    let glance: { expression: Expression; until: number } | null = null;
    let nextGlance = glances ? start + between(GLANCE_EVERY, random) : Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const now = Date.now();
      const idleFor = now - since;
      if (glance !== null && now >= glance.until) glance = null;
      if (now >= nextGlance) {
        glance = {
          expression: glanceExpression(chosen, idleFor, random),
          until: now + between(GLANCE_FOR, random),
        };
        nextGlance = glance.until + between(GLANCE_EVERY, random);
      }
      setShown(glance?.expression ?? restingExpression(chosen, idleFor));
      if (!visible) return;
      const next = Math.min(nextGlance, glance?.until ?? Infinity, nextRestingChange(since, now));
      if (Number.isFinite(next)) timer = setTimeout(tick, Math.max(1, next - now));
    };
    tick();
    return () => clearTimeout(timer);
  }, [awake, lastActive, visible, glances, chosen, random]);

  return awake ? chosen : (shown ?? chosen);
}
