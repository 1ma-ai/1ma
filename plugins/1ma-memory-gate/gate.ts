import type { MemoryReading } from "./contract.js";
import { strings } from "./strings.js";

export const SAMPLE_MAX_AGE_MS = 15_000;
export const READING_GRACE_MS = 30_000;
export const PENDING_MAX_MS = 120_000;
export const ADMISSION_WINDOW_MS = 45_000;
export const MAX_REASON_LENGTH = 200;

export interface GateSettings {
  enabled: boolean;
  reserveBytes: number;
  pressurePercent: number;
  minRunning: number;
}

export interface Sample {
  /** Null from the moment the machine connected again until it answers anew. */
  reading: MemoryReading | null;
  takenAt: number;
  /** When the last reading with a free-memory figure was taken, if ever. */
  usableAt: number | null;
}

/** What the sampler knows about each machine. */
export interface Readings {
  get(hostId: string): Sample | undefined;
  /** The machine left the machine list. */
  gone(hostId: string): boolean;
}

export interface GateHost {
  id: string;
  name: string;
}

export interface RunningThread {
  id: string;
  hostId: string | null;
}

export interface DispatchQuestion {
  attempt: string;
  threadId: string;
  threadStatus: string;
  host: GateHost | null;
  /** The queued rows this attempt re-tries; none for an inline send. */
  rows: readonly string[];
}

export interface GateInput {
  question: DispatchQuestion;
  settings: GateSettings;
  sample: Sample | undefined;
  /** Monotonic milliseconds from which the machine counts as unreadable. */
  unreadableFrom: number;
  /** The sampler ran and stopped: nothing reads memory or wakes held turns. */
  samplerStopped: boolean;
  /** The threads the server lists as running, on every machine. */
  running: readonly RunningThread[];
}

export type Verdict =
  | {
      action: "proceed";
      why:
        | "not-a-new-turn"
        | "disabled"
        | "unsupported"
        | "reading-unavailable"
        | "sampler-stopped"
        | "few-running"
        | "enough-memory";
    }
  | {
      action: "wait";
      why: "no-reading" | "short-of-memory" | "pressure";
      reason: string;
    };

/**
 * A verdict, with a note on the one that starts or ends a time when the
 * machine's turns go ahead unchecked.
 */
export type Answer = Verdict & { readings?: "lost" | "back" };

interface Admitted {
  hostId: string;
  at: number;
  /** The queued rows of the attempt that took the share. */
  rows: ReadonlySet<string>;
  runningAt: number | null;
}

const ADMITTING: ReadonlySet<Verdict["why"]> = new Set([
  "few-running",
  "enough-memory",
  "reading-unavailable",
  "sampler-stopped",
]);

export function isNewTurnOnHost(
  question: DispatchQuestion,
): question is DispatchQuestion & { host: GateHost } {
  return (
    question.attempt === "start-turn" &&
    question.threadStatus !== "active" &&
    question.threadStatus !== "starting" &&
    question.host !== null
  );
}

export function hostLabel(host: GateHost): string {
  return host.name.trim() === "" ? host.id : host.name.trim();
}

function bounded(reason: string): string {
  return reason.length <= MAX_REASON_LENGTH ? reason : `${reason.slice(0, MAX_REASON_LENGTH - 1)}…`;
}

export function freeBytes(reading: MemoryReading | null): number | null {
  if (reading === null || !reading.supported) return null;
  // An outer budget that is published but cannot be trusted makes the reading unusable.
  if (reading.outer.state === "unavailable") return null;
  const room = [
    reading.cgroup === null ? null : reading.cgroup.limitBytes - reading.cgroup.workingSetBytes,
    reading.machineAvailableBytes,
    reading.outer.state === "ok" ? reading.outer.freeBytes : null,
  ].filter((value): value is number => value !== null);
  return room.length === 0 ? null : Math.min(...room);
}

/** Free memory from a reading young enough to decide from, else null. */
export function freshFreeBytes(sample: Sample | undefined, at: number): number | null {
  return sample === undefined || at - sample.takenAt > SAMPLE_MAX_AGE_MS
    ? null
    : freeBytes(sample.reading);
}

/** `now` is monotonic milliseconds. */
export function createGate(now: () => number) {
  // The turns this gate let through. A thread's memory does not show in a
  // reading until it has loaded, so it holds a share meanwhile.
  const admitted = new Map<string, Admitted>();
  // Since when each machine's turns have gone ahead without a reading.
  const unchecked = new Map<string, number>();

  function holdsShare(entry: Admitted, listed: boolean, at: number): boolean {
    // A running list read before the turn started may not show it yet.
    if (entry.runningAt !== null) return at - entry.runningAt < ADMISSION_WINDOW_MS;
    // bb reports nothing when a cleared turn fails while core prepares it, so a
    // turn that never shows as running stops holding its share at some point.
    return listed || at - entry.at < PENDING_MAX_MS;
  }

  function forgetSpent(listed: ReadonlySet<string>, at: number): void {
    for (const [id, entry] of admitted)
      if (!holdsShare(entry, listed.has(id), at)) admitted.delete(id);
  }

  /** The other chats on a host, and how many of them hold a share. */
  function chatsOnHost(
    hostId: string,
    threadId: string,
    running: readonly RunningThread[],
    at: number,
  ) {
    const listed = new Set(running.map((thread) => thread.id));
    const chats = new Set(
      running
        .filter((thread) => thread.hostId === hostId && thread.id !== threadId)
        .map((thread) => thread.id),
    );
    let shares = 0;
    for (const [id, entry] of admitted) {
      if (id === threadId || entry.hostId !== hostId) continue;
      if (!holdsShare(entry, listed.has(id), at)) continue;
      shares += 1;
      chats.add(id);
    }
    return { count: chats.size, shares };
  }

  function decide(input: GateInput, at: number): Verdict {
    const { question, settings, sample } = input;
    if (!isNewTurnOnHost(question)) return { action: "proceed", why: "not-a-new-turn" };
    if (!settings.enabled) return { action: "proceed", why: "disabled" };
    if (sample?.reading?.supported === false) return { action: "proceed", why: "unsupported" };
    const others = chatsOnHost(question.host.id, question.threadId, input.running, at);
    if (others.count < settings.minRunning) return { action: "proceed", why: "few-running" };
    // A turn held now would wait for a wake that nothing sends.
    if (input.samplerStopped) return { action: "proceed", why: "sampler-stopped" };
    const host = hostLabel(question.host);
    const free = freshFreeBytes(sample, at);
    if (free === null) {
      // A reading that stays away must not hold chats forever: the thread-count
      // limit still guards a machine this gate cannot see.
      if (at - input.unreadableFrom >= READING_GRACE_MS)
        return { action: "proceed", why: "reading-unavailable" };
      return {
        action: "wait",
        why: "no-reading",
        reason: bounded(strings.waitingForReading(host)),
      };
    }
    if (free < settings.reserveBytes * (others.shares + 1))
      return {
        action: "wait",
        why: "short-of-memory",
        reason: bounded(strings.waitingForMemory(host)),
      };
    const pressure = sample?.reading?.supported ? sample.reading.pressureFullAvg10 : null;
    if (pressure != null && pressure >= settings.pressurePercent)
      return {
        action: "wait",
        why: "pressure",
        reason: bounded(strings.waitingForPressure(host)),
      };
    return { action: "proceed", why: "enough-memory" };
  }

  /** Ends the machine's unchecked time once it gave a usable reading since. */
  function endUnchecked(hostId: string, sample: Sample | undefined): boolean {
    const since = unchecked.get(hostId);
    const usableAt = sample?.usableAt ?? null;
    if (since === undefined || usableAt === null || usableAt <= since) return false;
    unchecked.delete(hostId);
    return true;
  }

  return {
    /** The answer for this attempt, without recording anything. */
    preview(input: GateInput): Verdict {
      return decide(input, now());
    },
    /** The memory a new chat on the host needs now. */
    neededBytes(hostId: string, settings: GateSettings, running: readonly RunningThread[]): number {
      return settings.reserveBytes * (chatsOnHost(hostId, "", running, now()).shares + 1);
    },
    /** The answer for this attempt; a turn let through holds a share while it loads. */
    answer(input: GateInput): Answer {
      const at = now();
      forgetSpent(new Set(input.running.map((thread) => thread.id)), at);
      const verdict = decide(input, at);
      const { host, threadId, rows } = input.question;
      if (host === null) return verdict;
      let readings: Answer["readings"] = endUnchecked(host.id, input.sample) ? "back" : undefined;
      if (verdict.action === "proceed" && ADMITTING.has(verdict.why))
        admitted.set(threadId, {
          hostId: host.id,
          at,
          rows: new Set(rows),
          runningAt: admitted.get(threadId)?.runningAt ?? null,
        });
      if (verdict.why === "reading-unavailable" && !unchecked.has(host.id)) {
        unchecked.set(host.id, at);
        readings = "lost";
      }
      return readings === undefined ? verdict : { ...verdict, readings };
    },
    /**
     * A row was stored as waiting. Only a row of the attempt this gate let
     * through means that attempt went back to the queue; any other row of the
     * thread is another message, whose dispatch the gate is asked about anew.
     */
    queued(threadId: string, rowId: string): void {
      const entry = admitted.get(threadId);
      if (entry !== undefined && entry.runningAt === null && entry.rows.has(rowId))
        admitted.delete(threadId);
    },
    /** The thread's turn started running. */
    active(threadId: string): void {
      const entry = admitted.get(threadId);
      if (entry !== undefined) entry.runningAt ??= now();
    },
    /** The thread's turn ended, or the thread is gone. */
    ended(threadId: string): void {
      admitted.delete(threadId);
    },
    /** The machines whose unchecked time ended, each reported once. */
    readingsBack(readings: Readings): string[] {
      const back: string[] = [];
      for (const hostId of unchecked.keys()) {
        if (readings.gone(hostId)) unchecked.delete(hostId);
        else if (endUnchecked(hostId, readings.get(hostId))) back.push(hostId);
      }
      return back;
    },
  };
}
