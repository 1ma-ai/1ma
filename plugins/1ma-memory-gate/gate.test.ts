import { describe, expect, it } from "vitest";
import type { MemoryReading, OuterBudget } from "./contract.js";
import {
  ADMISSION_WINDOW_MS,
  createGate,
  MAX_REASON_LENGTH,
  PENDING_MAX_MS,
  READING_GRACE_MS,
  SAMPLE_MAX_AGE_MS,
  freeBytes,
  type GateInput,
  type GateSettings,
  type Readings,
  type Sample,
} from "./gate.js";

const MIB = 2 ** 20;
const GIB = 2 ** 30;
const NOW = 1_000_000;
const HOST = { id: "hst_1", name: "Build box" };

const settings: GateSettings = {
  enabled: true,
  reserveBytes: 600 * MIB,
  pressurePercent: 10,
  minRunning: 1,
};

function linux(freeBytes: number, pressure: number | null = 0): MemoryReading {
  return {
    supported: true,
    cgroup: { limitBytes: 8 * GIB, workingSetBytes: 8 * GIB - freeBytes },
    machineAvailableBytes: 16 * GIB,
    pressureFullAvg10: pressure,
    outer: { state: "absent" },
  };
}

function taken(reading: MemoryReading, takenAt = NOW): Sample {
  return { reading, takenAt, usableAt: freeBytes(reading) === null ? null : takenAt };
}

function clock(start = NOW) {
  let now = start;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function input(
  overrides: Partial<Omit<GateInput, "running">> & {
    threadId?: string;
    runningOnHost?: readonly string[];
  } = {},
): GateInput {
  const { threadId = "thr_new", runningOnHost = ["thr_running"], ...rest } = overrides;
  return {
    question: { attempt: "start-turn", threadId, threadStatus: "idle", host: HOST, rows: [] },
    settings,
    sample: taken(linux(4 * GIB)),
    unreadableFrom: NOW,
    samplerStopped: false,
    running: runningOnHost.map((id) => ({ id, hostId: HOST.id })),
    ...rest,
  };
}

function readings(samples: Record<string, Sample>, gone: readonly string[] = []): Readings {
  return { get: (hostId) => samples[hostId], gone: (hostId) => gone.includes(hostId) };
}

it("lets a new turn start when there is enough memory", () => {
  const gate = createGate(clock().now);
  expect(gate.answer(input())).toEqual({ action: "proceed", why: "enough-memory" });
});

it("holds a new turn with a reason that names the machine when memory is short", () => {
  const gate = createGate(clock().now);
  const verdict = gate.answer(input({ sample: taken(linux(400 * MIB)) }));
  expect(verdict).toEqual({
    action: "wait",
    why: "short-of-memory",
    reason: "Waiting for free memory on Build box",
  });
});

it("takes the smaller of the container room and the machine's available memory", () => {
  const gate = createGate(clock().now);
  const reading: MemoryReading = {
    supported: true,
    cgroup: { limitBytes: 8 * GIB, workingSetBytes: 2 * GIB },
    machineAvailableBytes: 500 * MIB,
    pressureFullAvg10: 0,
    outer: { state: "absent" },
  };
  expect(gate.answer(input({ sample: taken(reading) }))).toMatchObject({
    action: "wait",
    why: "short-of-memory",
  });
});

it("holds a new turn while memory pressure is at the limit or above", () => {
  const gate = createGate(clock().now);
  expect(gate.answer(input({ sample: taken(linux(4 * GIB, 14.25)) }))).toEqual({
    action: "wait",
    why: "pressure",
    reason: "Waiting for memory pressure on Build box to ease",
  });
  expect(gate.answer(input({ sample: taken(linux(4 * GIB, 9.99)) }))).toMatchObject({
    action: "proceed",
  });
});

it("lets only one of three queued chats through when there is room for one", () => {
  const gate = createGate(clock().now);
  const sample = taken(linux(1000 * MIB));
  const running = ["thr_running"];
  const verdicts = ["thr_a", "thr_b", "thr_c"].map((threadId) => {
    const verdict = gate.answer(input({ threadId, sample, runningOnHost: [...running] }));
    if (verdict.action === "proceed") running.push(threadId);
    return verdict;
  });
  expect(verdicts.map((verdict) => verdict.action)).toEqual(["proceed", "wait", "wait"]);
});

it("counts a thread that is re-attempted only once", () => {
  const gate = createGate(clock().now);
  const sample = taken(linux(1000 * MIB));
  const runningOnHost = ["thr_running", "thr_a"];
  expect(gate.answer(input({ threadId: "thr_a", sample, runningOnHost })).action).toBe("proceed");
  expect(gate.answer(input({ threadId: "thr_a", sample, runningOnHost })).action).toBe("proceed");
});

it("frees a share 45 seconds after its turn started", () => {
  const time = clock();
  const gate = createGate(time.now);
  expect(gate.answer(input({ threadId: "thr_a", sample: taken(linux(1000 * MIB)) })).action).toBe(
    "proceed",
  );
  const runningOnHost = ["thr_running", "thr_a"];
  time.advance(5_000);
  gate.active("thr_a");
  time.advance(ADMISSION_WINDOW_MS - 1);
  const later = taken(linux(1000 * MIB), time.now());
  expect(gate.answer(input({ threadId: "thr_b", sample: later, runningOnHost })).action).toBe(
    "wait",
  );
  time.advance(1);
  const after = taken(linux(1000 * MIB), time.now());
  expect(gate.answer(input({ threadId: "thr_b", sample: after, runningOnHost })).action).toBe(
    "proceed",
  );
});

it("lets the only chat start even with no free memory", () => {
  const gate = createGate(clock().now);
  const empty = taken(linux(0, 50));
  expect(gate.answer(input({ sample: empty, runningOnHost: [] }))).toEqual({
    action: "proceed",
    why: "few-running",
  });
  expect(
    gate.answer(input({ threadId: "thr_second", sample: empty, runningOnHost: ["thr_new"] })),
  ).toMatchObject({
    action: "wait",
  });
});

it("with minRunning 0 checks memory even for the first chat", () => {
  const gate = createGate(clock().now);
  expect(
    gate.answer(
      input({
        settings: { ...settings, minRunning: 0 },
        sample: taken(linux(0)),
        runningOnHost: [],
      }),
    ).action,
  ).toBe("wait");
});

it.each([
  ["a join of a running turn", { attempt: "join-turn" }],
  ["an active thread", { threadStatus: "active" }],
  ["a starting thread", { threadStatus: "starting" }],
  ["a thread without a machine", { host: null }],
])("lets %s through", (_case, question) => {
  const gate = createGate(clock().now);
  const base = input({ sample: taken(linux(0, 90)) });
  expect(gate.answer({ ...base, question: { ...base.question, ...question } })).toEqual({
    action: "proceed",
    why: "not-a-new-turn",
  });
});

it("lets a turn through on a machine that cannot report memory", () => {
  const gate = createGate(clock().now);
  expect(gate.answer(input({ sample: taken({ supported: false }) }))).toEqual({
    action: "proceed",
    why: "unsupported",
  });
});

it("holds a turn and asks for a reading when there is none or it is stale", () => {
  const gate = createGate(clock().now);
  const expected = {
    action: "wait",
    why: "no-reading",
    reason: "Checking free memory on Build box",
  };
  expect(gate.answer(input({ sample: undefined }))).toEqual(expected);
  expect(
    gate.answer(input({ sample: taken(linux(4 * GIB), NOW - SAMPLE_MAX_AGE_MS - 1) })),
  ).toEqual(expected);
  expect(
    gate.answer(input({ sample: taken(linux(4 * GIB), NOW - SAMPLE_MAX_AGE_MS) })).action,
  ).toBe("proceed");
});

it("lets everything through when turned off", () => {
  const gate = createGate(clock().now);
  expect(
    gate.answer(
      input({
        settings: { ...settings, enabled: false },
        sample: taken(linux(0, 90)),
      }),
    ),
  ).toEqual({ action: "proceed", why: "disabled" });
});

it("previews an answer without recording an admission", () => {
  const gate = createGate(clock().now);
  const sample = taken(linux(1000 * MIB));
  expect(gate.preview(input({ threadId: "thr_a", sample })).action).toBe("proceed");
  expect(
    gate.answer(input({ threadId: "thr_b", sample, runningOnHost: ["thr_running", "thr_a"] }))
      .action,
  ).toBe("proceed");
});

it("names the machine by id when it has no name and keeps the reason short", () => {
  const gate = createGate(clock().now);
  const nameless = input({ sample: taken(linux(0)) });
  nameless.question.host = { id: "hst_9", name: "  " };
  nameless.running = [{ id: "thr_running", hostId: "hst_9" }];
  expect(gate.answer(nameless)).toMatchObject({ reason: "Waiting for free memory on hst_9" });
  const long = input({ sample: taken(linux(0)) });
  long.question.host = { id: "hst_9", name: "x".repeat(400) };
  long.running = nameless.running;
  const verdict = gate.answer(long);
  expect(verdict.action === "wait" && verdict.reason.length).toBe(MAX_REASON_LENGTH);
});

it("holds a share for a turn it let through before the server lists it as running", () => {
  const gate = createGate(clock().now);
  const unlimited = { ...settings, minRunning: 0 };
  const sample = taken(linux(650 * MIB));
  expect(
    gate.answer(input({ threadId: "thr_a", settings: unlimited, sample, runningOnHost: [] })),
  ).toEqual({ action: "proceed", why: "enough-memory" });
  expect(
    gate.answer(input({ threadId: "thr_b", settings: unlimited, sample, runningOnHost: [] })),
  ).toMatchObject({ action: "wait", why: "short-of-memory" });
});

it("lets only one turn use the only-chat exception while the first is not yet listed", () => {
  const gate = createGate(clock().now);
  const empty = taken(linux(0));
  expect(gate.answer(input({ threadId: "thr_a", sample: empty, runningOnHost: [] }))).toEqual({
    action: "proceed",
    why: "few-running",
  });
  expect(gate.answer(input({ threadId: "thr_b", sample: empty, runningOnHost: [] }))).toMatchObject(
    { action: "wait", why: "short-of-memory" },
  );
});

describe("a turn it let through before core starts it", () => {
  it.each([
    { name: "one memory share", minRunning: 0, free: 650 * MIB },
    { name: "the only-chat exception", minRunning: 1, free: 0 },
  ])("keeps its $name until the turn starts", ({ minRunning, free }) => {
    const time = clock();
    const gate = createGate(time.now);
    const ask = (threadId: string) =>
      gate.answer(
        input({
          threadId,
          settings: { ...settings, minRunning },
          sample: taken(linux(free), time.now()),
          runningOnHost: [],
        }),
      );
    expect(ask("thr_a").action).toBe("proceed");
    for (const at of [10_000, 60_000, 119_000]) {
      time.advance(at - (time.now() - NOW));
      expect(ask("thr_b")).toMatchObject({ action: "wait", why: "short-of-memory" });
    }
    time.advance(1_000);
    expect(ask("thr_b").action).toBe("proceed");
  });

  const retrying = (threadId: string, rows: string[], sample: Sample) => {
    const asked = input({ threadId, sample });
    return { ...asked, question: { ...asked.question, rows } };
  };

  it("frees its share when a row of the attempt it let through is held again", () => {
    const gate = createGate(clock().now);
    const sample = taken(linux(1000 * MIB));
    expect(gate.answer(retrying("thr_a", ["row_1", "row_2"], sample)).action).toBe("proceed");
    gate.queued("thr_a", "row_2");
    expect(gate.answer(input({ threadId: "thr_b", sample }))).toEqual({
      action: "proceed",
      why: "enough-memory",
    });
  });

  it("keeps its share when another row of the thread is held", () => {
    const gate = createGate(clock().now);
    const sample = taken(linux(1000 * MIB));
    expect(gate.answer(retrying("thr_a", ["row_1"], sample)).action).toBe("proceed");
    gate.queued("thr_a", "row_timed");
    expect(gate.answer(input({ threadId: "thr_b", sample })).action).toBe("wait");
    expect(gate.answer(input({ threadId: "thr_a", sample })).action).toBe("proceed");
    gate.queued("thr_a", "row_1");
    expect(gate.answer(input({ threadId: "thr_b", sample })).action).toBe("wait");
  });

  it("keeps its share when a row of its attempt is held after the turn started", () => {
    const gate = createGate(clock().now);
    const sample = taken(linux(1000 * MIB));
    expect(gate.answer(retrying("thr_a", ["row_1"], sample)).action).toBe("proceed");
    gate.active("thr_a");
    gate.queued("thr_a", "row_1");
    expect(gate.answer(input({ threadId: "thr_b", sample })).action).toBe("wait");
  });

  it("keeps its share for 45 s from the start even when the running list does not show it", () => {
    const time = clock();
    const gate = createGate(time.now);
    const ask = (threadId: string) =>
      gate.answer(
        input({
          threadId,
          settings: { ...settings, minRunning: 0 },
          sample: taken(linux(1000 * MIB), time.now()),
          runningOnHost: [],
        }),
      ).action;
    expect(ask("thr_a")).toBe("proceed");
    gate.active("thr_a");
    time.advance(ADMISSION_WINDOW_MS - 1);
    expect(ask("thr_b")).toBe("wait");
    time.advance(1);
    expect(ask("thr_b")).toBe("proceed");
  });

  it("keeps the start of the turn when the thread is let through again", () => {
    const time = clock();
    const gate = createGate(time.now);
    const runningOnHost = ["thr_running", "thr_a"];
    const ask = (threadId: string) =>
      gate.answer(input({ threadId, sample: taken(linux(1000 * MIB), time.now()), runningOnHost }))
        .action;
    expect(ask("thr_a")).toBe("proceed");
    gate.active("thr_a");
    time.advance(ADMISSION_WINDOW_MS - 5_000);
    expect(ask("thr_a")).toBe("proceed");
    expect(ask("thr_b")).toBe("wait");
    time.advance(5_000);
    expect(ask("thr_b")).toBe("proceed");
  });

  it("counts a started turn that still holds its share as a chat on its machine", () => {
    const gate = createGate(clock().now);
    const empty = taken(linux(0));
    expect(gate.answer(input({ threadId: "thr_a", sample: empty, runningOnHost: [] })).why).toBe(
      "few-running",
    );
    gate.active("thr_a");
    expect(
      gate.answer(input({ threadId: "thr_b", sample: empty, runningOnHost: [] })),
    ).toMatchObject({ action: "wait" });
  });

  it("keeps its share while listed as starting past 2 minutes, and 45 s more once it started", () => {
    const time = clock();
    const gate = createGate(time.now);
    const runningOnHost = ["thr_running", "thr_a"];
    const ask = () =>
      gate.answer(
        input({ threadId: "thr_b", sample: taken(linux(1000 * MIB), time.now()), runningOnHost }),
      ).action;
    expect(gate.answer(input({ threadId: "thr_a", sample: taken(linux(1000 * MIB)) })).action).toBe(
      "proceed",
    );
    time.advance(PENDING_MAX_MS + 10_000);
    expect(ask()).toBe("wait");
    gate.active("thr_a");
    time.advance(ADMISSION_WINDOW_MS - 1);
    expect(ask()).toBe("wait");
    time.advance(1);
    expect(ask()).toBe("proceed");
  });

  it("frees its share when the thread's turn ended", () => {
    const gate = createGate(clock().now);
    const sample = taken(linux(1000 * MIB));
    expect(gate.answer(input({ threadId: "thr_a", sample })).action).toBe("proceed");
    gate.ended("thr_a");
    expect(gate.answer(input({ threadId: "thr_b", sample })).action).toBe("proceed");
  });

  it("holds one share for a thread it let through twice", () => {
    const time = clock();
    const gate = createGate(time.now);
    const sample = () => taken(linux(1300 * MIB), time.now());
    expect(gate.answer(input({ threadId: "thr_a", sample: sample() })).action).toBe("proceed");
    time.advance(5_000);
    expect(gate.answer(input({ threadId: "thr_a", sample: sample() })).action).toBe("proceed");
    expect(gate.answer(input({ threadId: "thr_b", sample: sample() })).action).toBe("proceed");
  });

  it("counts a thread on another machine only there", () => {
    const gate = createGate(clock().now);
    const sample = taken(linux(1000 * MIB));
    expect(gate.answer(input({ threadId: "thr_a", sample })).action).toBe("proceed");
    const other = input({ threadId: "thr_b", sample });
    other.question.host = { id: "hst_2", name: "Other" };
    other.running = [{ id: "thr_running_2", hostId: "hst_2" }];
    expect(gate.answer(other).action).toBe("proceed");
  });
});

it("lets the only chat start with no reading at all", () => {
  const gate = createGate(clock().now);
  expect(gate.answer(input({ sample: undefined, runningOnHost: [] }))).toEqual({
    action: "proceed",
    why: "few-running",
  });
});

describe("a machine without a reading", () => {
  it("lets a turn through once the machine was unreadable for 30 s", () => {
    const time = clock();
    const gate = createGate(time.now);
    time.advance(READING_GRACE_MS - 1);
    expect(gate.answer(input({ sample: undefined }))).toMatchObject({ why: "no-reading" });
    time.advance(1);
    expect(gate.answer(input({ threadId: "thr_b", sample: undefined }))).toEqual({
      action: "proceed",
      why: "reading-unavailable",
      readings: "lost",
    });
  });

  it("counts from when the machine became unreadable, not from when a turn first waited", () => {
    const time = clock();
    const gate = createGate(time.now);
    const last = taken(linux(100 * MIB));
    const unreadableFrom = NOW + SAMPLE_MAX_AGE_MS;
    time.advance(SAMPLE_MAX_AGE_MS + READING_GRACE_MS - 1);
    expect(gate.answer(input({ sample: last, unreadableFrom }))).toMatchObject({
      why: "no-reading",
    });
    time.advance(1);
    expect(gate.answer(input({ threadId: "thr_b", sample: last, unreadableFrom }))).toMatchObject({
      action: "proceed",
      why: "reading-unavailable",
    });
  });

  it("counts a reading without a free figure as no reading", () => {
    const time = clock();
    const gate = createGate(time.now);
    const blank: MemoryReading = {
      supported: true,
      cgroup: null,
      machineAvailableBytes: null,
      pressureFullAvg10: null,
      outer: { state: "absent" },
    };
    time.advance(READING_GRACE_MS - 1);
    expect(gate.answer(input({ sample: taken(blank, time.now()) }))).toMatchObject({
      why: "no-reading",
    });
  });

  it("lets every checked turn through at once while the sampler is stopped, without a note", () => {
    const gate = createGate(clock().now);
    const stopped = { samplerStopped: true };
    expect(gate.answer(input({ ...stopped, sample: undefined }))).toEqual({
      action: "proceed",
      why: "sampler-stopped",
    });
    expect(gate.answer(input({ ...stopped, sample: taken(linux(0)) }))).toEqual({
      action: "proceed",
      why: "sampler-stopped",
    });
    expect(gate.answer(input({ ...stopped, sample: undefined, runningOnHost: [] }))).toEqual({
      action: "proceed",
      why: "few-running",
    });
  });
});

describe("the note on unchecked turns", () => {
  function unchecked(gate: ReturnType<typeof createGate>, time: ReturnType<typeof clock>) {
    time.advance(READING_GRACE_MS);
    const answer = gate.answer(input({ sample: undefined }));
    time.advance(1);
    return answer;
  }

  it("says once that readings are lost and once that they are back", () => {
    const time = clock();
    const gate = createGate(time.now);
    expect(unchecked(gate, time)).toMatchObject({ readings: "lost" });
    expect(gate.answer(input({ threadId: "thr_next", sample: undefined }))).toEqual({
      action: "proceed",
      why: "reading-unavailable",
    });
    const fresh = () => taken(linux(4 * GIB), time.now());
    expect(gate.answer(input({ threadId: "thr_a", sample: fresh() }))).toEqual({
      action: "proceed",
      why: "enough-memory",
      readings: "back",
    });
    expect(gate.answer(input({ threadId: "thr_b", sample: fresh() }))).toEqual({
      action: "proceed",
      why: "enough-memory",
    });
    expect(gate.readingsBack(readings({ [HOST.id]: fresh() }))).toEqual([]);
  });

  it("says that readings are back with a wait as well", () => {
    const time = clock();
    const gate = createGate(time.now);
    unchecked(gate, time);
    expect(gate.answer(input({ sample: taken(linux(100 * MIB), time.now()) }))).toMatchObject({
      why: "short-of-memory",
      readings: "back",
    });
  });

  it("says nothing about readings that were only awaited", () => {
    const time = clock();
    const gate = createGate(time.now);
    expect(gate.answer(input({ sample: undefined }))).toEqual(
      expect.not.objectContaining({ readings: expect.anything() }),
    );
    expect(gate.answer(input({ sample: taken(linux(4 * GIB), time.now()) }))).toEqual({
      action: "proceed",
      why: "enough-memory",
    });
  });

  it("reports a second unchecked time after a usable reading between two asks", () => {
    const time = clock(0);
    const gate = createGate(time.now);
    const ask = (usableAt: number | null) =>
      gate.answer(
        input({
          threadId: "thr_waiting",
          settings: { ...settings, minRunning: 0 },
          sample:
            usableAt === null
              ? undefined
              : { reading: linux(100 * MIB), takenAt: usableAt, usableAt },
          unreadableFrom: usableAt === null ? 0 : usableAt + SAMPLE_MAX_AGE_MS,
          runningOnHost: [],
        }),
      );
    expect(ask(null).action).toBe("wait");
    time.advance(30_000);
    expect(ask(null)).toMatchObject({ why: "reading-unavailable", readings: "lost" });
    time.advance(18_000);
    expect(ask(31_000)).toMatchObject({ why: "no-reading", readings: "back" });
    time.advance(30_000);
    expect(ask(31_000)).toMatchObject({ why: "reading-unavailable", readings: "lost" });
  });

  it("ends the unchecked time from the readings alone, once", () => {
    const time = clock();
    const gate = createGate(time.now);
    unchecked(gate, time);
    expect(gate.readingsBack(readings({}))).toEqual([]);
    const fresh = readings({ [HOST.id]: taken(linux(4 * GIB), time.now() + 1) });
    expect(gate.readingsBack(fresh)).toEqual([HOST.id]);
    expect(gate.readingsBack(fresh)).toEqual([]);
    expect(gate.answer(input({ sample: fresh.get(HOST.id) }))).toEqual({
      action: "proceed",
      why: "enough-memory",
    });
  });

  it("drops a machine that left the list without a note", () => {
    const time = clock();
    const gate = createGate(time.now);
    unchecked(gate, time);
    expect(gate.readingsBack(readings({}, [HOST.id]))).toEqual([]);
    expect(
      gate.readingsBack(readings({ [HOST.id]: taken(linux(4 * GIB), time.now() + 1) })),
    ).toEqual([]);
  });

  it("previews an unchecked start without saying that readings were lost", () => {
    const time = clock();
    const gate = createGate(time.now);
    time.advance(READING_GRACE_MS);
    expect(gate.preview(input({ sample: undefined }))).toEqual({
      action: "proceed",
      why: "reading-unavailable",
    });
    expect(gate.answer(input({ sample: undefined }))).toMatchObject({ readings: "lost" });
  });
});

describe("the budget of the group around the machine", () => {
  const withOuter = (outer: OuterBudget): MemoryReading => ({
    supported: true,
    cgroup: { limitBytes: 8 * GIB, workingSetBytes: 4 * GIB },
    machineAvailableBytes: 16 * GIB,
    pressureFullAvg10: 0,
    outer,
  });

  it("joins the smaller of the free figures when it is known", () => {
    expect(freeBytes(withOuter({ state: "ok", freeBytes: GIB }))).toBe(GIB);
    expect(freeBytes(withOuter({ state: "ok", freeBytes: 6 * GIB }))).toBe(4 * GIB);
    expect(freeBytes(withOuter({ state: "absent" }))).toBe(4 * GIB);
  });

  it("makes the reading unusable when it is published but cannot be trusted", () => {
    expect(freeBytes(withOuter({ state: "unavailable" }))).toBeNull();
  });

  it("holds a new turn when the container has room but the group around it does not", () => {
    const gate = createGate(clock().now);
    expect(
      gate.answer(input({ sample: taken(withOuter({ state: "ok", freeBytes: 100 * MIB })) })),
    ).toMatchObject({ action: "wait", why: "short-of-memory" });
  });

  it("holds a turn for 30 s while it is unavailable, then lets it through unchecked", () => {
    const time = clock();
    const gate = createGate(time.now);
    const unavailable = withOuter({ state: "unavailable" });
    time.advance(READING_GRACE_MS - 1);
    expect(gate.answer(input({ sample: taken(unavailable, time.now()) }))).toMatchObject({
      action: "wait",
      why: "no-reading",
    });
    time.advance(1);
    expect(gate.answer(input({ sample: taken(unavailable, time.now()) }))).toEqual({
      action: "proceed",
      why: "reading-unavailable",
      readings: "lost",
    });
  });
});
