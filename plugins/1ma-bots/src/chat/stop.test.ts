import { describe, expect, it } from "vitest";
import { stopTurn, type QueuedInput, type StopHost } from "./stop.js";
import { inputHash } from "./turns.js";

const fake = (queued: QueuedInput[] = []) => {
  const log: string[] = [];
  const host: StopHost = {
    status: async () => "active",
    stop: async () => {
      log.push("stop");
      return "stopping";
    },
    queued: async () => queued,
    dropQueued: async (_threadId, id) => {
      log.push(`drop ${id}`);
    },
  };
  return { host, log };
};

const rows: QueuedInput[] = [
  { id: "q_ours", originPluginId: "1ma-bots", text: "ours" },
  { id: "q_app", originPluginId: null, text: "ours" },
  { id: "q_other", originPluginId: "1ma-bots", text: "elsewhere" },
  { id: "q_file", originPluginId: "1ma-bots", text: null },
  { id: "q_ours_2", originPluginId: "1ma-bots", text: "ours too" },
];
const ours = (hash: string) => hash === inputHash("ours") || hash === inputHash("ours too");

describe("stopTurn", () => {
  it("drops only this chat's queued messages, then stops, checking before each change", async () => {
    const { host, log } = fake(rows);
    let checks = 0;
    const dropped = await stopTurn(host, "1ma-bots", "thr_1", ours, async () => {
      log.push("check");
      checks += 1;
      return true;
    });
    expect(dropped).toEqual([inputHash("ours"), inputHash("ours too")]);
    expect(log).toEqual(["check", "drop q_ours", "check", "drop q_ours_2", "check", "stop"]);
    expect(checks).toBe(3);
  });

  it("changes nothing more and does not stop once a check refuses", async () => {
    const refusedAt = async (n: number) => {
      const { host, log } = fake(rows);
      let checks = 0;
      const dropped = await stopTurn(host, "1ma-bots", "thr_1", ours, async () => ++checks < n);
      return { dropped, log };
    };
    expect(await refusedAt(1)).toEqual({ dropped: null, log: [] });
    expect(await refusedAt(2)).toEqual({ dropped: null, log: ["drop q_ours"] });
    expect(await refusedAt(3)).toEqual({ dropped: null, log: ["drop q_ours", "drop q_ours_2"] });
  });

  it("stops a turn with nothing queued after one check", async () => {
    const { host, log } = fake();
    expect(await stopTurn(host, "1ma-bots", "thr_1", ours, async () => true)).toEqual([]);
    expect(log).toEqual(["stop"]);
  });
});
