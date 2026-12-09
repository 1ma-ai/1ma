import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { ReleaseCommandState } from "../host-contract.js";
import type { PullRequest } from "../github/reader.js";
import { PrStore } from "../pr-store.js";
import { MIGRATIONS } from "../schema.js";
import type { Target } from "./contract.js";
import { Releases } from "./releases.js";
import { Reviews } from "./reviews.js";
import type { ReleaseHost } from "./run.js";
import { ReleaseStore } from "./store.js";

const BASE = "a".repeat(40);
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const OLD = "9".repeat(40);
const CANDIDATE = "c".repeat(40);
const OTHER = "f".repeat(40);
const finished = (exitCode: number | null, tail = "") =>
  ({ status: "finished", exitCode, signal: null, tail }) satisfies ReleaseCommandState;

const pull: PullRequest = {
  repo: "a/b",
  number: 1,
  headSha: H1,
  state: "open",
  headRepo: "a/b",
  headRef: "fix",
  author: "bot",
  createdAt: 1,
  updatedAt: 2,
  draft: false,
  baseRef: "main",
};

function fixture(mode: "shadow" | "live" = "live") {
  const db = new Database(":memory:");
  MIGRATIONS.forEach((sql) => db.exec(sql));
  const links = new PrStore(db);
  let now = 10;
  const target: Target = {
    id: "app",
    repo: "a/b",
    macRepoPath: "/repo",
    ownerPaths: [],
    reviewModels: [{ providerId: "codex", model: "m" }],
    mode,
    landing: "push",
    verify: ["./verify"],
    deploy: ["./deploy"],
    deployed: ["./deployed"],
  };
  const heads = new Map<number, string>();
  const record = (number: number, head: string, change: Partial<PullRequest> = {}) => {
    heads.set(number, head);
    links.record(
      { ...pull, number, headSha: head, ...change },
      { kind: "claim", serverId: "linux", threadId: `author-${number}` },
      null,
      now,
    );
  };
  const review = (
    number: number,
    head: string,
    fields: {
      state?: string;
      blockers?: unknown[];
      ownerNeeded?: boolean;
      attention?: string | null;
    } = {},
  ) => {
    const attempt =
      (
        db
          .prepare(
            "SELECT COUNT(*) AS n FROM release_reviews WHERE repo='a/b' AND pr=? AND head_sha=?",
          )
          .get(number, head) as { n: number }
      ).n + 1;
    db.prepare(
      `INSERT INTO release_reviews(attempt_id,target_id,repo,pr,head_sha,attempt,model_index,repo_path,state,
        blockers_json,owner_needed,owner_attention,created_at,updated_at)
       VALUES(?,'app','a/b',?,?,?,0,'/repo',?,?,?,?,1,1)`,
    ).run(
      `rev-${number}-${head.slice(0, 4)}-${attempt}`,
      number,
      head,
      attempt,
      fields.state ?? "done",
      JSON.stringify(fields.blockers ?? []),
      Number(fields.ownerNeeded ?? false),
      fields.attention ?? null,
    );
  };
  const state = {
    main: BASE,
    pushes: 0,
    cleanups: 0,
    prepareFails: false,
    rejectPush: null as string | null,
    red: new Set<number>(),
    commands: new Map<string, ReleaseCommandState>([
      ["verify", finished(0)],
      ["deploy", finished(0)],
      ["deployed", finished(0)],
    ]),
  };
  const trees = new Map<string, { prs: number[]; candidate: string }>();
  const host: ReleaseHost = {
    releasePrepare: async (input) => {
      if (state.prepareFails) throw Error("host unavailable");
      const tree = trees.get(input.attemptId) ?? {
        prs: input.heads.map((head) => head.pr),
        candidate: trees.size === 0 ? CANDIDATE : String(trees.size).padStart(40, "d"),
      };
      trees.set(input.attemptId, tree);
      return {
        merged: tree.prs,
        conflicts: [],
        candidateSha: tree.candidate,
        worktree: "/data/tree",
      };
    },
    releaseStartCommand: async (input) =>
      input.step === "verify" && trees.get(input.attemptId)?.prs.some((pr) => state.red.has(pr))
        ? finished(1, "red")
        : (state.commands.get(input.step) ?? { status: "running", tail: "" }),
    releaseCommandStatus: async (input) =>
      state.commands.get(input.step) ?? { status: "absent", tail: "" },
    releaseReadRemote: async () => ({ sha: state.main }),
    releasePush: async (input) => {
      if (state.rejectPush !== null) return { status: "rejected", message: state.rejectPush };
      if (state.main !== input.expectedOldSha) return { status: "rejected", message: "stale" };
      state.main = input.newSha;
      state.pushes++;
      return { status: "pushed", message: "" };
    },
    releaseRevertCommit: async () => ({ revertSha: OTHER }),
    releaseCleanup: async () => {
      state.cleanups++;
      return {};
    },
  };
  const io = {
    host,
    readPull: async (_repo: string, number: number) => ({
      ...pull,
      number,
      headSha: heads.get(number) ?? H1,
    }),
    notify: vi.fn(async (_title: string, _body: string) => true),
    language: async () => "en" as const,
    spawnHelper: vi.fn(async () => "thr_helper"),
    findHelper: vi.fn(async (): Promise<string | null> => null),
    warn: vi.fn(),
    changed: vi.fn(),
  };
  const reviews = { retry: vi.fn(() => true) };
  let ids = 0;
  const releases = new Releases(
    db,
    () => [target],
    io,
    reviews,
    () => now,
    () => `run-${++ids}`,
  );
  const messages = () =>
    db
      .prepare("SELECT pr, kind, text, server_id, thread_id FROM release_messages ORDER BY pr")
      .all() as {
      pr: number;
      kind: string;
      text: string;
      server_id: string;
      thread_id: string;
    }[];
  const pass = () => {
    db.prepare("UPDATE pr_links SET observed_at = ?").run(now);
    return releases.pass(now, () => true);
  };
  const runs = () =>
    (
      db.prepare("SELECT outcome, heads_json FROM release_runs ORDER BY rowid").all() as {
        outcome: string | null;
        heads_json: string;
      }[]
    ).map((run) => ({
      outcome: run.outcome,
      prs: (JSON.parse(run.heads_json) as { pr: number }[]).map((head) => head.pr),
    }));
  const passes = async (count: number) => {
    for (let index = 0; index < count; index++) await pass();
  };
  return {
    db,
    target,
    record,
    review,
    state,
    io,
    reviews,
    releases,
    messages,
    pass,
    passes,
    runs,
    store: new ReleaseStore(db),
    links,
    tick: (ms: number) => {
      now += ms;
    },
    now: () => now,
  };
}

it("queues only heads accepted at exactly that head, with owner approval where needed", () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2, { blockers: [{ file: "x", line: 1, scenario: "s" }] });
  f.record(3, "3".repeat(40));
  f.review(3, "3".repeat(40), { ownerNeeded: true });
  f.record(4, "4".repeat(40));
  f.review(4, OLD);
  f.record(5, "5".repeat(40));
  f.review(5, "5".repeat(40), { ownerNeeded: true });
  f.record(6, "6".repeat(40));
  f.review(6, "6".repeat(40), { state: "running" });
  f.record(7, "7".repeat(40), { draft: true });
  f.review(7, "7".repeat(40));
  f.db.prepare("INSERT INTO release_approvals VALUES('a/b', 5, ?, 1)").run("5".repeat(40));
  f.db.prepare("INSERT INTO release_approvals VALUES('a/b', 3, ?, 1)").run(OLD);
  expect(f.releases.queue(f.target, f.now())).toEqual([
    { pr: 1, sha: H1 },
    { pr: 5, sha: "5".repeat(40) },
  ]);
  expect(f.releases.queue(f.target, f.now() + 1)).toEqual([]);
});

it("uses only the latest review attempt at a head", () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.review(1, H1, { state: "queued" });
  expect(f.releases.queue(f.target, f.now())).toEqual([]);
});

it("releases a live batch, tells each author once with the SHA and the owner once", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2);
  await f.passes(8);
  expect(f.state.main).toBe(CANDIDATE);
  expect(f.messages()).toEqual([
    expect.objectContaining({ pr: 1, kind: "released", server_id: "linux", thread_id: "author-1" }),
    expect.objectContaining({ pr: 2, kind: "released", thread_id: "author-2" }),
  ]);
  expect(f.messages()[0]?.text).toContain(CANDIDATE);
  expect(f.io.notify).toHaveBeenCalledOnce();
  expect(f.io.notify.mock.calls[0]?.[0]).toBe("Released: a/b");
  expect(f.state.cleanups).toBe(1);
  expect(f.io.changed).toHaveBeenCalled();
});

it("runs a shadow batch without pushing, messages or notifications", async () => {
  const f = fixture("shadow");
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(6);
  expect(f.state.pushes).toBe(0);
  expect(f.messages()).toEqual([]);
  expect(f.io.notify).not.toHaveBeenCalled();
  expect(f.db.prepare("SELECT outcome FROM release_runs").all()).toEqual([{ outcome: "shadow" }]);
});

it("tells authors of a red batch the reason with a capped log tail", async () => {
  const f = fixture();
  f.state.commands.set("verify", finished(1, "x".repeat(10000) + "the end"));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(4);
  const [message] = f.messages();
  expect(message).toMatchObject({ pr: 1, kind: "failed" });
  expect(message?.text).toContain("verification failed");
  expect(message?.text).toContain("the end");
  expect(message?.text.length).toBeLessThan(3000);
  expect(f.io.notify.mock.calls.map((call) => call[0])).toEqual(["Release failed: a/b"]);
});

it("tells authors and the owner when a run stops for the owner", async () => {
  const f = fixture();
  f.state.commands.set("deployed", finished(1));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(8);
  expect(f.messages()).toEqual([expect.objectContaining({ pr: 1, kind: "stopped" })]);
  expect(f.io.notify.mock.calls.map((call) => call[0])).toEqual(["Needs your decision: a/b"]);
  expect(f.store.isHeld("app")).toBe(true);
});

it("does not fail the pass without a device and logs that once", async () => {
  const f = fixture();
  f.io.notify.mockResolvedValue(false);
  f.record(1, H1);
  f.review(1, H1, { attention: "review_failed", state: "failed" });
  f.record(2, H2);
  f.review(2, H2, { ownerNeeded: true });
  await f.passes(2);
  expect(f.io.notify).toHaveBeenCalledTimes(2);
  expect(f.io.warn).toHaveBeenCalledOnce();
});

it("asks the owner once per review decision and per head awaiting approval", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, {
    attention: "undeliverable",
    blockers: [{ file: "x", line: 1, scenario: "s" }],
  });
  f.record(2, H2);
  f.review(2, H2, { ownerNeeded: true });
  await f.passes(3);
  expect(f.io.notify.mock.calls.map((call) => call[1]).toSorted()).toEqual([
    `a/b#1 ${H1.slice(0, 10)}: the author task is gone, findings were not delivered`,
    `a/b#2 ${H2.slice(0, 10)}: owner approval is needed at this head`,
  ]);
  f.record(2, OLD);
  f.review(2, OLD, { ownerNeeded: true });
  await f.pass();
  expect(f.io.notify).toHaveBeenCalledTimes(3);
});

it("does not notify the owner about a shadow target", async () => {
  const f = fixture("shadow");
  f.record(1, H1);
  f.review(1, H1, { ownerNeeded: true });
  await f.pass();
  expect(f.io.notify).not.toHaveBeenCalled();
});

it("stops and continues a target", async () => {
  const f = fixture();
  expect(await f.releases.act({ action: "stop", targetId: "app" })).toEqual({
    ok: true,
    refusal: null,
  });
  expect(f.store.isHeld("app")).toBe(true);
  await f.releases.act({ action: "continue", targetId: "app" });
  expect(f.store.isHeld("app")).toBe(false);
  expect(await f.releases.act({ action: "stop", targetId: "other" })).toEqual({
    ok: false,
    refusal: "unknown_target",
  });
});

it("approves only the current head and the approval does not carry over", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, { ownerNeeded: true });
  expect(await f.releases.act({ action: "approve", targetId: "app", pr: 1, head: OLD })).toEqual({
    ok: false,
    refusal: "not_current",
  });
  expect(await f.releases.act({ action: "approve", targetId: "app", pr: 2, head: H1 })).toEqual({
    ok: false,
    refusal: "not_current",
  });
  expect(await f.releases.act({ action: "approve", targetId: "app", pr: 1, head: H1 })).toEqual({
    ok: true,
    refusal: null,
  });
  expect(f.releases.queue(f.target, f.now())).toEqual([{ pr: 1, sha: H1 }]);
  f.record(1, H2);
  f.review(1, H2, { ownerNeeded: true });
  expect(f.releases.queue(f.target, f.now())).toEqual([]);
});

it("refuses an approval where the review did not ask for one", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  expect(await f.releases.act({ action: "approve", targetId: "app", pr: 1, head: H1 })).toEqual({
    ok: false,
    refusal: "not_allowed",
  });
});

it("retries a run stopped for the owner only while main is still at its base", async () => {
  const f = fixture();
  f.state.prepareFails = true;
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(2);
  f.tick(31 * 60_000);
  await f.pass();
  expect(f.store.isHeld("app")).toBe(true);
  expect(f.messages()).toEqual([expect.objectContaining({ kind: "stopped" })]);
  f.state.main = OTHER;
  expect(
    await f.releases.act({ action: "retry_run", targetId: "app", attemptId: "run-1" }),
  ).toEqual({ ok: false, refusal: "main_moved" });
  f.state.main = BASE;
  expect(
    await f.releases.act({ action: "retry_run", targetId: "app", attemptId: "run-1" }),
  ).toEqual({ ok: true, refusal: null });
  expect(f.store.isHeld("app")).toBe(false);
  f.state.prepareFails = false;
  await f.pass();
  expect(f.store.liveRun("app")).toMatchObject({ attemptId: "run-2" });
});

it("retries a red run only once and not a released one", async () => {
  const f = fixture();
  f.state.commands.set("verify", finished(1));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(4);
  expect(f.releases.view(true).targets[0]?.waiting).toContain("Retry");
  const retry = { action: "retry_run", targetId: "app", attemptId: "run-1" } as const;
  expect(await f.releases.act(retry)).toEqual({ ok: true, refusal: null });
  expect(await f.releases.act(retry)).toEqual({ ok: false, refusal: "not_allowed" });
});

it("passes a review retry on for a failed review at the current head", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, { state: "failed", attention: "review_failed" });
  expect(
    await f.releases.act({ action: "retry_review", targetId: "app", pr: 1, head: H1 }),
  ).toEqual({ ok: true, refusal: null });
  expect(f.reviews.retry).toHaveBeenCalledWith("a/b", 1, H1);
  f.reviews.retry.mockReturnValue(false);
  expect(
    await f.releases.act({ action: "retry_review", targetId: "app", pr: 1, head: H1 }),
  ).toEqual({ ok: false, refusal: "not_allowed" });
});

it("starts one helper per head and only when the author is gone", async () => {
  const f = fixture();
  const findings = [{ file: "x", line: 1, scenario: "s" }];
  f.record(1, H1);
  f.review(1, H1, { blockers: findings });
  const helper = { action: "helper", targetId: "app", pr: 1, head: H1 } as const;
  expect(await f.releases.act(helper)).toEqual({ ok: false, refusal: "not_allowed" });
  f.review(1, H1, { blockers: findings, attention: "author_silent" });
  const both = await Promise.all([f.releases.act(helper), f.releases.act(helper)]);
  expect(both.map((r) => r.refusal).toSorted()).toEqual(["helper_exists", null]);
  expect(f.io.spawnHelper).toHaveBeenCalledOnce();
  expect(f.io.spawnHelper.mock.calls[0]).toEqual([
    f.target,
    { repo: "a/b", pr: 1, head: H1, findings: JSON.stringify(findings) },
  ]);
  expect(f.releases.view(true).targets[0]?.queue[0]?.helperThreadId).toBe("thr_helper");
});

it("frees the helper slot when the spawn surely failed", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, {
    blockers: [{ file: "x", line: 1, scenario: "s" }],
    attention: "undeliverable",
  });
  f.io.spawnHelper.mockRejectedValueOnce(Error("boom"));
  const helper = { action: "helper", targetId: "app", pr: 1, head: H1 } as const;
  expect(await f.releases.act(helper)).toEqual({ ok: false, refusal: "failed" });
  expect(await f.releases.act(helper)).toEqual({ ok: true, refusal: null });
});

it("shows the queue, the live step, the published SHA and the last pass", async () => {
  const f = fixture();
  f.state.commands.set("deploy", { status: "running", tail: "" });
  f.record(1, H1);
  f.review(1, H1, { ownerNeeded: true });
  await f.pass();
  let view = f.releases.view(true).targets[0];
  expect(view).toMatchObject({
    id: "app",
    mode: "live",
    queue: [{ pr: 1, head: H1, review: "owner_needed", canApprove: true }],
    run: null,
    lastPassAt: f.now(),
  });
  await f.releases.act({ action: "approve", targetId: "app", pr: 1, head: H1 });
  f.tick(1000);
  await f.passes(4);
  view = f.releases.view(true).targets[0];
  expect(view?.queue[0]?.review).toBe("approved");
  expect(view?.run).toMatchObject({ step: "deploying", prs: [1] });
  f.state.commands.set("deploy", finished(0));
  await f.passes(2);
  expect(f.releases.view(true).targets[0]?.publishedSha).toBe(CANDIDATE);
});

it("explains why a target without commands does not release", async () => {
  const f = fixture();
  delete f.target.deploy;
  await f.pass();
  expect(f.releases.view(true).targets[0]?.problem).toContain("deploy");
  expect(f.store.liveRun("app")).toBeNull();
});

it("delivers a release message after the pull request was merged", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(8);
  f.record(1, H1, { state: "merged" });
  const send = vi.fn(async () => "sent" as const);
  const reviews = new Reviews(
    f.db,
    () => [f.target],
    {
      warn: vi.fn(),
      prepare: vi.fn(),
      spawn: vi.fn(),
      find: vi.fn(),
      resume: vi.fn(),
      clean: vi.fn(async () => {}),
      language: async () => "en" as const,
      send,
    },
    f.now,
  );
  await reviews.pass(f.now());
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0]).toEqual([expect.objectContaining({ kind: "released" }), null]);
  expect(f.db.prepare("SELECT state FROM release_messages").get()).toEqual({ state: "sent" });
});

it("does not queue a reverted head again or call it released", async () => {
  const f = fixture();
  f.state.commands.set("deployed", finished(2));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(8);
  expect(f.runs()).toEqual([{ outcome: "reverted", prs: [1] }]);
  f.state.commands.set("deployed", finished(0));
  await f.passes(8);
  expect(f.runs()).toHaveLength(1);
  expect(f.messages().map((message) => message.kind)).toEqual(["failed"]);
});

it("stops for the owner when the push is rejected while main is still at the base", async () => {
  const f = fixture();
  f.state.rejectPush = "protected branch hook declined";
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(5);
  expect(f.state.main).toBe(BASE);
  expect(f.runs()).toEqual([{ outcome: "stopped_unknown", prs: [1] }]);
  expect(f.store.isHeld("app")).toBe(true);
  expect(f.io.notify.mock.calls.map((call) => call[0])).toEqual(["Needs your decision: a/b"]);
  expect(f.io.notify.mock.calls[0]?.[1]).toContain("protected branch hook declined");
});

it("sends an owner notice again after a failed attempt and only once in total", async () => {
  const f = fixture();
  f.io.notify.mockRejectedValueOnce(Error("rpc unavailable"));
  f.record(1, H1);
  f.review(1, H1, { ownerNeeded: true });
  await f.pass();
  expect(f.io.notify).toHaveBeenCalledOnce();
  await f.passes(2);
  expect(f.io.notify).toHaveBeenCalledTimes(2);
});

it("sends a run notice again after a failed attempt and messages the author once", async () => {
  const f = fixture();
  f.io.notify.mockRejectedValueOnce(Error("rpc unavailable"));
  f.state.commands.set("verify", finished(1));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(3);
  expect(f.io.notify).toHaveBeenCalledOnce();
  await f.passes(2);
  expect(f.io.notify.mock.calls.map((call) => call[0])).toEqual([
    "Release failed: a/b",
    "Release failed: a/b",
  ]);
  expect(f.messages()).toEqual([expect.objectContaining({ pr: 1, kind: "failed" })]);
});

it("releases heads verified in shadow once the target turns live", async () => {
  const f = fixture("shadow");
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(4);
  expect(f.runs()).toEqual([{ outcome: "shadow", prs: [1] }]);
  f.target.mode = "live";
  await f.pass();
  expect(f.store.liveRun("app")).toMatchObject({ mode: "live" });
});

it("splits a red batch and decides each head by its own run", async () => {
  const f = fixture();
  f.state.red.add(2);
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2);
  await f.passes(20);
  expect(f.runs()).toEqual([
    { outcome: "red", prs: [1, 2] },
    { outcome: "released", prs: [1] },
    { outcome: "red", prs: [2] },
  ]);
  expect(f.messages().map(({ pr, kind }) => ({ pr, kind }))).toEqual([
    { pr: 1, kind: "released" },
    { pr: 2, kind: "failed" },
  ]);
  expect(f.io.notify.mock.calls.map((call) => call[0])).toEqual([
    "Released: a/b",
    "Release failed: a/b",
  ]);
});

it("fails each head once and stops splitting when the base itself is red", async () => {
  const f = fixture();
  f.state.commands.set("verify", finished(1, "base is red"));
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2);
  await f.passes(20);
  expect(f.runs()).toEqual([
    { outcome: "red", prs: [1, 2] },
    { outcome: "red", prs: [1] },
    { outcome: "red", prs: [2] },
  ]);
  expect(f.messages().map(({ pr, kind }) => ({ pr, kind }))).toEqual([
    { pr: 1, kind: "failed" },
    { pr: 2, kind: "failed" },
  ]);
  expect(f.state.main).toBe(BASE);
});
