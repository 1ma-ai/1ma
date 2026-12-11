import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { ReleaseCommandState } from "../host-contract.js";
import { MIGRATIONS } from "../schema.js";
import {
  type AdvanceResult,
  DEFAULT_TIMEOUTS,
  type PullState,
  type QueuedHead,
  type ReleaseDeps,
  type ReleaseHost,
  advanceRun,
} from "./run.js";
import { ReleaseStore } from "./store.js";

const BASE = "a".repeat(40);
const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const CANDIDATE = "c".repeat(40);
const REVERT = "e".repeat(40);
const OTHER = "f".repeat(40);
const TARGET = "app";

const finished = (exitCode: number | null, signal: string | null = null, tail = "") =>
  ({ status: "finished", exitCode, signal, tail }) satisfies ReleaseCommandState;
const green = finished(0);

function harness() {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = new ReleaseStore(db);
  const state = {
    main: BASE,
    clock: 1_000,
    prepares: 0,
    pushCalls: 0,
    pushes: 0,
    reverts: 0,
    starts: [] as string[],
    pushFault: null as "before" | "after" | null,
    commands: new Map<string, ReleaseCommandState>(),
    queue: [
      { pr: 1, sha: HEAD_1 },
      { pr: 2, sha: HEAD_2 },
    ] as QueuedHead[],
    pulls: null as ((heads: readonly QueuedHead[]) => (PullState | null)[]) | null,
    reviewed: (_head: QueuedHead) => true,
  };
  const host: ReleaseHost = {
    async releasePrepare(input) {
      state.prepares++;
      await Promise.resolve();
      return {
        merged: input.heads.map((head) => head.pr),
        conflicts: [],
        candidateSha: CANDIDATE,
        worktree: "/data/release/app/tree",
      };
    },
    async releaseStartCommand(input) {
      const key = `${input.step}.${input.run ?? 0}`;
      state.starts.push(key);
      return state.commands.get(key) ?? { status: "running", tail: "" };
    },
    async releaseCommandStatus(input) {
      return (
        state.commands.get(`${input.step}.${input.run ?? 0}`) ?? { status: "absent", tail: "" }
      );
    },
    async releaseReadRemote() {
      return { sha: state.main };
    },
    async releasePush(input) {
      state.pushCalls++;
      if (state.pushFault === "before") {
        state.pushFault = null;
        throw new Error("connection reset");
      }
      if (state.main !== input.expectedOldSha) {
        return { status: "rejected", message: "! [rejected] (stale info)" };
      }
      state.main = input.newSha;
      state.pushes++;
      if (state.pushFault === "after") {
        state.pushFault = null;
        throw new Error("connection reset");
      }
      return { status: "pushed", message: "" };
    },
    async releaseRevertCommit() {
      state.reverts++;
      return { revertSha: REVERT };
    },
    async releaseCleanup() {
      return {};
    },
  };
  let attempts = 0;
  const deps: ReleaseDeps = {
    store,
    host,
    config: {
      repo: "o/app",
      repoPath: "/repos/app",
      remote: "origin",
      branch: "main",
      verify: ["./verify"],
      deploy: ["./deploy"],
      deployed: ["./deployed"],
      timeouts: { ...DEFAULT_TIMEOUTS },
      mode: "live",
    },
    queue: async () => state.queue,
    readPulls: async (heads) =>
      state.pulls
        ? state.pulls(heads)
        : heads.map((head) => ({ open: true, draft: false, headSha: head.sha, base: "main" })),
    reviewed: (head) => state.reviewed(head),
    newAttemptId: () => `a${++attempts}`,
    now: () => state.clock,
  };
  const advance = () => advanceRun(deps, TARGET);
  const untilFinished = async () => {
    const results: AdvanceResult[] = [];
    for (let index = 0; index < 20; index++) {
      const result = await advance();
      results.push(result);
      if (result.action === "finished") return results;
    }
    throw new Error(`no finish: ${results.map((result) => result.action).join(", ")}`);
  };
  return { state, store, deps, advance, untilFinished };
}

const actions = (results: AdvanceResult[]) => results.map((result) => result.action);

describe("advanceRun", () => {
  it("releases a batch along the happy path", async () => {
    const { state, store, untilFinished } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    const results = await untilFinished();
    expect(actions(results)).toEqual([
      "started",
      "prepared",
      "verified",
      "pushed",
      "deploy_finished",
      "finished",
    ]);
    expect(results.at(-1)).toMatchObject({ step: "done", outcome: "released", needsOwner: false });
    expect(state.main).toBe(CANDIDATE);
    expect(state.pushes).toBe(1);
    expect(store.getRun(TARGET, "a1")).toMatchObject({
      step: "done",
      outcome: "released",
      intent: null,
      candidateSha: CANDIDATE,
      publishedShaBefore: BASE,
      repo: "o/app",
    });
    expect(store.liveRun(TARGET)).toBeNull();
  });

  it("does not push again when the answer to a successful push is lost", async () => {
    const { state, untilFinished } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    state.pushFault = "after";
    const results = await untilFinished();
    expect(actions(results)).toEqual([
      "started",
      "prepared",
      "verified",
      "waiting",
      "pushed",
      "deploy_finished",
      "finished",
    ]);
    expect(results.at(-1)?.outcome).toBe("released");
    expect(state.pushCalls).toBe(1);
    expect(state.pushes).toBe(1);
  });

  it("pushes once when the push was lost before it reached the remote", async () => {
    const { state, store, advance, untilFinished } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    state.pushFault = "before";
    for (let index = 0; index < 3; index++) await advance();
    expect(await advance()).toMatchObject({ action: "waiting", detail: "connection reset" });
    expect(store.liveRun(TARGET)?.intent).toEqual({ action: "push", old: BASE, new: CANDIDATE });
    const results = await untilFinished();
    expect(results.at(-1)?.outcome).toBe("released");
    expect(state.pushCalls).toBe(2);
    expect(state.pushes).toBe(1);
  });

  it.each(["preparing", "pushing", "deploying", "checking_deploy", "reverting"] as const)(
    "holds the target after a persistent %s error reaches its limit",
    async (step) => {
      const { deps, state, store, advance } = harness();
      state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", finished(2));
      await advance();
      for (let index = 0; index < 5 && store.liveRun(TARGET)?.step !== step; index++) {
        await advance();
      }
      expect(store.liveRun(TARGET)?.step).toBe(step);
      const detail = `persistent ${step} error`;
      const fail = async () => {
        throw new Error(detail);
      };
      deps.host.releasePrepare = fail;
      deps.host.releasePush = async () => ({ status: "error", message: detail });
      deps.host.releaseStartCommand = fail;
      deps.host.releaseRevertCommit = fail;
      state.clock += 30 * 60_000 - 1;
      expect(await advance()).toMatchObject({ action: "waiting", detail, needsOwner: false });
      expect(store.isHeld(TARGET)).toBe(false);
      state.clock += 3 * 60_000;
      expect(await advance()).toMatchObject({
        outcome: "stopped_unknown",
        detail,
        needsOwner: true,
      });
      expect(store.isHeld(TARGET)).toBe(true);
      expect(store.liveRun(TARGET)).toBeNull();
    },
  );

  it("retries an unreadable verification once with a fresh deadline", async () => {
    const { deps, state, advance } = harness();
    await advance();
    await advance();
    deps.host.releaseStartCommand = async () => {
      throw new Error("host unavailable");
    };
    for (const action of ["verify_retry", "finished"]) {
      expect((await advance()).action).toBe("waiting");
      state.clock += DEFAULT_TIMEOUTS.verify + 3 * 60_000;
      expect(await advance()).toMatchObject({
        action,
        detail: expect.stringContaining("host unavailable"),
        outcome: action === "finished" ? "unverified" : null,
      });
    }
  });

  it("retries verification killed by a signal once on the same tree", async () => {
    const { state, untilFinished } = harness();
    state.commands
      .set("verify.0", finished(null, "SIGKILL"))
      .set("verify.1", finished(null, "SIGKILL"));
    const results = await untilFinished();
    expect(state.starts).toEqual(["verify.0", "verify.1"]);
    expect(state.prepares).toBe(1);
    expect(results.at(-1)?.outcome).toBe("unverified");
  });

  it("stops the target for the owner when main moved during a lost push", async () => {
    const { state, store, advance } = harness();
    state.commands.set("verify.0", green);
    state.pushFault = "before";
    for (let index = 0; index < 4; index++) await advance();
    state.main = OTHER;
    expect(await advance()).toMatchObject({
      action: "finished",
      step: "failed",
      outcome: "stopped_unknown",
      needsOwner: true,
    });
    expect(store.isHeld(TARGET)).toBe(true);
    expect(state.pushes).toBe(0);
    expect(await advance()).toMatchObject({ action: "held" });
  });

  it("gives the batch up without a hold when the push is rejected because main moved", async () => {
    const { state, store, advance } = harness();
    state.commands.set("verify.0", green);
    for (let index = 0; index < 3; index++) await advance();
    state.main = OTHER;
    expect(await advance()).toMatchObject({
      action: "finished",
      outcome: "nothing",
      needsOwner: false,
    });
    expect(store.isHeld(TARGET)).toBe(false);
    expect(state.main).toBe(OTHER);
  });

  it("gives up with nothing when a pull request got a new head during verification", async () => {
    const { state, advance } = harness();
    state.commands.set("verify.0", green);
    state.pulls = (heads) =>
      heads.map((head) => ({
        open: true,
        draft: false,
        headSha: head.pr === 2 ? OTHER : head.sha,
        base: "main",
      }));
    for (let index = 0; index < 3; index++) await advance();
    expect(await advance()).toMatchObject({
      action: "finished",
      outcome: "nothing",
      detail: "#2 has a new head",
    });
    expect(state.pushCalls).toBe(0);
  });

  it("gives up with nothing when a head's review stopped counting during verification", async () => {
    const { state, advance } = harness();
    state.commands.set("verify.0", green);
    for (let index = 0; index < 2; index++) await advance();
    state.reviewed = (head) => head.pr !== 2;
    await advance();
    expect(await advance()).toMatchObject({
      action: "finished",
      outcome: "nothing",
      detail: "#2 review no longer counts",
    });
    expect(state.pushCalls).toBe(0);
  });

  it("sends no lost push again once a head's review stopped counting", async () => {
    const { state, store, advance } = harness();
    state.commands.set("verify.0", green);
    state.pushFault = "before";
    for (let index = 0; index < 3; index++) await advance();
    expect(await advance()).toMatchObject({ action: "waiting", detail: "connection reset" });
    expect(store.liveRun(TARGET)?.intent).toEqual({ action: "push", old: BASE, new: CANDIDATE });
    state.reviewed = (head) => head.pr !== 2;
    expect(await advance()).toMatchObject({
      action: "finished",
      outcome: "nothing",
      detail: "#2 review no longer counts",
    });
    expect(state.pushCalls).toBe(1);
    expect(state.main).toBe(BASE);
  });

  it("releases the same heads once a later review releases them again", async () => {
    const { state, advance, untilFinished } = harness();
    state.queue = [{ pr: 1, sha: HEAD_1, review: "r1" }];
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    state.reviewed = () => false;
    expect((await untilFinished()).at(-1)).toMatchObject({ outcome: "nothing" });
    expect(await advance()).toMatchObject({ action: "unchanged" });
    state.queue = [{ pr: 1, sha: HEAD_1, review: "r2" }];
    state.reviewed = () => true;
    expect((await untilFinished()).at(-1)).toMatchObject({ outcome: "released" });
  });

  it("does not run again a run stored before heads carried their review", async () => {
    const { state, store, advance, untilFinished } = harness();
    state.queue = [{ pr: 1, sha: HEAD_1 }];
    state.commands.set("verify.0", finished(1));
    await untilFinished();
    expect(store.lastFinished(TARGET)?.heads[0]).not.toHaveProperty("review");
    state.queue = [{ pr: 1, sha: HEAD_1, review: "r1" }];
    expect(await advance()).toMatchObject({ action: "unchanged" });
  });

  it("waits without changes when the pull requests were read partially", async () => {
    const { state, store, advance } = harness();
    state.commands.set("verify.0", green);
    state.pulls = (heads) =>
      heads.map((head) =>
        head.pr === 1 ? null : { open: true, draft: false, headSha: head.sha, base: "main" },
      );
    for (let index = 0; index < 3; index++) await advance();
    expect(await advance()).toMatchObject({ action: "waiting" });
    expect(store.liveRun(TARGET)).toMatchObject({ step: "pushing", intent: null });
    expect(state.pushCalls).toBe(0);
  });

  it("retries a lost verification once on the same tree", async () => {
    const { state, untilFinished } = harness();
    state.commands
      .set("verify.0", { status: "lost", tail: "" })
      .set("verify.1", green)
      .set("deploy.0", green)
      .set("deployed.0", green);
    const results = await untilFinished();
    expect(actions(results).slice(0, 4)).toEqual([
      "started",
      "prepared",
      "verify_retry",
      "verified",
    ]);
    expect(results.at(-1)?.outcome).toBe("released");
    expect(state.prepares).toBe(1);
  });

  it("gives up after a second lost verification", async () => {
    const { state, untilFinished } = harness();
    state.commands
      .set("verify.0", finished(null, "timeout"))
      .set("verify.1", { status: "lost", tail: "" });
    const results = await untilFinished();
    expect(results.at(-1)).toMatchObject({ step: "failed", outcome: "unverified" });
    expect(state.pushCalls).toBe(0);
  });

  it("fails red with the log tail when verification fails", async () => {
    const { state, untilFinished } = harness();
    state.commands.set("verify.0", finished(1, null, "test failed: boom\n"));
    const results = await untilFinished();
    expect(results.at(-1)).toMatchObject({
      step: "failed",
      outcome: "red",
      tail: "test failed: boom\n",
    });
    expect(state.pushCalls).toBe(0);
  });

  it("reverts main when the deploy failed before going live", async () => {
    const { state, untilFinished } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", finished(2));
    const results = await untilFinished();
    expect(actions(results).slice(-2)).toEqual(["deploy_failed", "finished"]);
    expect(results.at(-1)).toMatchObject({ step: "done", outcome: "reverted", needsOwner: false });
    expect(state.main).toBe(REVERT);
    expect(state.pushes).toBe(2);
  });

  it("stops the target for the owner when the deploy outcome is unknown", async () => {
    const { state, store, untilFinished } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", finished(1));
    const results = await untilFinished();
    expect(results.at(-1)).toMatchObject({ outcome: "stopped_unknown", needsOwner: true });
    expect(store.isHeld(TARGET)).toBe(true);
    expect(state.main).toBe(CANDIDATE);
  });

  it("stops the target for the owner when the deploy check runs past its limit", async () => {
    const { state, store, advance } = harness();
    state.commands.set("verify.0", green).set("deploy.0", green);
    for (let index = 0; index < 5; index++) await advance();
    expect(await advance()).toMatchObject({ action: "waiting", step: "checking_deploy" });
    state.clock += DEFAULT_TIMEOUTS.deployed + 10 * 60_000;
    expect(await advance()).toMatchObject({ outcome: "stopped_unknown", needsOwner: true });
    expect(store.isHeld(TARGET)).toBe(true);
  });

  it("does not start a new attempt while the target is on hold", async () => {
    const { state, store, advance } = harness();
    store.addHold(TARGET, "person", null, "panel", state.clock);
    expect(await advance()).toMatchObject({ action: "held" });
    expect(store.liveRun(TARGET)).toBeNull();
    store.liftHolds(TARGET, ["person"]);
    expect(await advance()).toMatchObject({ action: "started" });
  });

  it("keeps the failure tail on the finished run", async () => {
    const { state, store, untilFinished } = harness();
    state.commands.set("verify.0", finished(1, null, "test failed: boom\n"));
    await untilFinished();
    expect(store.getRun(TARGET, "a1")).toMatchObject({ tail: "test failed: boom\n" });
  });

  it("finishes a shadow run after verification without pushing", async () => {
    const { deps, state, store, untilFinished } = harness();
    deps.config.mode = "shadow";
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    const results = await untilFinished();
    expect(actions(results)).toEqual(["started", "prepared", "finished"]);
    expect(results.at(-1)).toMatchObject({ step: "done", outcome: "shadow" });
    expect(state.pushCalls).toBe(0);
    expect(state.starts).toEqual(["verify.0"]);
    expect(store.getRun(TARGET, "a1")).toMatchObject({ mode: "shadow" });
  });

  it("keeps the mode a run started with when the setting changes", async () => {
    const { deps, state, advance, untilFinished } = harness();
    deps.config.mode = "shadow";
    state.commands.set("verify.0", green);
    expect(await advance()).toMatchObject({ action: "started" });
    deps.config.mode = "live";
    const results = await untilFinished();
    expect(results.at(-1)).toMatchObject({ outcome: "shadow" });
    expect(state.pushCalls).toBe(0);
  });

  it("does not run the same heads on the same main again until the owner retries", async () => {
    const { state, store, advance, untilFinished } = harness();
    state.queue = [{ pr: 2, sha: HEAD_2 }];
    state.commands.set("verify.0", finished(1));
    await untilFinished();
    expect(await advance()).toMatchObject({ action: "unchanged" });
    expect(store.liveRun(TARGET)).toBeNull();
    state.queue = [{ pr: 1, sha: HEAD_1 }];
    expect(await advance()).toMatchObject({ action: "started" });
  });

  it("runs the same heads again after the owner retries the last run", async () => {
    const { state, store, advance, untilFinished } = harness();
    state.queue = [{ pr: 1, sha: HEAD_1 }];
    state.commands.set("verify.0", finished(1));
    await untilFinished();
    expect(await advance()).toMatchObject({ action: "unchanged" });
    expect(store.retryRun(TARGET, "a1", state.clock)).toBe(true);
    expect(await advance()).toMatchObject({ action: "started" });
  });

  it("runs the same heads again once main moved", async () => {
    const { state, advance, untilFinished } = harness();
    state.commands.set("verify.0", finished(1));
    await untilFinished();
    state.main = OTHER;
    expect(await advance()).toMatchObject({ action: "started" });
  });

  it("has nothing to release when the heads are already in main", async () => {
    const { state, untilFinished } = harness();
    state.main = CANDIDATE;
    state.commands.set("verify.0", green).set("deploy.0", green).set("deployed.0", green);
    const results = await untilFinished();
    expect(results.at(-1)).toMatchObject({ step: "failed", outcome: "nothing" });
    expect(state.starts).toEqual([]);
    expect(state.pushCalls).toBe(0);
  });

  it("takes one step when called twice at once", async () => {
    const { state, advance } = harness();
    const starts = await Promise.all([advance(), advance()]);
    expect(starts.map((result) => result.action).toSorted()).toEqual(["busy", "started"]);
    const steps = await Promise.all([advance(), advance()]);
    expect(steps.map((result) => result.action).toSorted()).toEqual(["busy", "prepared"]);
    expect(state.prepares).toBe(1);
  });
});
