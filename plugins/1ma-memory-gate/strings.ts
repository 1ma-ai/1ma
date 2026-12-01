import type { OuterBudget } from "./contract.js";

function gigabytes(bytes: number): string {
  return (Math.max(0, bytes) / 2 ** 30).toFixed(1);
}

export const strings = {
  enabledLabel: "Wait for free memory",
  enabledDescription:
    "Hold a new thread turn in the queue while its machine is short of memory. A running thread is never stopped, and Send now skips this wait.",
  reserveMbLabel: "Memory per thread (MB)",
  reserveMbDescription:
    "How much free memory a new thread turn needs, 64 to 65536 MB. Each thread let through holds this much more until its own memory shows: until its turn starts, for up to 2 minutes, and for 45 seconds after that. One whose messages another check puts back in the queue holds nothing.",
  pressurePercentLabel: "Memory pressure limit (%)",
  pressurePercentDescription:
    "Hold new turns while tasks on the machine spent at least this share of the last 10 seconds waiting for memory, 1 to 100.",
  minRunningLabel: "Always allow this many threads",
  minRunningDescription:
    "Let a new turn start without checking memory, even before the first reading, while fewer threads than this run or are starting on its machine, 0 to 100. Memory held by something other than threads then never stops the only thread.",

  waitingForReading: (host: string) => `Checking free memory on ${host}`,
  waitingForMemory: (host: string) => `Waiting for free memory on ${host}`,
  waitingForPressure: (host: string) => `Waiting for memory pressure on ${host} to ease`,

  logReadingsLost: (host: string, seconds: number) =>
    `no memory reading from ${host} for ${String(seconds)} s, new turns there go ahead unchecked`,
  logReadingsBack: (host: string) =>
    `memory readings from ${host} are back, new turns there are checked again`,
  logSamplerStopped:
    "memory sampler stopped, new turns go ahead unchecked and held messages are tried again until it runs again",
  logCheckFailed: (error: string) => `memory check failed, the turn goes ahead: ${error}`,
  logReconsiderFailed: (error: string) =>
    `could not check held messages, asking to re-attempt them: ${error}`,
  logRecheckFailed: (error: string) => `could not re-attempt held messages: ${error}`,
  logReadFailed: (host: string, error: string, delaySeconds: number) =>
    `could not read memory on ${host}: ${error}; next try in ${String(delaySeconds)} s`,
  logListFailed: (error: string) =>
    `could not list machines: ${error}; readings age until the list is back`,

  cliSummary: "Show whether new threads wait for memory",
  cliDescription:
    "A new thread turn waits in the queue while its machine is short of free memory. A running thread is never stopped; Send now skips this wait.",
  statusSummary: "Show the memory reading and the answer for a new thread turn on each machine",
  jsonOption: "Emit machine-readable JSON",
  statusSettings: (
    enabled: boolean,
    reserveMb: number,
    pressurePercent: number,
    minRunning: number,
  ) =>
    `Memory gate: ${enabled ? "on" : "off"}; ${String(reserveMb)} MB per thread; pressure limit ${String(pressurePercent)}%; always allow ${String(minRunning)}`,
  statusNoHosts: "No machines",
  statusNoReading: "no reading yet",
  statusUnsupported: "no memory gate on this machine (not Linux)",
  statusReading: (
    freeBytes: number | null,
    neededBytes: number,
    pressure: number | null,
    ageSeconds: number,
    outer: OuterBudget,
  ) =>
    `${freeBytes === null ? "free memory unknown" : `${gigabytes(freeBytes)} GB free`}${outer.state === "ok" ? ` (outer budget ${gigabytes(outer.freeBytes)} GB free)` : outer.state === "unavailable" ? " (outer budget unavailable)" : ""}, ${gigabytes(neededBytes)} GB needed for a new thread turn, pressure ${pressure === null ? "unknown" : `${String(pressure)}%`}, read ${String(ageSeconds)} s ago`,
  statusStart: "a new thread turn starts",
  statusStartUnchecked: "a new thread turn starts unchecked: no memory reading",
  statusStartSamplerStopped: "a new thread turn starts unchecked: the memory sampler is stopped",
  statusWait: (reason: string) => `a new thread turn waits: ${reason}`,
  statusHeld: (count: number) =>
    count === 1 ? "1 message held here" : `${String(count)} messages held here`,
  statusHeldUnknown: "held messages unknown",
  statusHeldElsewhere: (count: number) =>
    count === 1
      ? "1 held message is on a machine not known yet"
      : `${String(count)} held messages are on a machine not known yet`,
  statusHeldUnavailable: (error: string) => `could not list held messages: ${error}`,
  statusHostLine: (name: string, status: string, reading: string, answer: string, held: string) =>
    `${name} (${status}): ${reading}; ${answer}; ${held}`,
  statusMoreHosts: (count: number) => `…and ${String(count)} more machines`,

  callStopped: "stopped",
  callTimedOut: (seconds: number) => `no answer in ${String(seconds)} s`,
} as const;
