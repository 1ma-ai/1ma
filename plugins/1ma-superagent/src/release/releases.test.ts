import { landingStrings } from "../../strings.js";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import type { ReleaseCommandState } from "../host-contract.js";
import type { PullRequest } from "../github/reader.js";
import { PrStore } from "../pr-store.js";
import { MIGRATIONS } from "../schema.js";
import type { Target } from "./contract.js";
import { type ReleaseIO, Releases } from "./releases.js";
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
    repoPath: "/repo",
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
        blockers_json,owner_attention,created_at,updated_at)
       VALUES(?,'app','a/b',?,?,?,0,'/repo',?,?,?,1,1)`,
    ).run(
      `rev-${number}-${head.slice(0, 4)}-${attempt}`,
      number,
      head,
      attempt,
      fields.state ?? "done",
      JSON.stringify(fields.blockers ?? []),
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
    language: async () => "en" as const,
    spawnHelper: vi.fn<ReleaseIO["spawnHelper"]>(async () => "thr_helper"),
    findHelper: vi.fn(async (): Promise<string | null> => null),
    warn: vi.fn(),
    changed: vi.fn(),
    incidents: {
      note: (): string | null => null,
      live: vi.fn((): boolean => true),
      handles: vi.fn((): boolean => false),
    },
  };
  const reviews = {
    retry: vi.fn(() => true),
    releases: (_repo: string, _pr: number, _head: string) => true,
    progress: () => null,
  };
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

it("queues only heads accepted at exactly that head", () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2, { blockers: [{ file: "x", line: 1, scenario: "s" }] });
  f.record(4, "4".repeat(40));
  f.review(4, OLD);
  f.record(6, "6".repeat(40));
  f.review(6, "6".repeat(40), { state: "running" });
  f.record(7, "7".repeat(40), { draft: true });
  f.review(7, "7".repeat(40));
  expect(f.releases.queue(f.target, f.now())).toMatchObject([{ pr: 1, sha: H1 }]);
  expect(f.releases.queue(f.target, f.now() + 1)).toEqual([]);
});

it("uses only the latest review attempt at a head", () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.review(1, H1, { state: "queued" });
  expect(f.releases.queue(f.target, f.now())).toEqual([]);
});

it("releases a live batch, tells each author once with the SHA and sends no notice", async () => {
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
  expect(f.db.prepare("SELECT COUNT(*) AS n FROM release_notices").get()).toEqual({ n: 0 });
  expect(f.state.cleanups).toBe(1);
  expect(f.io.changed).toHaveBeenCalled();
});

it("keeps the last five pass decisions of a push target, one row per change", async () => {
  const f = fixture();
  const log = () =>
    f.db
      .prepare(
        "SELECT id, action, detail FROM release_pass_log WHERE target_id = 'app' ORDER BY id",
      )
      .all() as { id: number; action: string; detail: string | null }[];
  await f.passes(2);
  expect(log()).toHaveLength(1);
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2);
  await f.passes(8);
  const rows = log();
  expect(rows).toHaveLength(5);
  expect(rows.at(-1)!.id).toBeGreaterThan(5);
  rows
    .slice(1)
    .forEach((row, i) =>
      expect([row.action, row.detail]).not.toEqual([rows[i]!.action, rows[i]!.detail]),
    );
  expect(
    f.db.prepare("SELECT action, detail FROM release_passes WHERE target_id = 'app'").get(),
  ).toEqual({
    action: rows.at(-1)!.action,
    detail: rows.at(-1)!.detail,
  });
});

it("publishes no head whose review stopped counting after its run started", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  f.record(2, H2);
  f.review(2, H2);
  await f.pass();
  f.reviews.releases = (_repo, pr) => pr !== 2;
  await f.passes(10);
  expect(f.runs()[0]).toEqual({ outcome: "nothing", prs: [1, 2] });
  expect(f.runs().filter((run) => run.prs.includes(2) && run.outcome !== "nothing")).toEqual([]);
  expect(f.state.main).not.toBe(CANDIDATE);
});

it("releases a head again once a later review releases it", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1);
  await f.pass();
  f.reviews.releases = () => false;
  await f.passes(10);
  expect(f.runs()).toEqual([{ outcome: "nothing", prs: [1] }]);
  f.reviews.releases = () => true;
  await f.passes(3);
  expect(f.runs()).toHaveLength(1);
  f.review(1, H1);
  await f.passes(10);
  expect(f.runs().at(-1)).toEqual({ outcome: "released", prs: [1] });
});

it("runs a shadow batch without pushing or messages", async () => {
  const f = fixture("shadow");
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(6);
  expect(f.state.pushes).toBe(0);
  expect(f.messages()).toEqual([]);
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
});

it("tells authors when a run stops for the owner", async () => {
  const f = fixture();
  f.state.commands.set("deployed", finished(1));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(8);
  expect(f.messages()).toEqual([
    expect.objectContaining({
      pr: 1,
      kind: "stopped",
      text: expect.stringContaining("stopped until a person decides"),
    }),
  ]);
  expect(f.store.isHeld("app")).toBe(true);
});

it("tells authors the superagent handles a stop only where an incident task answers it", async () => {
  const f = fixture();
  f.io.incidents.handles.mockReturnValue(true);
  f.state.commands.set("deployed", finished(1));
  f.record(1, H1);
  f.review(1, H1);
  await f.passes(8);
  expect(f.messages()).toEqual([
    expect.objectContaining({
      kind: "stopped",
      text: expect.stringContaining("The superagent handles the stop"),
    }),
  ]);
});

it("refuses an incident command whose run ended while it waited", async () => {
  const f = fixture();
  const incident = { kind: "incident", thread: "thr_inc", repo: "a/b", stopKey: "hold:1" } as const;
  expect(f.store.addHold("app", "plugin", "boom", "plugin", 1)).toBe(1);
  f.io.incidents.live.mockReturnValue(false);
  expect(await f.releases.act({ action: "continue", targetId: "app" }, incident)).toMatchObject({
    refusal: "not_this_incident",
  });
  expect(f.store.holds("app")).toHaveLength(1);
  expect(f.io.incidents.live).toHaveBeenCalledWith(incident);
  f.io.incidents.live.mockReturnValue(true);
  expect(await f.releases.act({ action: "continue", targetId: "app" }, incident)).toMatchObject({
    ok: true,
  });
});

it("stops and continues a target", async () => {
  const f = fixture();
  expect(await f.releases.act({ action: "stop", targetId: "app" })).toEqual({
    ok: true,
    refusal: null,
  });
  expect(f.store.isHeld("app")).toBe(true);
  await f.releases.act({ action: "continue", targetId: "app" });
  expect(f.store.holds("app")).toEqual([]);
  expect(await f.releases.act({ action: "stop", targetId: "other" })).toEqual({
    ok: false,
    refusal: "unknown_target",
  });
});

it("keeps a person's Stop of a push target apart from the plugin's hold", async () => {
  const f = fixture();
  const coworker = { kind: "coworker", thread: "thr_cw", repo: "a/b" } as const;
  const incident = (stopKey: string) =>
    ({ kind: "incident", thread: "thr_inc", repo: "a/b", stopKey }) as const;
  const stop = { action: "stop", targetId: "app" } as const;
  const resume = { action: "continue", targetId: "app" } as const;
  await f.releases.act(stop, coworker);
  await f.releases.act(stop, coworker);
  expect(f.store.holds("app")).toMatchObject([
    { cause: "person", generation: 1, actor: "coworker:thr_cw" },
  ]);
  expect(f.store.addHold("app", "plugin", "boom", "plugin", 1)).toBe(2);
  expect(await f.releases.act(stop, incident("hold:2"))).toMatchObject({
    refusal: "not_allowed",
  });
  expect(await f.releases.act(resume, incident("hold:1"))).toMatchObject({
    refusal: "held_by_person",
  });
  expect(await f.releases.act(resume, incident("hold:2"))).toMatchObject({ ok: true });
  expect(f.store.holds("app").map((hold) => hold.cause)).toEqual(["person"]);
  expect(await f.releases.act(resume, incident("hold:3"))).toMatchObject({
    refusal: "held_by_person",
  });
  f.store.liftHolds("app", ["person"]);
  f.store.addHold("app", "plugin", "boom", "plugin", 1);
  expect(await f.releases.act(resume, incident("hold:2"))).toMatchObject({
    refusal: "not_this_incident",
  });
  expect(await f.releases.act({ action: "retry", targetId: "app" }, coworker)).toMatchObject({
    refusal: "not_allowed",
  });
  f.store.addHold("app", "person", null, "panel", 1);
  expect(await f.releases.act(resume, coworker)).toMatchObject({ ok: true });
  expect(f.store.holds("app")).toEqual([]);
});

it("writes no command whose journal line cannot be written", async () => {
  const f = fixture();
  const coworker = { kind: "coworker", thread: "thr_cw", repo: "a/b" } as const;
  f.db.exec(
    "CREATE TRIGGER no_acts BEFORE INSERT ON release_acts BEGIN SELECT RAISE(ABORT, 'full'); END",
  );
  await expect(f.releases.act({ action: "stop", targetId: "app" }, coworker)).rejects.toThrow(
    "full",
  );
  expect(f.store.holds("app")).toEqual([]);
  f.db.exec("DROP TRIGGER no_acts");
  await f.releases.act({ action: "stop", targetId: "app" }, coworker);
  expect(f.store.acts("app", 5)).toMatchObject([{ actor: "coworker:thr_cw", action: "stop" }]);
});

it("lets an agent act only on the target of the repository it was called for", async () => {
  const f = fixture();
  const elsewhere = { kind: "coworker", thread: "thr_cw", repo: "a/other" } as const;
  expect(await f.releases.act({ action: "stop", targetId: "app" }, elsewhere)).toEqual({
    ok: false,
    refusal: "unknown_target",
  });
  expect(f.store.holds("app")).toEqual([]);
  expect(f.releases.agentStatus("a/other")).toBeNull();
  expect(f.releases.agentStatus("a/b")).toMatchObject({ id: "app", holds: [] });
});

it("hides from agents a target whose id has release history with another repository", () => {
  const f = fixture();
  const refused = (refusal: "repo_changed" | "landing_changed") =>
    new Releases(
      f.db,
      () => [f.target],
      f.io,
      f.reviews,
      f.now,
      () => "run",
      () => refusal,
    );
  expect(refused("repo_changed").agentStatus("a/b")).toBeNull();
  expect(refused("repo_changed").agentOutcomes("a/b", 7)).toBeNull();
  expect(refused("landing_changed").agentStatus("a/b")).toMatchObject({ id: "app" });
  expect(refused("landing_changed").agentOutcomes("a/b", 7)).toMatchObject({ target: "app" });
});

it("shows an agent the first queue rows and how many more there are", async () => {
  const f = fixture();
  for (let pr = 1; pr <= 12; pr++) {
    const head = pr.toString(16).padStart(40, "0");
    f.record(pr, head);
    f.review(pr, head);
  }
  const status = f.releases.agentStatus("a/b");
  expect(status?.queue.map((row) => row.pr)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(status?.queueMore).toBe(2);
  expect(f.releases.view(true).targets[0]?.queue).toHaveLength(12);
  await f.pass();
  expect(f.releases.view(true).targets[0]?.run?.prs).toHaveLength(12);
  const running = f.releases.agentStatus("a/b")?.run;
  expect(running?.prs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(running?.prsMore).toBe(2);
});

it("names at most ten pull requests that none of are mergeable", () => {
  const skipped = Array.from({ length: 12 }, (_, i) => ({ pr: i + 1, reason: "not_read" }));
  const line = landingStrings.noneMergeable(skipped);
  expect(line).toContain("#10 not read yet");
  expect(line).not.toContain("#11");
  expect(line).toMatch(/12 ready PRs, .* and 2 more$/);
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
  const rerun = { action: "retry_run", targetId: "app", attemptId: "run-1" } as const;
  expect(await f.releases.act(rerun, { kind: "coworker", thread: "thr_cw", repo: "a/b" })).toEqual({
    ok: false,
    refusal: "not_allowed",
  });
  await f.releases.act({ action: "stop", targetId: "app" });
  expect(await f.releases.act(rerun)).toEqual({ ok: true, refusal: null });
  expect(f.store.holds("app").map((hold) => hold.cause)).toEqual(["person"]);
  await f.releases.act({ action: "continue", targetId: "app" });
  expect(f.store.holds("app")).toEqual([]);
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

it("starts one helper per head on its own, and only when the author is gone", async () => {
  const f = fixture();
  const findings = [{ file: "x", line: 1, scenario: "s" }];
  f.record(1, H1);
  f.review(1, H1, { blockers: findings });
  await f.pass();
  expect(f.io.spawnHelper).not.toHaveBeenCalled();
  f.review(1, H1, { blockers: findings, attention: "author_silent" });
  await Promise.all([f.pass(), f.pass()]);
  await f.pass();
  expect(f.io.spawnHelper).toHaveBeenCalledOnce();
  expect(f.io.spawnHelper.mock.calls[0]).toEqual([
    f.target,
    { repo: "a/b", pr: 1, head: H1, findings: JSON.stringify(findings) },
  ]);
  expect(f.releases.view(true).targets[0]?.queue[0]?.helperThreadId).toBe("thr_helper");
});

it("starts one helper per head when two passes overlap on several heads", async () => {
  const f = fixture();
  for (const [pr, head] of [
    [1, H1],
    [2, H2],
  ] as const) {
    f.record(pr, head);
    f.review(pr, head, {
      blockers: [{ file: "x", line: 1, scenario: "s" }],
      attention: "author_silent",
    });
  }
  f.io.spawnHelper.mockImplementation(async (_target, { pr }) => `thr_helper${pr}`);
  await Promise.all([f.pass(), f.pass()]);
  expect(f.io.spawnHelper.mock.calls.map(([, request]) => request.pr).sort()).toEqual([1, 2]);
});

it("binds a helper that shows up late after its start seemed to fail", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, {
    blockers: [{ file: "x", line: 1, scenario: "s" }],
    attention: "author_silent",
  });
  f.io.spawnHelper.mockRejectedValueOnce(Error("lost response"));
  f.io.findHelper.mockResolvedValue(null);
  await f.pass();
  await f.pass();
  f.io.findHelper.mockResolvedValue("thr_late");
  f.tick(5 * 60_000);
  await f.pass();
  expect(f.io.spawnHelper).toHaveBeenCalledOnce();
  expect(f.releases.view(true).targets[0]?.queue[0]?.helperThreadId).toBe("thr_late");
});

it("starts no helper for a shadow target", async () => {
  const f = fixture("shadow");
  f.record(1, H1);
  f.review(1, H1, {
    blockers: [{ file: "x", line: 1, scenario: "s" }],
    attention: "author_silent",
  });
  await f.pass();
  expect(f.io.spawnHelper).not.toHaveBeenCalled();
});

it("starts the helper again only once a late lookup finds no task", async () => {
  const f = fixture();
  f.record(1, H1);
  f.review(1, H1, {
    blockers: [{ file: "x", line: 1, scenario: "s" }],
    attention: "undeliverable",
  });
  f.io.spawnHelper.mockRejectedValueOnce(Error("boom"));
  await f.pass();
  expect(f.releases.view(true).targets[0]?.queue[0]?.helperThreadId).toBeNull();
  await f.pass();
  expect(f.io.spawnHelper).toHaveBeenCalledOnce();
  f.tick(5 * 60_000);
  await f.pass();
  expect(f.io.spawnHelper).toHaveBeenCalledTimes(2);
  expect(f.releases.view(true).targets[0]?.queue[0]?.helperThreadId).toBe("thr_helper");
});

it("shows the queue, the live step, the published SHA and the last pass", async () => {
  const f = fixture();
  f.state.commands.set("deploy", { status: "running", tail: "" });
  f.record(1, H1);
  f.review(1, H1);
  let view = f.releases.view(true).targets[0];
  expect(view).toMatchObject({
    id: "app",
    mode: "live",
    queue: [{ pr: 1, head: H1, review: "accepted" }],
    run: null,
    lastPassAt: null,
  });
  await f.pass();
  expect(f.releases.view(true).targets[0]?.lastPassAt).toBe(f.now());
  f.tick(1000);
  await f.passes(4);
  view = f.releases.view(true).targets[0];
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
      ranAs: vi.fn(),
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
  expect(
    f
      .messages()
      .map((message) => message.text)
      .join("\n"),
  ).toContain("protected branch hook declined");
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
