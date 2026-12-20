import { describe, expect, it } from "vitest";
import { STOP_SETTLE_MS, stopTurn, type QueuedInput, type StopHost } from "./stop.js";
import { inputHash } from "./turns.js";

const fake = (statuses: (string | null)[], queued: QueuedInput[] = []) => {
  const log: string[] = [];
  let now = 0;
  const host: StopHost = {
    status: async () => {
      log.push("status");
      return statuses.length > 0 ? statuses.shift()! : "stopping";
    },
    stop: async () => {
      log.push("stop");
      return "stopping";
    },
    queued: async () => queued,
    dropQueued: async (_threadId, id) => {
      log.push(`drop ${id}`);
    },
    sleep: async (ms) => {
      now += ms;
    },
    now: () => now,
  };
  return { host, log, now: () => now };
};

describe("stopTurn", () => {
  it("drops this chat's queued messages before the stop and waits until it settles", async () => {
    const { host, log } = fake(
      ["stopping", "idle"],
      [
        { id: "q_ours", originPluginId: "1ma-bots", text: "ours" },
        { id: "q_app", originPluginId: null, text: "ours" },
        { id: "q_other", originPluginId: "1ma-bots", text: "elsewhere" },
        { id: "q_file", originPluginId: "1ma-bots", text: null },
      ],
    );
    const dropped = await stopTurn(host, "1ma-bots", "thr_1", (hash) => hash === inputHash("ours"));
    expect(dropped).toEqual([inputHash("ours")]);
    expect(log).toEqual(["drop q_ours", "stop", "status", "status"]);
  });

  it("gives up waiting after the settle time and on a task that is gone", async () => {
    const stuck = fake([]);
    await stopTurn(stuck.host, "1ma-bots", "thr_1", () => true);
    expect(stuck.now()).toBeGreaterThanOrEqual(STOP_SETTLE_MS);
    expect(stuck.now()).toBeLessThan(STOP_SETTLE_MS + 1000);
    const gone = fake([null]);
    await stopTurn(gone.host, "1ma-bots", "thr_1", () => true);
    expect(gone.log).toEqual(["stop", "status"]);
  });
});
