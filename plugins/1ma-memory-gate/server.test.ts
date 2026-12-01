import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeHostResponse,
  makeMessageDispatchHookContext,
  makeQueueEntry,
  makeThreadResponse,
  type ExperimentalFakeHostRpcCall,
} from "@get-bb/plugin-sdk/testing";
import type { MemoryReading, OuterBudget } from "./contract.js";
import { ADMISSION_WINDOW_MS, READING_GRACE_MS } from "./gate.js";
import { SAMPLE_INTERVAL_MS } from "./sampler.js";
import plugin, { SAMPLER_NAME } from "./server.js";

const GIB = 2 ** 30;
const MIB = 2 ** 20;
const START = Date.parse("2026-11-24T10:00:00Z");
const PLUGIN_ID = "1ma-memory-gate";
const BLANK: MemoryReading = {
  supported: true,
  cgroup: null,
  machineAvailableBytes: null,
  pressureFullAvg10: null,
  outer: { state: "absent" },
};

type Row = ReturnType<typeof makeQueueEntry>;

function linux(freeBytes: number, outer: OuterBudget = { state: "absent" }): MemoryReading {
  return {
    supported: true,
    cgroup: { limitBytes: 8 * GIB, workingSetBytes: 8 * GIB - freeBytes },
    machineAvailableBytes: null,
    pressureFullAvg10: 0,
    outer,
  };
}

/** A row whose wait this plugin holds, or another plugin when named. */
function heldRow(threadId: string, id = `row_${threadId}`, pluginId = PLUGIN_ID): Row {
  return makeQueueEntry({
    id,
    threadId,
    waitingOn: { kind: "plugin", pluginId, reason: "Waiting for free memory on Build box" },
  });
}

function setup(
  options: {
    readMemory?: (call: ExperimentalFakeHostRpcCall) => unknown;
    running?: () => Promise<{ id: string; hostId: string | null }[]>;
    settings?: Record<string, number | boolean>;
    hosts?: ReturnType<typeof makeHostResponse>[];
    /** Answers the machine list; undefined falls back to `hosts`. */
    listHosts?: () => Promise<ReturnType<typeof makeHostResponse>[] | undefined>;
    /** The rows this plugin holds, as bb's queue list returns them. */
    held?: Row[];
    /** Answers the held list instead of `held`. */
    listHeld?: () => Promise<Row[]>;
    /**
     * Plays core on each re-attempt: every held row is offered to the hook
     * unless `passOver` says core skips it; a row let through leaves the
     * list, one held again is stored again with a `message.queued`.
     */
    core?: {
      passOver?: (row: Row) => boolean;
      host?: (row: Row) => { id: string; name: string };
    };
    /** Runs on each re-attempt the plugin asks for, after core took the request. */
    onRecheck?: () => void | Promise<void>;
    failRecheck?: () => boolean;
  } = {},
) {
  const hostChanged: ((event: { id: string; changes: string[] }) => void)[] = [];
  const state: { reading: MemoryReading; held: Row[]; heldAsks: unknown[]; offered: string[] } = {
    reading: linux(4 * GIB),
    held: options.held ?? [],
    heldAsks: [],
    offered: [],
  };
  const host = createFakePluginHost({
    pluginId: PLUGIN_ID,
    ...(options.settings === undefined ? {} : { settings: options.settings }),
    experimental_callHostRpc:
      options.readMemory ?? ((call) => (call.method === "readMemory" ? state.reading : null)),
    sdk: {
      hosts: {
        list: async () =>
          (await options.listHosts?.()) ??
          options.hosts ?? [
            makeHostResponse({ id: "hst_1", name: "Build box", status: "connected" }),
            makeHostResponse({ id: "hst_2", name: "Old", status: "disconnected" }),
          ],
      },
      threads: {
        listRunning: options.running ?? (async () => [{ id: "thr_running", hostId: "hst_1" }]),
        queue: {
          list: async (args?: { waitHolder?: string }) => {
            state.heldAsks.push(args?.waitHolder);
            return options.listHeld === undefined ? [...state.held] : options.listHeld();
          },
        },
      },
      subscribe: ((args: {
        event: string;
        callback: (event: { id: string; changes: string[] }) => void;
      }) => {
        if (args.event === "host:changed") hostChanged.push(args.callback);
        return () => {
          const index = hostChanged.indexOf(args.callback);
          if (index !== -1) hostChanged.splice(index, 1);
        };
      }) as never,
    },
  });
  const decide = (context: ReturnType<typeof newChat>) =>
    host.harness.registrations.hooks["message.dispatch"]!(context);
  async function walk(): Promise<void> {
    for (const row of state.held) {
      if (options.core?.passOver?.(row)) continue;
      state.offered.push(row.id);
      const context = newChat(row.threadId, [row]);
      const machine = options.core?.host?.(row);
      const answer = await decide(
        machine === undefined ? context : { ...context, host: { ...context.host!, ...machine } },
      );
      if (answer.action === "proceed") state.held = state.held.filter((held) => held !== row);
      else await host.harness.emitThreadEvent("message.queued", { entry: row });
    }
  }
  let rechecks = 0;
  plugin({
    ...host.bb,
    experimental_hooks: {
      ...host.bb.experimental_hooks,
      async recheck(name) {
        rechecks += 1;
        if (options.failRecheck?.()) throw new Error("server busy");
        await host.bb.experimental_hooks.recheck(name);
        if (options.core !== undefined) setTimeout(() => void walk(), 0);
        if (options.onRecheck !== undefined) setTimeout(() => void options.onRecheck?.(), 0);
      },
    },
  });
  return {
    ...host,
    state,
    hostChanged,
    decide,
    /** Re-attempts asked for, including failed asks. */
    rechecks: () => rechecks,
    connect(hostId: string) {
      for (const callback of hostChanged) callback({ id: hostId, changes: ["host-connected"] });
    },
    /** Stores a row that the hook held, as core does after the last hook. */
    async store(row: Row) {
      state.held.push(row);
      await host.harness.emitThreadEvent("message.queued", { entry: row });
    },
  };
}

function thread(id: string) {
  return { thread: makeThreadResponse({ id }) };
}

function ended(id: string) {
  return { ...thread(id), lastAssistantText: null, error: null };
}

function newChat(threadId = "thr_new", rows: Row[] = []) {
  return makeMessageDispatchHookContext({
    thread: { id: threadId, status: "idle" },
    host: { id: "hst_1", name: "Build box" },
    queuedMessages: rows,
  });
}

async function statusJson(harness: ReturnType<typeof setup>["harness"]) {
  return JSON.parse((await harness.runCli(["status", "--json"])).stdout) as {
    hosts: { id: string; heldMessages: number | null }[];
    heldMessages: number | null;
    heldMessagesMachineUnknown: number | null;
    heldMessagesError: string | null;
  };
}

async function startSampler(harness: ReturnType<typeof setup>["harness"]) {
  const service = harness.runService(SAMPLER_NAME);
  await vi.advanceTimersByTimeAsync(0);
  return service;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

it("registers one dispatch hook and one sampler", async () => {
  const { harness } = setup();
  try {
    expect(harness.registrations.hooks["message.dispatch"]).toBeTypeOf("function");
    expect(harness.registrations.services.map((service) => service.name)).toEqual([SAMPLER_NAME]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("samples connected machines only and answers from the latest reading", async () => {
  const running = [{ id: "thr_running", hostId: "hst_1" }];
  const { harness, state } = setup({ running: async () => running });
  try {
    await startSampler(harness);
    expect(harness.experimental_hostRpcCalls.map((call) => call.hostId)).toEqual(["hst_1"]);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    expect(await decide(newChat())).toEqual({ action: "proceed" });
    running.push({ id: "thr_new", hostId: "hst_1" });

    state.reading = linux(300 * MIB);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(await decide(newChat("thr_other"))).toEqual({
      action: "wait",
      reason: "Waiting for free memory on Build box",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("holds briefly without a reading and samples again at once", async () => {
  const { harness, state } = setup();
  try {
    const decide = harness.registrations.hooks["message.dispatch"]!;
    expect(await decide(newChat())).toEqual({
      action: "wait",
      reason: "Checking free memory on Build box",
    });
    await startSampler(harness);
    expect(await decide(newChat())).toEqual({ action: "proceed" });
    state.reading = BLANK;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    const before = harness.experimental_hostRpcCalls.length;
    expect(await decide(newChat("thr_later"))).toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.experimental_hostRpcCalls.length).toBe(before + 1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("keeps answering when a machine cannot be read, and logs the failure", async () => {
  const { harness } = setup({
    readMemory: () => {
      throw new Error("daemon went away");
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
    expect(harness.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("daemon went away"),
      }),
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("lets turns through unchecked, and says so, when a machine gives no reading for long", async () => {
  const { harness } = setup({
    readMemory: () => {
      throw new Error("daemon went away");
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
    await expect(decide(newChat("thr_other"))).resolves.toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
    await expect(decide(newChat())).resolves.toEqual({ action: "proceed" });
    expect(harness.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "no memory reading from Build box for 30 s, new turns there go ahead unchecked",
      }),
    );
    const status = await harness.runCli(["status"]);
    expect(status.stdout).toContain("a new thread turn starts unchecked: no memory reading");
    expect(JSON.parse((await harness.runCli(["status", "--json"])).stdout)).toMatchObject({
      hosts: [{ id: "hst_1", answer: { action: "start", why: "reading-unavailable" } }, {}],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("backs off a machine that keeps failing", async () => {
  const { harness } = setup({
    readMemory: () => {
      throw new Error("daemon went away");
    },
  });
  try {
    await startSampler(harness);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(harness.experimental_hostRpcCalls.length).toBeLessThanOrEqual(5);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("lets the turn through and logs when something unexpected fails", async () => {
  const { harness } = setup({
    running: async () => {
      throw new Error("server busy");
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    await expect(decide(newChat())).resolves.toEqual({ action: "proceed" });
    expect(harness.logEntries).toContainEqual(
      expect.objectContaining({ level: "warn", message: expect.stringContaining("server busy") }),
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("uses the stored settings and falls back to defaults on an out-of-range value", async () => {
  const { harness } = setup({ settings: { reserveMb: 5000, minRunning: 0 } });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    expect(await decide(newChat())).toMatchObject({ action: "wait" });
    expect((await harness.runCli(["status"])).stdout).toContain(
      "4.0 GB free, 4.9 GB needed for a new thread turn",
    );
  } finally {
    await harness.lifecycle.dispose();
  }
  const fallback = setup({ settings: { reserveMb: 10 } });
  try {
    await startSampler(fallback.harness);
    fallback.state.reading = linux(500 * MIB);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(
      await fallback.harness.registrations.hooks["message.dispatch"]!(newChat()),
    ).toMatchObject({ action: "wait" });
    expect((await fallback.harness.runCli(["status"])).stdout).toContain(
      "0.5 GB free, 0.6 GB needed for a new thread turn",
    );
  } finally {
    await fallback.harness.lifecycle.dispose();
  }
});

it("samples a machine again as soon as it connects", async () => {
  const { harness, hostChanged } = setup();
  try {
    await startSampler(harness);
    const before = harness.experimental_hostRpcCalls.length;
    for (const callback of hostChanged) callback({ id: "hst_1", changes: ["host-connected"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.experimental_hostRpcCalls.length).toBe(before + 1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("reads a machine as soon as it connects even while its failed reads are backed off", async () => {
  let available = false;
  const { harness, hostChanged, state } = setup({
    readMemory: () => {
      if (!available) throw new Error("daemon went away");
      return state.reading;
    },
  });
  try {
    await startSampler(harness);
    await vi.advanceTimersByTimeAsync(75_000);
    const before = harness.experimental_hostRpcCalls.length;
    available = true;
    for (const callback of hostChanged) callback({ id: "hst_1", changes: ["host-connected"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.experimental_hostRpcCalls.length).toBe(before + 1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("stops sampling and unsubscribes on dispose", async () => {
  const { harness, hostChanged } = setup();
  const service = await startSampler(harness);
  expect(hostChanged).toHaveLength(1);
  await harness.lifecycle.dispose();
  await service.done;
  const after = harness.experimental_hostRpcCalls.length;
  await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 4);
  expect(harness.experimental_hostRpcCalls.length).toBe(after);
  expect(hostChanged).toHaveLength(0);
});

it("prints each machine's reading and the answer for a new chat", async () => {
  const { harness } = setup();
  try {
    await startSampler(harness);
    const text = await harness.runCli(["status"]);
    expect(text.exitCode).toBe(0);
    expect(text.stdout).toContain("Memory gate: on; 600 MB per thread");
    expect(text.stdout).toContain(
      "Build box (connected): 4.0 GB free, 0.6 GB needed for a new thread turn, pressure 0%, read 0 s ago; a new thread turn starts; 0 messages held here",
    );
    expect(text.stdout).toContain("Old (disconnected): no reading yet");
    const json = await harness.runCli(["status", "--json"]);
    expect(JSON.parse(json.stdout)).toMatchObject({
      settings: { enabled: true, reserveMb: 600, pressurePercent: 10, minRunning: 1 },
      hosts: [
        {
          id: "hst_1",
          answer: { action: "start" },
          reading: { supported: true },
          neededBytes: 600 * MIB,
          heldMessages: 0,
        },
        { id: "hst_2", answer: { action: "start", why: "few-running" }, reading: null },
      ],
      hiddenHosts: 0,
      heldMessages: 0,
      heldMessagesMachineUnknown: 0,
      heldMessagesError: null,
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("re-attempts nothing and leaves no timer behind after dispose", async () => {
  const { harness, state, decide, rechecks } = setup();
  state.reading = linux(300 * MIB);
  const service = await startSampler(harness);
  expect(await decide(newChat())).toMatchObject({ action: "wait" });
  await harness.lifecycle.dispose();
  await service.done;
  expect(vi.getTimerCount()).toBe(0);
  const before = rechecks();
  state.reading = linux(4 * GIB);
  await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 4);
  expect(rechecks()).toBe(before);
});

it("lets the turn through with a warning when the running list never answers", async () => {
  const { harness } = setup({ running: () => new Promise(() => {}) });
  try {
    await startSampler(harness);
    const answer = harness.registrations.hooks["message.dispatch"]!(newChat());
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(answer).resolves.toEqual({ action: "proceed" });
    expect(harness.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("memory check failed, the turn goes ahead"),
      }),
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("leaves no timer behind when disposed while the running list is being asked", async () => {
  const { harness } = setup({ running: () => new Promise(() => {}) });
  const service = await startSampler(harness);
  const answer = harness.registrations.hooks["message.dispatch"]!(newChat());
  await vi.advanceTimersByTimeAsync(0);
  await harness.lifecycle.dispose();
  await service.done;
  expect(vi.getTimerCount()).toBe(0);
  await expect(answer).resolves.toEqual({ action: "proceed" });
});

it("stops taking a machine for non-Linux once it connects again, until it answers anew", async () => {
  let answering = true;
  const { harness, hostChanged } = setup({
    settings: { minRunning: 0 },
    readMemory: () => {
      if (!answering) throw new Error("daemon is starting");
      return { supported: false };
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    answering = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await decide(newChat())).toEqual({ action: "proceed" });
    for (const callback of hostChanged) callback({ id: "hst_1", changes: ["host-connected"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(await decide(newChat())).toMatchObject({ action: "wait" });
    answering = true;
    for (const callback of hostChanged) callback({ id: "hst_1", changes: ["host-connected"] });
    await vi.advanceTimersByTimeAsync(0);
    expect(await decide(newChat())).toEqual({ action: "proceed" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("decides from a fresh reading after the wall clock jumps", async () => {
  const { harness } = setup();
  try {
    await startSampler(harness);
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(await harness.registrations.hooks["message.dispatch"]!(newChat())).toEqual({
      action: "proceed",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("does not let a turn through unchecked because the wall clock jumped", async () => {
  const { harness } = setup({
    readMemory: () => {
      throw new Error("daemon went away");
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
    vi.setSystemTime(Date.now() + 25_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
    vi.setSystemTime(Date.now() + 3_600_000);
    await expect(decide(newChat())).resolves.toMatchObject({ action: "wait" });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("warns once when a machine's turns go unchecked and says once when its readings are back", async () => {
  let failing = true;
  const { harness, hostChanged, state } = setup({
    readMemory: () => {
      if (failing) throw new Error("daemon went away");
      return state.reading;
    },
  });
  try {
    await startSampler(harness);
    const decide = harness.registrations.hooks["message.dispatch"]!;
    await decide(newChat());
    await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
    for (const threadId of ["thr_a", "thr_b", "thr_c"])
      await expect(decide(newChat(threadId))).resolves.toEqual({ action: "proceed" });
    failing = false;
    await vi.advanceTimersByTimeAsync(1);
    for (const callback of hostChanged) callback({ id: "hst_1", changes: ["host-connected"] });
    await vi.advanceTimersByTimeAsync(0);
    await decide(newChat("thr_d"));
    await decide(newChat("thr_e"));
    const said = (level: string) =>
      harness.logEntries.filter(
        (entry) => entry.level === level && entry.message.includes("memory reading"),
      );
    expect(said("warn").map((entry) => entry.message)).toEqual([
      "no memory reading from Build box for 30 s, new turns there go ahead unchecked",
    ]);
    expect(said("info").map((entry) => entry.message)).toEqual([
      "memory readings from Build box are back, new turns there are checked again",
    ]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("prints at most 50 machines and counts the rest", async () => {
  const hosts = Array.from({ length: 53 }, (_, index) =>
    makeHostResponse({
      id: `hst_${String(index)}`,
      name: `Box ${String(index)}`,
      status: "connected",
    }),
  );
  const { harness } = setup({ hosts });
  try {
    const text = (await harness.runCli(["status"])).stdout.split("\n");
    expect(text.filter((line) => line.startsWith("Box "))).toHaveLength(50);
    expect(text.at(-1)).toBe("…and 3 more machines");
    const json = JSON.parse((await harness.runCli(["status", "--json"])).stdout);
    expect(json.hosts).toHaveLength(50);
    expect(json.hiddenHosts).toBe(3);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("answers a wait without a time to send at", async () => {
  const { harness, state, decide } = setup();
  state.reading = linux(300 * MIB);
  try {
    await startSampler(harness);
    expect(await decide(newChat())).toEqual({
      action: "wait",
      reason: "Waiting for free memory on Build box",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("re-attempts a message stored after slow later hooks once memory is back, and lets it through", async () => {
  const s = setup({ settings: { minRunning: 0 }, running: async () => [], core: {} });
  s.state.reading = linux(300 * MIB);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat("thr_held"))).toMatchObject({ action: "wait" });
    s.state.reading = linux(700 * MIB);
    await vi.advanceTimersByTimeAsync(19_000);
    expect(s.rechecks()).toBe(0);
    await s.store(heldRow("thr_held"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.rechecks()).toBe(1);
    expect(s.state.offered).toEqual(["row_thr_held"]);
    expect(s.state.held).toEqual([]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(s.rechecks()).toBe(1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("does not chain re-attempts while memory stays short with a message held", async () => {
  const s = setup({
    settings: { minRunning: 0 },
    running: async () => [],
    held: [heldRow("thr_held")],
    core: {},
  });
  s.state.reading = linux(300 * MIB);
  try {
    await startSampler(s.harness);
    await vi.advanceTimersByTimeAsync(0);
    const first = s.rechecks();
    expect(s.state.offered.length).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.rechecks()).toBe(first);
    expect(s.state.held).toHaveLength(1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts a held message whose machine it does not know yet", async () => {
  const s = setup({ held: [heldRow("thr_other")] });
  s.state.reading = linux(0);
  try {
    await startSampler(s.harness);
    expect(s.harness.recheckCount).toBeGreaterThan(0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("looks at the held list again for a newly held message only", async () => {
  const s = setup({ held: [heldRow("thr_held")] });
  s.state.reading = linux(0);
  try {
    await startSampler(s.harness);
    await vi.advanceTimersByTimeAsync(0);
    const asks = s.state.heldAsks.length;
    await s.harness.emitThreadEvent("message.queued", { entry: heldRow("thr_held") });
    await s.harness.emitThreadEvent("message.queued", {
      entry: heldRow("thr_x", "row_x", "concurrency-limit"),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.heldAsks.length).toBe(asks);
    await s.harness.emitThreadEvent("message.queued", { entry: heldRow("thr_held", "row_new") });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.heldAsks.length).toBe(asks + 1);
    expect(new Set(s.state.heldAsks)).toEqual(new Set([`plugin:${PLUGIN_ID}`]));
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("shows nothing held and asks only for the held list after a later hook rejected its sends", async () => {
  let lists = 0;
  const s = setup({
    settings: { minRunning: 0 },
    running: async () => {
      lists += 1;
      return [];
    },
  });
  s.state.reading = linux(300 * MIB);
  try {
    await startSampler(s.harness);
    for (let index = 0; index < 12; index += 1)
      expect(await s.decide(newChat(`thr_rejected_${String(index)}`))).toMatchObject({
        action: "wait",
      });
    lists = 0;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(lists).toBe(0);
    expect(s.harness.recheckCount).toBe(0);
    expect(s.state.heldAsks.length).toBeGreaterThan(0);
    const status = await statusJson(s.harness);
    expect(status.heldMessages).toBe(0);
    expect(status.hosts[0]?.heldMessages).toBe(0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("keeps the share of a turn being prepared when a timed message to the same chat is queued", async () => {
  const s = setup({ settings: { minRunning: 0 }, running: async () => [] });
  s.state.reading = linux(1000 * MIB);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat("thr_a"))).toEqual({ action: "proceed" });
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
    expect(await s.decide(newChat("thr_a"))).toEqual({ action: "proceed" });
    for (const id of ["row_timed", "row_rescheduled"])
      await s.harness.emitThreadEvent("message.queued", {
        entry: makeQueueEntry({ id, threadId: "thr_a", waitingOn: { kind: "time" } }),
      });
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("frees the share when the very row it let through goes back to the queue under another wait", async () => {
  const s = setup({ settings: { minRunning: 0 }, running: async () => [] });
  s.state.reading = linux(1000 * MIB);
  try {
    await startSampler(s.harness);
    const row = heldRow("thr_a", "row_a");
    expect(await s.decide(newChat("thr_a", [row]))).toEqual({ action: "proceed" });
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
    await s.harness.emitThreadEvent("message.queued", {
      entry: heldRow("thr_a", "row_a_other", "concurrency-limit"),
    });
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
    await s.harness.emitThreadEvent("message.queued", {
      entry: heldRow("thr_a", "row_a", "concurrency-limit"),
    });
    expect(await s.decide(newChat("thr_b"))).toEqual({ action: "proceed" });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("keeps the share of a started turn that a running list read before the start does not show", async () => {
  let beforeAnswer: (() => Promise<unknown>) | undefined;
  const s = setup({
    settings: { minRunning: 0 },
    running: async () => {
      await beforeAnswer?.();
      return [];
    },
  });
  s.state.reading = linux(1000 * MIB);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat("thr_a"))).toEqual({ action: "proceed" });
    beforeAnswer = () => s.harness.emitThreadEvent("thread.active", thread("thr_a"));
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts on a later round a message an earlier instance held that core passed over", async () => {
  const s = setup({
    held: [heldRow("thr_old")],
    core: { passOver: () => performance.now() < 1_000 },
  });
  try {
    await startSampler(s.harness);
    expect(s.rechecks()).toBeGreaterThan(0);
    expect(s.state.offered).toEqual([]);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS + 1);
    expect(s.state.offered).toEqual(["row_thr_old"]);
    expect(s.state.held).toEqual([]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("lets held messages and new turns go while the sampler is stopped, saying so once per stop", async () => {
  const s = setup({ settings: { minRunning: 0 }, running: async () => [], core: {} });
  s.state.reading = linux(300 * MIB);
  const stops = () =>
    s.harness.logEntries.filter((entry) => entry.message.startsWith("memory sampler stopped"));
  try {
    const service = await startSampler(s.harness);
    expect(await s.decide(newChat("thr_held"))).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_held"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.rechecks()).toBe(0);
    service.controller.abort();
    await service.done;
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.offered).toEqual(["row_thr_held"]);
    expect(s.state.held).toEqual([]);
    expect(await s.decide(newChat("thr_next"))).toEqual({ action: "proceed" });
    expect(await s.decide(newChat("thr_third"))).toEqual({ action: "proceed" });
    expect(stops()).toEqual([expect.objectContaining({ level: "warn" })]);
    expect(await s.harness.runCli(["status"])).toMatchObject({
      stdout: expect.stringContaining(
        "a new thread turn starts unchecked: the memory sampler is stopped",
      ),
    });

    const again = await startSampler(s.harness);
    expect(await s.decide(newChat("thr_fourth"))).toMatchObject({ action: "wait" });
    again.controller.abort();
    await again.done;
    expect(stops()).toHaveLength(2);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts and warns once while the held list cannot be had", async () => {
  let failing = true;
  const s = setup({
    listHeld: async () => {
      if (failing) throw new Error("queue busy");
      return [];
    },
  });
  const warnings = () =>
    s.harness.logEntries.filter(
      (entry) =>
        entry.message === "could not check held messages, asking to re-attempt them: queue busy",
    ).length;
  try {
    await startSampler(s.harness);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 2);
    expect(warnings()).toBe(1);
    expect(s.harness.recheckCount).toBeGreaterThan(0);
    failing = false;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    const settled = s.harness.recheckCount;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(s.harness.recheckCount).toBe(settled);
    failing = true;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(warnings()).toBe(2);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("says in the status that held messages are unknown when the held list cannot be had", async () => {
  const s = setup({
    listHeld: async () => {
      throw new Error("queue busy");
    },
  });
  try {
    const text = (await s.harness.runCli(["status"])).stdout;
    expect(text).toContain("; held messages unknown");
    expect(text).toContain("could not list held messages: queue busy");
    expect(text).not.toContain("0 messages held here");
    expect(await statusJson(s.harness)).toMatchObject({
      hosts: [{ heldMessages: null }, { heldMessages: null }],
      heldMessages: null,
      heldMessagesMachineUnknown: null,
      heldMessagesError: "queue busy",
    });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("counts held messages per machine, and those on a machine not known yet", async () => {
  const s = setup({
    held: [heldRow("thr_a"), heldRow("thr_a", "row_a_2"), heldRow("thr_b")],
  });
  try {
    await s.decide(newChat("thr_a"));
    const text = (await s.harness.runCli(["status"])).stdout;
    expect(text).toContain("; 2 messages held here");
    expect(text).toContain("1 held message is on a machine not known yet");
    expect(await statusJson(s.harness)).toMatchObject({
      hosts: [{ id: "hst_1", heldMessages: 2 }, { heldMessages: 0 }],
      heldMessages: 3,
      heldMessagesMachineUnknown: 1,
    });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("warns once for a failed check across the hook and the check of held messages", async () => {
  let failing = false;
  const s = setup({
    running: async () => {
      if (failing) throw new Error("server busy");
      return [{ id: "thr_running", hostId: "hst_1" }];
    },
    held: [heldRow("thr_held")],
  });
  try {
    await startSampler(s.harness);
    failing = true;
    for (const threadId of ["thr_a", "thr_b", "thr_c", "thr_d", "thr_e"])
      expect(await s.decide(newChat(threadId))).toEqual({ action: "proceed" });
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(
      s.harness.logEntries.filter((entry) => entry.message.includes("server busy")),
    ).toHaveLength(1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("asks for the held list only, and re-attempts nothing, while nothing is held", async () => {
  let lists = 0;
  const s = setup({
    running: async () => {
      lists += 1;
      return [];
    },
  });
  try {
    await startSampler(s.harness);
    await s.harness.emitThreadEvent("message.cancelled", { entry: makeQueueEntry() });
    await s.harness.emitThreadEvent("message.dispatched", { entry: makeQueueEntry() });
    await s.harness.emitThreadEvent("thread.active", thread("thr_new"));
    await s.harness.emitThreadEvent("thread.idle", ended("thr_new"));
    await s.harness.setSettings({ reserveMb: 800 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.harness.recheckCount).toBe(0);
    expect(lists).toBe(0);
    expect(s.state.heldAsks.length).toBeGreaterThan(0);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it.each(["thread.idle", "thread.failed", "thread.archived", "thread.deleted"] as const)(
  "looks at the held messages on %s, and re-attempts one this instance did not know of",
  async (event) => {
    const s = setup();
    s.state.reading = linux(0);
    try {
      await startSampler(s.harness);
      expect(s.harness.recheckCount).toBe(0);
      s.state.held.push(heldRow("thr_other"));
      await s.harness.emitThreadEvent(event, ended("thr_running"));
      await vi.advanceTimersByTimeAsync(0);
      expect(s.harness.recheckCount).toBe(1);
    } finally {
      await s.harness.lifecycle.dispose();
    }
  },
);

it("does not re-attempt messages held for memory while memory does not change", async () => {
  let readable = false;
  const boxOf = (row: Row) =>
    row.threadId === "thr_new_box"
      ? { id: "hst_2", name: "New box" }
      : { id: "hst_1", name: "Build box" };
  const s = setup({
    settings: { minRunning: 0 },
    hosts: [
      makeHostResponse({ id: "hst_1", name: "Build box", status: "connected" }),
      makeHostResponse({ id: "hst_2", name: "New box", status: "connected" }),
    ],
    readMemory: (call) => {
      if (call.hostId === "hst_1") return linux(300 * MIB);
      if (!readable) throw new Error("daemon is starting");
      return linux(4 * GIB);
    },
    held: [
      ...Array.from({ length: 100 }, (_, index) => heldRow(`thr_${String(index)}`)),
      heldRow("thr_new_box"),
    ],
    core: { host: boxOf },
  });
  try {
    await startSampler(s.harness);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.held).toHaveLength(101);
    const atStart = s.harness.recheckCount;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.harness.recheckCount).toBe(atStart);
    readable = true;
    s.connect("hst_2");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.harness.recheckCount).toBe(atStart + 1);
    expect(s.state.held).toHaveLength(100);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(s.harness.recheckCount).toBe(atStart + 1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts a held message when a share ends 45 s after its turn started", async () => {
  const running = [{ id: "thr_running", hostId: "hst_1" }];
  const s = setup({ running: async () => running });
  s.state.reading = linux(1000 * MIB);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat("thr_a"))).toEqual({ action: "proceed" });
    running.push({ id: "thr_a", hostId: "hst_1" });
    await s.harness.emitThreadEvent("thread.active", thread("thr_a"));
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_b"));
    await vi.advanceTimersByTimeAsync(0);
    const before = s.harness.recheckCount;
    await vi.advanceTimersByTimeAsync(ADMISSION_WINDOW_MS - SAMPLE_INTERVAL_MS);
    expect(s.harness.recheckCount).toBe(before);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(s.harness.recheckCount).toBeGreaterThan(before);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts a held message once its machine has been unreadable for 30 s", async () => {
  const s = setup({
    readMemory: () => {
      throw new Error("daemon went away");
    },
  });
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_new"));
    await vi.advanceTimersByTimeAsync(0);
    const before = s.harness.recheckCount;
    await vi.advanceTimersByTimeAsync(READING_GRACE_MS - 1);
    expect(s.harness.recheckCount).toBe(before);
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(s.harness.recheckCount).toBeGreaterThan(before);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it.each(["thread.idle", "thread.failed", "thread.archived", "thread.deleted"] as const)(
  "re-attempts a held message when %s leaves fewer chats than always allowed",
  async (event) => {
    const running = [{ id: "thr_running", hostId: "hst_1" }];
    const s = setup({ running: async () => running });
    s.state.reading = linux(0);
    try {
      await startSampler(s.harness);
      expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
      await s.store(heldRow("thr_new"));
      await vi.advanceTimersByTimeAsync(0);
      const before = s.harness.recheckCount;
      const reads = s.harness.experimental_hostRpcCalls.length;
      running.length = 0;
      await s.harness.emitThreadEvent(event, ended("thr_running"));
      await vi.advanceTimersByTimeAsync(0);
      expect(s.harness.recheckCount).toBeGreaterThan(before);
      expect(s.harness.experimental_hostRpcCalls.length).toBe(reads + 1);
    } finally {
      await s.harness.lifecycle.dispose();
    }
  },
);

it("re-attempts a held message at once when a chat ends while the machine list is slow", async () => {
  const running = [{ id: "thr_running", hostId: "hst_1" }];
  let lists = 0;
  const s = setup({
    running: async () => running,
    listHosts: () => (++lists === 1 ? Promise.resolve(undefined) : new Promise(() => {})),
  });
  s.state.reading = linux(0);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_new"));
    await vi.advanceTimersByTimeAsync(0);
    const before = s.harness.recheckCount;
    running.length = 0;
    await s.harness.emitThreadEvent("thread.idle", ended("thr_running"));
    await vi.advanceTimersByTimeAsync(0);
    expect(lists).toBe(2);
    expect(s.harness.recheckCount).toBeGreaterThan(before);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it.each(["thread.idle", "thread.failed", "thread.archived", "thread.deleted"] as const)(
  "frees the share of a turn it let through on %s",
  async (event) => {
    const s = setup({ settings: { minRunning: 0 } });
    s.state.reading = linux(1000 * MIB);
    try {
      await startSampler(s.harness);
      expect(await s.decide(newChat("thr_a"))).toEqual({ action: "proceed" });
      expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
      await s.harness.emitThreadEvent(event, ended("thr_a"));
      expect(await s.decide(newChat("thr_b"))).toEqual({ action: "proceed" });
    } finally {
      await s.harness.lifecycle.dispose();
    }
  },
);

it("re-attempts held messages, with one warning, while the running list cannot be had", async () => {
  let failing = false;
  const s = setup({
    running: async () => {
      if (failing) throw new Error("server busy");
      return [{ id: "thr_running", hostId: "hst_1" }];
    },
  });
  s.state.reading = linux(0);
  const warnings = () =>
    s.harness.logEntries.filter(
      (entry) =>
        entry.message === "could not check held messages, asking to re-attempt them: server busy",
    ).length;
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_new"));
    await vi.advanceTimersByTimeAsync(0);
    const before = s.harness.recheckCount;
    failing = true;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(s.harness.recheckCount).toBeGreaterThan(before);
    expect(warnings()).toBe(1);
    expect(await s.decide(newChat("thr_b"))).toEqual({ action: "proceed" });
    failing = false;
    expect(await s.decide(newChat("thr_b"))).toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    failing = true;
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect(warnings()).toBe(2);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("re-attempts held messages when the gate is switched off", async () => {
  const s = setup();
  s.state.reading = linux(0);
  try {
    await startSampler(s.harness);
    expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
    await s.store(heldRow("thr_new"));
    await vi.advanceTimersByTimeAsync(0);
    const before = s.harness.recheckCount;
    await s.harness.setSettings({ enabled: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.harness.recheckCount).toBe(before + 1);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("says that readings are back from a sampler round with no turn asking", async () => {
  let failing = true;
  const s = setup({
    readMemory: () => {
      if (failing) throw new Error("daemon went away");
      return s.state.reading;
    },
  });
  try {
    await startSampler(s.harness);
    await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
    expect(await s.decide(newChat())).toEqual({ action: "proceed" });
    failing = false;
    await vi.advanceTimersByTimeAsync(1);
    s.connect("hst_1");
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 3);
    expect(
      s.harness.logEntries
        .filter((line) => line.message.includes("are back"))
        .map((line) => line.message),
    ).toEqual(["memory readings from Build box are back, new turns there are checked again"]);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("asks the server nothing more and leaves no timer after dispose with a check in flight", async () => {
  const hanging: (() => void)[] = [];
  let hang = false;
  let calls = 0;
  const s = setup({
    running: () => {
      calls += 1;
      if (!hang) return Promise.resolve([{ id: "thr_running", hostId: "hst_1" }]);
      return new Promise((resolve) => hanging.push(() => resolve([])));
    },
    held: [heldRow("thr_new")],
  });
  s.state.reading = linux(0);
  const service = await startSampler(s.harness);
  expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
  const answered = calls;
  hang = true;
  await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
  expect(hanging.length).toBeGreaterThan(0);
  const before = s.rechecks();
  await s.harness.lifecycle.dispose();
  await service.done;
  expect(vi.getTimerCount()).toBe(0);
  for (const resolve of hanging) resolve();
  await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS * 4);
  expect(s.rechecks()).toBe(before);
  expect(calls).toBe(answered + hanging.length);
  expect(s.harness.logEntries.filter((entry) => entry.level === "warn")).toEqual([]);
});

it("prints the budget of the group around a machine that has one", async () => {
  const s = setup();
  try {
    s.state.reading = linux(4 * GIB, { state: "ok", freeBytes: 2 * GIB });
    await startSampler(s.harness);
    expect((await s.harness.runCli(["status"])).stdout).toContain(
      "Build box (connected): 2.0 GB free (outer budget 2.0 GB free), 0.6 GB needed",
    );
    expect(JSON.parse((await s.harness.runCli(["status", "--json"])).stdout)).toMatchObject({
      hosts: [{ id: "hst_1", reading: { outer: { state: "ok", freeBytes: 2 * GIB } } }, {}],
    });
    s.state.reading = linux(4 * GIB, { state: "unavailable" });
    await vi.advanceTimersByTimeAsync(SAMPLE_INTERVAL_MS);
    expect((await s.harness.runCli(["status"])).stdout).toContain(
      "Build box (connected): free memory unknown (outer budget unavailable), 0.6 GB needed",
    );
    expect(JSON.parse((await s.harness.runCli(["status", "--json"])).stdout)).toMatchObject({
      hosts: [{ id: "hst_1", reading: { outer: { state: "unavailable" } } }, {}],
    });
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

it("holds turns for 30 s while the budget around a machine is unavailable, then lets them through unchecked", async () => {
  const s = setup();
  try {
    s.state.reading = linux(4 * GIB, { state: "unavailable" });
    await startSampler(s.harness);
    expect(await s.decide(newChat())).toMatchObject({ action: "wait" });
    await vi.advanceTimersByTimeAsync(READING_GRACE_MS);
    expect(await s.decide(newChat())).toEqual({ action: "proceed" });
    expect(s.harness.logEntries).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "no memory reading from Build box for 30 s, new turns there go ahead unchecked",
      }),
    );
  } finally {
    await s.harness.lifecycle.dispose();
  }
});
