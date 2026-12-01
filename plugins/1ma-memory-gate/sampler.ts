import type { MemoryReading } from "./contract.js";
import { withDeadline } from "./deadline.js";
import { freeBytes, SAMPLE_MAX_AGE_MS, type GateHost, type Sample } from "./gate.js";
import { strings } from "./strings.js";

export const SAMPLE_INTERVAL_MS = 5_000;
export const READ_TIMEOUT_MS = 4_000;
export const READ_DEADLINE_MS = 8_000;
export const MAX_BACKOFF_MS = 60_000;

export interface SamplerDeps {
  /** Monotonic milliseconds. */
  now(): number;
  connectedHosts(signal: AbortSignal): Promise<GateHost[]>;
  read(hostId: string, signal: AbortSignal): Promise<MemoryReading>;
  warn(message: string): void;
  /** Called after each stored reading and at the end of each round. */
  changed(): void;
}

interface Machine {
  name: string;
  /** Bumped when the machine connects again; a result of an older connection is dropped. */
  connection: number;
  /** The connection whose read has not settled yet. */
  pending: number | null;
  failures: number;
  retryAt: number;
  sample: Sample | undefined;
  reconnectedAt: number | null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createSampler(deps: SamplerDeps) {
  const machines = new Map<string, Machine>();
  let active: AbortSignal | null = null;
  let requested = false;
  let wake: (() => void) | null = null;
  let listFailing = false;
  let listed = false;
  // When each machine without a usable reading was first tried or asked about.
  const firstSeen = new Map<string, number>();

  function seen(id: string): number {
    const known = firstSeen.get(id);
    if (known !== undefined) return known;
    const at = deps.now();
    firstSeen.set(id, at);
    return at;
  }

  function machineFor(id: string, name: string): Machine {
    const known = machines.get(id);
    if (known !== undefined) return known;
    const machine: Machine = {
      name,
      connection: 0,
      pending: null,
      failures: 0,
      retryAt: 0,
      sample: undefined,
      reconnectedAt: null,
    };
    machines.set(id, machine);
    return machine;
  }

  function startRead(id: string, machine: Machine, signal: AbortSignal): void {
    seen(id);
    if (machine.pending === machine.connection || deps.now() < machine.retryAt) return;
    const connection = machine.connection;
    machine.pending = connection;
    const { call, answer } = withDeadline(
      (callSignal) => deps.read(id, callSignal),
      signal,
      READ_DEADLINE_MS,
    );
    const settled = () => {
      if (machine.pending === connection) machine.pending = null;
    };
    call.then(settled, settled);
    const current = () =>
      !signal.aborted && machines.get(id) === machine && machine.connection === connection;
    answer.then(
      (reading) => {
        if (!current()) return;
        const takenAt = deps.now();
        const usable = freeBytes(reading) !== null;
        if (usable) firstSeen.delete(id);
        machine.sample = {
          reading,
          takenAt,
          usableAt: usable ? takenAt : (machine.sample?.usableAt ?? null),
        };
        machine.failures = 0;
        machine.retryAt = 0;
        deps.changed();
      },
      (error: unknown) => {
        if (!current()) return;
        machine.failures += 1;
        const delay = Math.min(SAMPLE_INTERVAL_MS * 2 ** (machine.failures - 1), MAX_BACKOFF_MS);
        machine.retryAt = deps.now() + delay;
        deps.warn(strings.logReadFailed(machine.name || id, errorMessage(error), delay / 1000));
      },
    );
  }

  async function sampleAll(signal: AbortSignal): Promise<void> {
    let hosts: GateHost[];
    try {
      hosts = await withDeadline(
        (callSignal) => deps.connectedHosts(callSignal),
        signal,
        READ_DEADLINE_MS,
      ).answer;
    } catch (error) {
      // The list is the plugin's own server, asked at the usual pace: a slower
      // pace would leave turns unchecked for longer once the server answers again.
      if (!signal.aborted && !listFailing) deps.warn(strings.logListFailed(errorMessage(error)));
      listFailing = !signal.aborted;
      return;
    }
    listFailing = false;
    listed = true;
    const ids = new Set(hosts.map((host) => host.id));
    for (const id of machines.keys()) if (!ids.has(id)) machines.delete(id);
    for (const host of hosts) {
      const machine = machineFor(host.id, host.name);
      machine.name = host.name;
      startRead(host.id, machine, signal);
    }
  }

  function pause(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        wake = null;
        resolve();
      };
      const timer = setTimeout(finish, SAMPLE_INTERVAL_MS);
      signal.addEventListener("abort", finish, { once: true });
      wake = finish;
    });
  }

  return {
    get(hostId: string): Sample | undefined {
      return machines.get(hostId)?.sample;
    },
    name(hostId: string): string | undefined {
      return machines.get(hostId)?.name;
    },
    gone(hostId: string): boolean {
      return listed && !machines.has(hostId);
    },
    /**
     * From when the machine counts as unreadable: the latest of 15 s after
     * its last usable reading, or, if it never gave one, the moment it was
     * first tried or asked about; and its last reconnect.
     */
    unreadableFrom(hostId: string): number {
      const machine = machines.get(hostId);
      const usableAt = machine?.sample?.usableAt ?? null;
      const from = usableAt === null ? seen(hostId) : usableAt + SAMPLE_MAX_AGE_MS;
      return Math.max(from, machine?.reconnectedAt ?? from);
    },
    /** Sample again now instead of at the next interval. */
    requestRefresh(): void {
      requested = true;
      wake?.();
    },
    /**
     * The machine connected again: what answers under its id may be another
     * daemon, so the reading it gave before no longer speaks for it. Forget
     * its backoff and read it now.
     */
    reconnected(hostId: string): void {
      if (active === null) return;
      const machine = machineFor(hostId, hostId);
      machine.connection += 1;
      machine.reconnectedAt = deps.now();
      if (machine.sample !== undefined) machine.sample = { ...machine.sample, reading: null };
      machine.failures = 0;
      machine.retryAt = 0;
      startRead(hostId, machine, active);
    },
    async run(signal: AbortSignal): Promise<void> {
      active = signal;
      try {
        while (!signal.aborted) {
          requested = false;
          await sampleAll(signal);
          if (signal.aborted) break;
          deps.changed();
          if (!requested) await pause(signal);
        }
      } finally {
        active = null;
        wake = null;
      }
    },
  };
}
