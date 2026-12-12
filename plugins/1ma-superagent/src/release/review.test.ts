import { releasePanelStrings } from "../../strings.js";
import { createFakeSdk } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { MIGRATIONS } from "../schema.js";
import type { PullRequest } from "../github/reader.js";
import { PrStore } from "../pr-store.js";
import { createLocalExecutor } from "../executors/local.js";
import { createRemoteHttpExecutor } from "../executors/remote-http.js";
import { Reviews, usageLimit, type ReviewModel } from "./reviews.js";
import { Releases, type ReleaseIO } from "./releases.js";
import type { Family } from "./families.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coAuthors, TRAILER_FORMAT } from "./review-host.js";
import { trailerFamilies } from "./families.js";
import { exactModels, newest, type ModelName, type ModelResolver } from "./model-names.js";

const target = {
  id: "app",
  repo: "a/b",
  repoPath: "/repo",
  mode: "live" as "live" | "shadow",
  landing: "push" as const,
  ownerPaths: [],
  reviewModels: [
    { providerId: "codex", model: "gpt-6.2-sol" },
    {
      providerId: "acp-opencode",
      model: "opencode-go/deepseek-v4.1-flash",
      reasoningLevel: "high",
    },
  ],
};
const pull: PullRequest = {
  repo: "a/b",
  number: 1,
  headSha: "a".repeat(40),
  state: "open",
  headRepo: "a/b",
  headRef: "fix",
  author: "bot",
  createdAt: 1,
  updatedAt: 2,
  draft: false,
  baseRef: "main",
};
const result = { blockers: [{ file: "x", line: 1, scenario: "lost data" }] };
function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing");
  return value;
}
function fixture(mode: "live" | "shadow" = "live") {
  const db = new Database(":memory:");
  MIGRATIONS.forEach((sql) => db.exec(sql));
  const links = new PrStore(db);
  let now = 2;
  const record = (change: Partial<typeof pull> = {}, claim: boolean | string = true) =>
    links.record(
      { ...pull, ...change },
      claim
        ? { kind: "claim", serverId: "linux", threadId: claim === true ? "author" : claim }
        : { kind: "none", problem: null },
      null,
      now,
    );
  record();
  const claimant = (providerId: string, threadId = "author") =>
    db
      .prepare(
        `INSERT OR REPLACE INTO threads_seen(server_id,thread_id,project_id,provider_id,status,updated_at,observed_at)
         VALUES('linux',?,'p',?,'idle',1,1)`,
      )
      .run(threadId, providerId);
  claimant("claude-code");
  const observe = (providerId: string, model: string, threadId: string) =>
    links.observeChatModel("a/b", 1, { serverId: "linux", threadId, providerId }, model, 1);
  const gap = (providerId: string, threadId: string) =>
    links.markChatModelGap("a/b", 1, { serverId: "linux", threadId, providerId });
  const io = {
    warn: vi.fn(),
    prepare: vi.fn(async (_row: { pr: number }) => ({
      path: "/tree",
      families: [] as Family[],
    })),
    spawn: vi.fn(
      async (_row: { pr: number }, _target: unknown, _path: string, _model: ReviewModel) =>
        "reviewer",
    ),
    find: vi.fn(async (): Promise<string | null> => null),
    ranAs: vi.fn(
      async (
        _thread: string,
      ): Promise<{
        providerId: string;
        turns: readonly { model: string; reasoningLevel: string }[];
      } | null> => {
        const asked = io.spawn.mock.lastCall?.[3];
        return asked ? { providerId: asked.providerId, turns: [asked] } : null;
      },
    ),
    clean: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    send: vi.fn(async (_message: unknown, _row: unknown) => "queued" as const),
    language: async () => "en" as const,
  };
  const config = { mode, reviewModels: target.reviewModels };
  let configured = true;
  const targets = () => (configured ? [{ ...target, ...config }] : []);
  // The models each provider lists now; a provider left out has not been read yet.
  const lists = new Map<string, readonly string[]>();
  const models: ModelResolver = {
    resolve: (choice) => {
      const list = lists.get(choice.providerId);
      return exactModels.resolve(choice) ?? (list ? newest(choice.model as ModelName, list) : null);
    },
  };
  const reviews = new Reviews(db, targets, io, () => now, models);
  const releases = new Releases(db, targets, {} as ReleaseIO, reviews, () => now);
  const rows = () =>
    db.prepare("SELECT * FROM release_reviews ORDER BY attempt").all() as {
      state: string;
      model_index: number;
      owner_attention: string | null;
      attempt_id: string;
      model_key: string | null;
      reasoning: string | null;
    }[];
  const message = () =>
    db.prepare("SELECT * FROM release_messages").get() as { state: string; attempts: number };
  return {
    db,
    links,
    lists,
    config,
    configure: (value: boolean) => {
      configured = value;
    },
    queue: () => releases.queue({ ...target, ...config }, now),
    view: () => must(releases.view(true).targets[0]),
    claimant,
    record,
    observe,
    gap,
    io,
    reviews,
    rows,
    message,
    keep: () => links.record(pull, { kind: "kept", conflict: null }, null, now),
    // A second task claims the PR (both read holding claims), then the owner picks `chosen` and the
    // next PR pass records it.
    conflict: () => {
      links.observeClaimants("a/b", 1, ["linux:author", "linux:other"], []);
      links.record(pull, { kind: "kept", conflict: "linux:other" }, null, now);
    },
    pick: (chosen: string) => {
      const claimants = ["linux:author", "linux:other"];
      expect(
        links.choose(
          "a/b",
          1,
          pull.headSha,
          claimants,
          { serverId: "linux", threadId: chosen },
          now,
        ),
      ).toBe(true);
      record({}, chosen);
    },
    pass: () => reviews.pass(now),
    at: () => now,
    advance: (minutes: number) => {
      now += minutes * 60000;
    },
  };
}
it("skips drafts, wrong bases, closed and unclaimed pulls and reserves two slots", async () => {
  const f = fixture();
  f.record({ number: 2, draft: true });
  f.record({ number: 3, baseRef: "dev" });
  f.record({ number: 4, state: "closed" });
  f.record({ number: 5 }, false);
  f.record({ number: 6 });
  f.record({ number: 7 });
  await f.pass();
  expect(f.io.spawn).toHaveBeenCalledTimes(2);
  expect(
    f.db.prepare("select pr from release_reviews where state='running' order by pr").all(),
  ).toEqual([{ pr: 1 }, { pr: 6 }]);
});
it("reviews a ready pull whose claim was confirmed in an earlier pass", async () => {
  const f = fixture();
  f.advance(1);
  f.keep();
  await f.pass();
  expect(f.io.spawn).toHaveBeenCalledOnce();
});
it("admits a new review while two failed reviewers await cleanup", async () => {
  const f = fixture();
  f.record({ number: 2 });
  await f.pass();
  f.db.prepare("UPDATE release_reviews SET state='failed',owner_attention='review_failed'").run();
  f.io.clean.mockRejectedValue(Error("offline"));
  f.record({ number: 3 });
  await f.pass();
  expect(f.db.prepare("SELECT pr FROM release_reviews WHERE state='running'").all()).toEqual([
    { pr: 3 },
  ]);
});
it("recovers a lost spawn answer from its label", async () => {
  const f = fixture();
  f.io.spawn.mockRejectedValueOnce(Error("response lost"));
  f.io.find.mockResolvedValueOnce(null).mockResolvedValue("reviewer");
  await f.pass();
  await f.pass();
  expect(f.rows().map((r) => r.state)).toEqual(["running"]);
  expect(f.io.spawn).toHaveBeenCalledTimes(1);
  expect(f.io.find).toHaveBeenCalledWith(f.rows()[0]?.attempt_id);
});
it("rejects foreign, repeated and stale verdicts and cleans accepted work", async () => {
  const f = fixture();
  await f.pass();
  expect(await f.reviews.verdict("foreign", result)).toBe(false);
  expect(await f.reviews.verdict("reviewer", result)).toBe(true);
  expect(await f.reviews.verdict("reviewer", result)).toBe(false);
  expect(f.io.clean).toHaveBeenCalledOnce();
  const stale = fixture();
  await stale.pass();
  stale.record({ headSha: "b".repeat(40) });
  expect(await stale.reviews.verdict("reviewer", result)).toBe(false);
});
it("fails a running review when a turn sent past the hook runs below high or on another model", async () => {
  for (const turn of [{ reasoningLevel: "medium" }, { model: "other" }]) {
    const f = fixture();
    await f.pass();
    const [, model] = JSON.parse(must(f.rows()[0]?.model_key)) as string[];
    f.reviews.dispatched("reviewer", { model: must(model), reasoningLevel: "high" });
    f.reviews.dispatched("someone", { model: "other", reasoningLevel: "low" });
    expect(f.rows().map((r) => r.state)).toEqual(["running"]);
    f.reviews.dispatched("reviewer", { model: must(model), reasoningLevel: "high", ...turn });
    expect(f.rows()[0]?.state).toBe("failed");
    expect(await f.reviews.verdict("reviewer", result)).toBe(false);
  }
});
it("releases a head only while its latest review has no findings", async () => {
  const f = fixture();
  await f.pass();
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.reviews.releases("a/b", 1, pull.headSha)).toBe(true);
  f.db.prepare("UPDATE release_reviews SET blockers_json=?").run(JSON.stringify(result.blockers));
  expect(f.reviews.releases("a/b", 1, pull.headSha)).toBe(false);
});
it("recognizes usage limits without treating transport failures as quota", () => {
  expect(usageLimit("rate-limit")).toBe(true);
  expect(usageLimit("You've hit your usage limit")).toBe(true);
  expect(usageLimit("connection failed")).toBe(false);
});
it("cools down exhausted models for an hour without consuming the ordinary retry", async () => {
  const f = fixture();
  await f.pass();
  f.reviews.failed("reviewer", "rate-limit");
  await f.pass();
  expect(f.rows().at(-1)?.model_index).toBe(1);
  f.reviews.failed("reviewer", "rate-limit");
  await f.pass();
  expect(f.rows().at(-1)?.state).toBe("waiting_models");
  f.advance(60);
  f.keep();
  await f.pass();
  expect(f.rows().at(-1)?.state).toBe("running");
  f.reviews.failed("reviewer", "crash");
  await f.pass();
  expect(f.rows().at(-1)?.state).toBe("running");
  f.reviews.failed("reviewer", "crash");
  await f.pass();
  expect(f.rows().at(-1)?.state).toBe("failed");
});
it("starts exactly one dispute from the executor's reply", async () => {
  const f = fixture();
  await f.pass();
  await f.reviews.verdict("reviewer", result);
  expect(f.reviews.dispute("a/b", 1, "author", "linux", "quoted counterexample")).toBe(true);
  expect(f.reviews.dispute("a/b", 1, "author", "linux", "again")).toBe(false);
  await f.pass();
  await f.pass();
  expect(f.rows().map((r) => r.model_index)).toEqual([0, 0]);
  await f.reviews.verdict("reviewer", result);
  await f.pass();
  expect(f.rows()).toHaveLength(2);
});
it("starts the review again when the owner settles a claim conflict that stopped it", async () => {
  const f = fixture();
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  await f.pass();
  expect(f.rows().map((r) => r.state)).toEqual(["running"]);
  f.db.prepare("UPDATE release_reviews SET retries=1").run();
  f.conflict();
  await f.pass();
  expect(f.rows()).toMatchObject([{ state: "failed", owner_attention: null }]);
  f.advance(1);
  f.pick("author");
  await f.pass();
  expect(f.rows().map((r) => r.state)).toEqual(["failed", "running"]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
});
it("sends findings not yet delivered to the task the owner moved the link to", async () => {
  const f = fixture();
  f.claimant("claude-code", "other");
  await f.pass();
  await f.reviews.verdict("reviewer", result);
  f.conflict();
  f.pick("other");
  await f.pass();
  expect(f.io.send).toHaveBeenCalledOnce();
  expect(f.io.send.mock.calls[0]?.[0]).toMatchObject({ server_id: "linux", thread_id: "other" });
  expect(f.message()).toMatchObject({ state: "queued", thread_id: "other" });
});
it("retries unknown delivery after a minute, then flags a silent author after an hour", async () => {
  const f = fixture();
  await f.pass();
  await f.reviews.verdict("reviewer", result);
  f.io.send.mockRejectedValueOnce(Error("offline"));
  await f.pass();
  await f.pass();
  expect(f.message()).toMatchObject({ state: "failed_retrying", attempts: 1 });
  f.advance(1);
  await f.pass();
  expect(f.message().state).toBe("queued");
  f.advance(59);
  await f.pass();
  expect(f.rows()[0]?.owner_attention).toBeNull();
  f.advance(1);
  await f.pass();
  expect(f.rows()[0]?.owner_attention).toBe("author_silent");
  expect(f.io.send).toHaveBeenCalledTimes(2);
});
it("delivers a landing message that has no review row", async () => {
  const f = fixture();
  f.db
    .prepare(
      `INSERT INTO release_messages(message_id,attempt_id,server_id,thread_id,repo,pr,head_sha,kind,
         text,state,next_at,created_at,updated_at)
       VALUES('m1','landing-1','linux','author','a/b',1,?,'on_server','on the server','pending',0,1,1)`,
    )
    .run(pull.headSha);
  await f.pass();
  expect(f.io.send).toHaveBeenCalledWith(
    expect.objectContaining({ message_id: "m1", kind: "on_server" }),
    null,
  );
  expect(f.message().state).toBe("queued");
});
it("starts no review for a shadow target", async () => {
  const f = fixture("shadow");
  await f.pass();
  expect(f.rows()).toEqual([]);
  expect(f.io.prepare).not.toHaveBeenCalled();
  expect(f.io.spawn).not.toHaveBeenCalled();
});
it("flags a deleted author", async () => {
  const f = fixture();
  await f.pass();
  await f.reviews.verdict("reviewer", result);
  f.io.send.mockRejectedValue(Object.assign(Error("thread not found"), { status: 404 }));
  await f.pass();
  expect(f.message().state).toBe("undeliverable");
  expect(f.rows()[0]?.owner_attention).toBe("undeliverable");
});
it("sends findings a missing task never got to the task the owner moved the link to", async () => {
  const f = fixture();
  f.claimant("claude-code", "other");
  await f.pass();
  await f.reviews.verdict("reviewer", result);
  f.io.send.mockRejectedValueOnce(Object.assign(Error("thread not found"), { status: 404 }));
  await f.pass();
  expect(f.message().state).toBe("undeliverable");
  await f.pass();
  expect(f.rows()[0]?.owner_attention).toBe("undeliverable");
  expect(f.io.send).toHaveBeenCalledOnce();
  f.conflict();
  f.pick("other");
  await f.pass();
  await f.pass();
  expect(f.io.send).toHaveBeenCalledTimes(2);
  expect(f.io.send.mock.calls[1]?.[0]).toMatchObject({ server_id: "linux", thread_id: "other" });
  expect(f.message()).toMatchObject({ state: "queued", thread_id: "other" });
  expect(f.rows()[0]?.owner_attention).toBeNull();
});
it("sends through the local SDK queue and remote send endpoint", async () => {
  const signal = new AbortController().signal;
  const { sdk, harness } = createFakeSdk({
    pluginId: "1ma-superagent",
    overrides: { threads: { send: async () => ({ delivery: "queued" }) } },
  });
  expect(await createLocalExecutor(sdk, "mac").send!("t", "msg", signal)).toBe("queued");
  expect(harness.callsTo("threads.send")[0]?.[0]).toMatchObject({ mode: "queue-if-active" });
  const fetch = vi.fn(async () => Response.json({ delivery: "sent" }));
  expect(
    await createRemoteHttpExecutor({ baseUrl: "http://fake", serverId: "linux", fetch }).send!(
      "t",
      "msg",
      signal,
    ),
  ).toBe("sent");
  expect(fetch).toHaveBeenCalledWith(
    "http://fake/api/v1/threads/t/send",
    expect.objectContaining({ method: "POST" }),
  );
});

const opus = { providerId: "claude-code", model: "claude-opus-5-5" };
const sonnet = { providerId: "claude-code", model: "claude-sonnet-5-5" };
const astra = { providerId: "codex", model: "gpt-6.2-astra" };
const glm = { providerId: "acp-opencode", model: "opencode-go/glm-5.3" };
const deepseek = { providerId: "acp-opencode", model: "opencode-go/deepseek-v4.1-flash" };
const key = (m: { providerId: string; model: string }) => JSON.stringify([m.providerId, m.model]);
function family(models: { providerId: string; model: string }[], mode: "live" | "shadow" = "live") {
  const f = fixture(mode);
  f.config.reviewModels = models;
  const spawned = () => f.io.spawn.mock.calls.map((call) => call[3]);
  const cool = (m: { providerId: string; model: string }) =>
    f.db.prepare("INSERT OR REPLACE INTO release_model_limits VALUES(?,?)").run(key(m), 1e15);
  const limits = () =>
    (
      f.db.prepare("SELECT model_key FROM release_model_limits").all() as { model_key: string }[]
    ).map((r) => r.model_key);
  return { ...f, spawned, cool, limits };
}

it("sends a Claude author's pull to the first free GPT model whatever the list order", async () => {
  const f = family([glm, opus, astra]);
  await f.pass();
  expect(f.spawned()).toEqual([{ ...astra, reasoningLevel: "high" }]);
  expect(f.rows()[0]).toMatchObject({ model_key: key(astra), reasoning: "high" });
  f.reviews.failed("reviewer", "crash");
  await f.pass();
  expect(f.spawned()[1]).toEqual({ ...astra, reasoningLevel: "high" });
});

it("sends a Codex author's pull to Claude and falls back past an exhausted model", async () => {
  const f = family([astra, sonnet, opus, glm]);
  f.claimant("codex");
  f.cool(sonnet);
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
  const g = family([opus, astra, glm]);
  g.cool(astra);
  await g.pass();
  expect(g.spawned()).toEqual([{ ...glm, reasoningLevel: "high" }]);
});

it("starts a reviewer named by family on the newest model its provider lists", async () => {
  const f = family([glm, { providerId: "codex", model: "astra" }]);
  f.lists.set("codex", ["gpt-6.2-astra", "gpt-6.3-astra", "gpt-6.3-sol"]);
  await f.pass();
  expect(f.spawned()).toEqual([
    { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" },
  ]);
  expect(f.rows()[0]).toMatchObject({ model_key: key({ ...astra, model: "gpt-6.3-astra" }) });
  // A limit is kept for the exact model that ran.
  f.reviews.failed("reviewer", "You have hit your usage limit");
  expect(f.limits()).toEqual([key({ ...astra, model: "gpt-6.3-astra" })]);
});

it("starts a helper on the first configured model that is listed and not limited", () => {
  const f = family([{ providerId: "codex", model: "astra" }, glm]);
  const helper = () => f.reviews.helperModel({ ...target, reviewModels: f.config.reviewModels });
  expect(helper()).toEqual(glm);
  f.lists.set("codex", ["gpt-6.2-astra", "gpt-6.3-astra"]);
  expect(helper()).toEqual({ providerId: "codex", model: "gpt-6.3-astra" });
  f.cool({ providerId: "codex", model: "gpt-6.3-astra" });
  expect(helper()).toEqual(glm);
  f.cool(glm);
  expect(helper()).toBeUndefined();
});

it("waits for a family reviewer its provider has not listed yet, as for a limited one", async () => {
  const f = family([{ providerId: "codex", model: "astra" }]);
  await f.pass();
  expect(f.rows()).toMatchObject([{ state: "waiting_models", owner_attention: null }]);
  expect(f.io.prepare).not.toHaveBeenCalled();
  expect(f.view().queue[0]?.families).toMatchObject({ configured: 1, limitedUntil: null });
  f.lists.set("codex", ["gpt-6.3-astra"]);
  await f.pass();
  expect(f.spawned()).toEqual([
    { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" },
  ]);
});

it("waits without owner attention when a trailer leaves only reviewers not listed yet", async () => {
  const f = family([opus, { providerId: "acp-opencode", model: "glm" }]);
  f.claimant("codex");
  f.io.prepare.mockResolvedValue({ path: "/tree", families: ["claude"] });
  await f.pass();
  expect(f.io.prepare).toHaveBeenCalledOnce();
  expect(f.spawned()).toEqual([]);
  expect(f.rows()).toMatchObject([{ state: "waiting_models", owner_attention: null }]);
  f.lists.set("acp-opencode", ["opencode-go/glm-5.4"]);
  await f.pass();
  expect(f.spawned()).toEqual([
    { providerId: "acp-opencode", model: "opencode-go/glm-5.4", reasoningLevel: "high" },
  ]);
});

it("counts a family reviewer not listed yet among the configured families", async () => {
  const f = family([
    { providerId: "claude-code", model: "opus" },
    { providerId: "acp-opencode", model: "glm" },
  ]);
  f.lists.set("claude-code", ["claude-opus-5-5"]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.claimant("acp-opencode", "first");
  f.record({}, "first");
  f.gap("acp-opencode", "first");
  f.claimant("codex", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  f.keep();
  await f.pass();
  expect(f.rows().map((r) => [r.state, r.owner_attention])).toEqual([
    ["done", null],
    ["waiting_models", null],
  ]);
  f.lists.set("acp-opencode", ["opencode-go/glm-5.3", "opencode-go/glm-5.4"]);
  await f.pass();
  expect(f.spawned()[1]).toEqual({
    providerId: "acp-opencode",
    model: "opencode-go/glm-5.4",
    reasoningLevel: "high",
  });
});

it("keeps both families of a pull written with two models out of the review", async () => {
  const f = family([opus, astra, glm]);
  f.observe("codex", "gpt-6.2-astra", "earlier");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...glm, reasoningLevel: "high" }]);
  const g = family([opus, astra, glm]);
  g.observe("codex", "gpt-6.2-astra", "earlier");
  g.cool(glm);
  await g.pass();
  expect(g.rows()[0]).toMatchObject({ state: "waiting_models", owner_attention: "waiting_models" });
  expect(g.io.prepare).not.toHaveBeenCalled();
  expect(g.view().queue[0]?.families).toEqual({
    required: 1,
    passed: 0,
    configured: 1,
    limitedUntil: 1e15,
  });
});

it("re-picks after a co-author trailer, cools the model that ran and remembers the trailer", async () => {
  const f = family([opus, astra, glm, deepseek]);
  f.io.prepare.mockResolvedValue({
    path: "/tree",
    families: ["gpt"],
  });
  await f.pass();
  expect(f.spawned()).toEqual([{ ...glm, reasoningLevel: "high" }]);
  expect(f.rows()[0]?.model_key).toBe(key(glm));
  f.reviews.failed("reviewer", "rate-limit");
  expect(f.limits()).toEqual([key(glm)]);
  await f.pass();
  expect(f.spawned()[1]).toEqual({ ...deepseek, reasoningLevel: "high" });
});

it("waits without host work while remembered trailers exclude every free model", async () => {
  const f = family([opus, astra]);
  f.io.prepare.mockResolvedValue({
    path: "/tree",
    families: ["gpt"],
  });
  await f.pass();
  expect(f.rows()[0]?.state).toBe("waiting_models");
  expect(f.io.clean).toHaveBeenCalledOnce();
  expect(
    f.db
      .prepare("SELECT COUNT(*) AS n FROM release_reviews WHERE state IN ('spawning','running')")
      .get(),
  ).toEqual({ n: 0 });
  await f.pass();
  expect(f.io.prepare).toHaveBeenCalledOnce();
  expect(f.io.spawn).not.toHaveBeenCalled();
  f.record({ headSha: "b".repeat(40) });
  await f.pass();
  expect(f.io.prepare).toHaveBeenCalledTimes(2);
});

it("does not spawn when the target turns shadow while the tree is prepared", async () => {
  const f = family([opus, astra]);
  f.io.prepare.mockImplementation(async () => {
    f.config.mode = "shadow";
    return { path: "/tree", families: [] };
  });
  await f.pass();
  expect(f.io.spawn).not.toHaveBeenCalled();
  expect(f.io.clean).toHaveBeenCalledOnce();
  expect(f.rows()[0]?.state).toBe("queued");
  await f.pass();
  expect(f.io.prepare).toHaveBeenCalledOnce();
});

it("keeps the family of an earlier claimant whose model read failed", async () => {
  const f = family([opus, astra, glm]);
  f.claimant("claude-code", "first");
  f.record({}, "first");
  f.gap("claude-code", "first");
  f.claimant("codex", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...glm, reasoningLevel: "high" }]);
});

it("needs passing reviews from two families when an earlier claimant's family is unknown", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.claimant("acp-opencode", "first");
  f.record({}, "first");
  f.gap("acp-opencode", "first");
  f.claimant("codex", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toEqual([]);
  expect(f.view().queue[0]).toMatchObject({
    review: "reviewing",
    families: { required: 2, passed: 1, configured: 2, limitedUntil: null },
  });
  expect(releasePanelStrings.families(must(f.view().queue[0]))).toBe(
    "1 of 2 reviewer families passed, 2 configured",
  );
  f.keep();
  await f.pass();
  expect(f.rows().map((r) => r.state)).toEqual(["done", "running"]);
  expect(f.spawned()[1]).toEqual({ ...glm, reasoningLevel: "high" });
  expect(f.queue()).toEqual([]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
  expect(f.view().queue[0]).toMatchObject({ review: "accepted" });
  expect(releasePanelStrings.families(must(f.view().queue[0]))).toBeNull();
  f.db.prepare("UPDATE release_reviews SET model_key=? WHERE attempt=2").run(key(opus));
  expect(f.queue()).toEqual([]);
});

it("needs one more family for each author whose family is unknown", async () => {
  const f = family([opus, astra, glm, deepseek]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.claimant("acp-opencode", "first");
  f.record({}, "first");
  f.gap("acp-opencode", "first");
  f.claimant("acp-other", "third");
  f.record({}, "third");
  f.observe("acp-other", "kimi-k3", "third");
  f.claimant("codex", "second");
  f.record({}, "second");
  for (const reviewer of [opus, glm]) {
    await f.pass();
    expect(f.spawned().at(-1)).toEqual({ ...reviewer, reasoningLevel: "high" });
    await f.reviews.verdict("reviewer", { blockers: [] });
    expect(f.queue()).toEqual([]);
    f.keep();
  }
  await f.pass();
  expect(f.spawned().at(-1)).toEqual({ ...deepseek, reasoningLevel: "high" });
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
});

it("counts two tasks on one provider whose model reads failed as two authors", async () => {
  const f = family([opus, astra, glm, deepseek]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  for (const thread of ["first", "second"]) {
    f.claimant("acp-opencode", thread);
    f.record({}, thread);
    f.gap("acp-opencode", thread);
  }
  for (let i = 0; i < 2; i++) {
    await f.pass();
    await f.reviews.verdict("reviewer", { blockers: [] });
    expect(f.queue()).toEqual([]);
    f.keep();
  }
  await f.pass();
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
});

it("keeps a task whose model read once failed as an author of unknown family after a later read", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.claimant("acp-opencode");
  f.gap("acp-opencode", "author");
  f.observe("acp-opencode", "opencode-go/glm-5.3", "author");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toEqual([]);
});

it("waits for the model of a new task on a provider whose earlier task was read", async () => {
  const f = family([opus, astra, glm]);
  f.claimant("acp-opencode", "first");
  f.record({}, "first");
  f.observe("acp-opencode", "gpt-6.2-astra", "first");
  f.claimant("acp-opencode", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.rows()[0]).toMatchObject({ state: "queued", owner_attention: null });
  expect(f.io.prepare).not.toHaveBeenCalled();
  f.observe("acp-opencode", "opencode-go/glm-5.3", "second");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
});

it("starts no review when a co-author trailer leaves too few families for an unknown author", async () => {
  const f = family([opus, astra]);
  f.claimant("acp-opencode");
  f.gap("acp-opencode", "author");
  f.io.prepare.mockResolvedValue({ path: "/tree", families: ["gpt"] });
  await f.pass();
  expect(f.io.prepare).toHaveBeenCalledOnce();
  expect(f.io.spawn).not.toHaveBeenCalled();
  expect(f.rows()).toMatchObject([{ state: "waiting_models", owner_attention: "no_family" }]);
});

it("starts no review for a pull with a gap stored before tasks were told apart", async () => {
  const f = family([opus, astra, glm, deepseek]);
  f.db
    .prepare(
      "INSERT INTO pr_claimant_reads VALUES ('a/b', 1, '', 'provider:acp-opencode', 'acp-opencode', 1)",
    )
    .run();
  f.claimant("codex", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.io.spawn).not.toHaveBeenCalled();
  expect(f.rows()).toMatchObject([{ state: "waiting_models", owner_attention: "no_family" }]);
  expect(f.view().queue[0]).toMatchObject({
    families: { required: 4, passed: 0, configured: 3 },
  });
});

it("releases a pull whose gap stored before tasks were told apart names a one-family provider", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.db
    .prepare("INSERT INTO pr_claimant_reads VALUES ('a/b', 1, '', 'provider:codex', 'codex', 1)")
    .run();
  f.claimant("claude-code", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...glm, reasoningLevel: "high" }]);
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(true);
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
});

it("says when no configured reviewer family is left, apart from a limit", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  f.claimant("acp-opencode", "first");
  f.record({}, "first");
  f.gap("acp-opencode", "first");
  f.claimant("acp-other", "third");
  f.record({}, "third");
  f.observe("acp-other", "kimi-k3", "third");
  f.claimant("codex", "second");
  f.record({}, "second");
  await f.pass();
  expect(f.rows()).toMatchObject([{ state: "waiting_models", owner_attention: "no_family" }]);
  expect(f.io.prepare).not.toHaveBeenCalled();
  expect(f.view().queue[0]?.families).toEqual({
    required: 3,
    passed: 0,
    configured: 2,
    limitedUntil: null,
  });
  expect(f.queue()).toEqual([]);
});

it("refuses a verdict from a model other than the one asked", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  await f.pass();
  expect(f.spawned()).toEqual([{ ...astra, reasoningLevel: "high" }]);
  const ran = (...turns: { providerId: string; model: string; reasoningLevel: string }[]) =>
    f.io.ranAs.mockResolvedValueOnce({
      providerId: turns[0]?.providerId ?? astra.providerId,
      turns,
    });
  ran({ ...opus, reasoningLevel: "high" });
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  ran({ ...glm, reasoningLevel: "high" });
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  ran({ ...astra, reasoningLevel: "medium" });
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  // A turn sent at medium while the plugin reloaded left no event; bb still stored it.
  ran(
    { ...astra, reasoningLevel: "high" },
    { ...astra, reasoningLevel: "medium" },
    { ...astra, reasoningLevel: "high" },
  );
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  ran();
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  f.io.ranAs.mockResolvedValueOnce(null);
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(false);
  expect(f.rows()[0]?.state).toBe("running");
  expect(await f.reviews.verdict("reviewer", { blockers: [] })).toBe(true);
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
});

it("takes a known author's single passing review as enough", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  await f.pass();
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
  f.keep();
  await f.pass();
  expect(f.rows()).toHaveLength(1);
});

it("waits silently for the first model read of an unfixed provider", async () => {
  const f = family([opus, astra, glm]);
  f.claimant("acp-opencode");
  await f.pass();
  expect(f.rows()[0]).toMatchObject({ state: "queued", owner_attention: null });
  expect(f.io.prepare).not.toHaveBeenCalled();
  f.observe("acp-opencode", "opencode-go/glm-5.3", "author");
  await f.pass();
  expect(f.spawned()).toEqual([{ ...opus, reasoningLevel: "high" }]);
});

it("replaces a verdict that does not count before the queue can use it", async () => {
  const f = family([opus, astra, glm]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  await f.pass();
  await f.reviews.verdict("reviewer", { blockers: [] });
  f.db.prepare("UPDATE release_reviews SET reasoning=NULL").run();
  expect(f.queue()).toEqual([]);
  f.keep();
  await f.pass();
  expect(f.rows().map((r) => r.state)).toEqual(["done", "running"]);
  expect(f.queue()).toEqual([]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
  f.observe("codex", "gpt-6.2-astra", "earlier");
  f.keep();
  await f.pass();
  expect(f.rows()).toHaveLength(3);
  expect(f.spawned()[2]).toEqual({ ...glm, reasoningLevel: "high" });
});

it("keeps a head out of the queue when its reviewer turns out to share an author family", async () => {
  const f = family([opus, astra, glm]);
  f.record({ number: 2 });
  f.io.spawn.mockImplementation(async (row: { pr: number }) => `reviewer-${row.pr}`);
  f.io.prepare.mockImplementation(async (row: { pr: number }) => {
    if (row.pr === 2) {
      f.observe("codex", "gpt-6.2-astra", "earlier");
      await f.reviews.verdict("reviewer-1", { blockers: [] });
    }
    return { path: "/tree", families: [] };
  });
  await f.pass();
  expect(f.rows()[0]).toMatchObject({ state: "done", model_key: key(astra) });
  expect(f.queue()).toEqual([]);
  await f.reviews.verdict("reviewer-2", { blockers: [] });
  f.keep();
  f.record({ number: 2 });
  await f.pass();
  expect(f.spawned()[2]).toEqual({ ...glm, reasoningLevel: "high" });
  expect(f.queue()).toMatchObject([{ pr: 2, sha: pull.headSha }]);
  await f.reviews.verdict("reviewer-1", { blockers: [] });
  expect(f.queue()).toMatchObject([
    { pr: 1, sha: pull.headSha },
    { pr: 2, sha: pull.headSha },
  ]);
});

it("refuses head B on A's verdict and reviews B before the queue takes it", async () => {
  const f = family([opus, astra]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: [] });
  const b = "b".repeat(40);
  await f.pass();
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: pull.headSha }]);
  f.record({ headSha: b });
  expect(f.queue()).toEqual([]);
  await f.pass();
  expect(
    f.db.prepare("SELECT head_sha,state FROM release_reviews ORDER BY attempt,head_sha").all(),
  ).toEqual([
    { head_sha: pull.headSha, state: "done" },
    { head_sha: b, state: "running" },
  ]);
  expect(f.queue()).toEqual([]);
  await f.reviews.verdict("reviewer", { blockers: [] });
  expect(f.queue()).toMatchObject([{ pr: 1, sha: b }]);
});

it("returns the review to the queue when its target disappears during preparation", async () => {
  const f = family([opus, astra]);
  f.io.prepare.mockImplementationOnce(async () => {
    f.configure(false);
    return { path: "/tree", families: [] };
  });
  await f.pass();
  expect(f.io.spawn).not.toHaveBeenCalled();
  expect(f.io.clean).toHaveBeenCalledOnce();
  expect(f.rows()[0]?.state).toBe("queued");
  f.configure(true);
  f.keep();
  await f.pass();
  expect(f.spawned()).toEqual([{ ...astra, reasoningLevel: "high" }]);
});

it("retries removing the tree of a review left waiting for models", async () => {
  const f = family([opus, astra]);
  f.io.prepare.mockResolvedValue({ path: "/tree", families: ["gpt"] });
  f.io.clean.mockRejectedValueOnce(Error("host offline"));
  await f.pass();
  expect(f.rows()[0]?.state).toBe("waiting_models");
  expect(f.io.clean).toHaveBeenCalledOnce();
  f.keep();
  await f.pass();
  expect(f.io.clean).toHaveBeenCalledTimes(2);
  f.keep();
  await f.pass();
  expect(f.io.clean).toHaveBeenCalledTimes(2);
  expect(f.io.prepare).toHaveBeenCalledOnce();
});

it("finds a model family in any co-author trailer however many people precede it", () => {
  const people = Array.from({ length: 12000 }, (_, i) => `Person ${i} <p${i}@example.com>`);
  const log = [...people, `${"x".repeat(3000)} GPT-6.2 Astra <noreply@openai.com>`].join("\n");
  expect(trailerFamilies(coAuthors(log))).toEqual(["gpt"]);
});

it("reads every co-author trailer of the pull's commits once", () => {
  const dir = mkdtempSync(join(tmpdir(), "trailers-"));
  const git = (...args: string[]) =>
    execFileSync("git", [
      "-C",
      dir,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@e",
      ...args,
    ]).toString();
  git("init", "-q");
  for (const body of [
    "one\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
    "two\n\nCo-authored-by: GPT-6.2 Astra <noreply@openai.com>\nCo-authored-by: Jane <j@e>",
    "three\n\nCo-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>",
  ])
    git("commit", "-q", "--allow-empty", "-m", body);
  expect(coAuthors(git("log", TRAILER_FORMAT)).sort()).toEqual([
    "Claude Opus 5.5 <noreply@anthropic.com>",
    "GPT-6.2 Astra <noreply@openai.com>",
    "Jane <j@e>",
  ]);
});
describe("findings relayed to a server that calls in", () => {
  const relayed = async () => {
    const f = fixture();
    f.claimant("claude-code", "other");
    f.io.send.mockResolvedValue("relayed" as never);
    await f.pass();
    await f.reviews.verdict("reviewer", result);
    await f.pass();
    const id = (
      f.db.prepare("SELECT message_id FROM release_messages").get() as { message_id: string }
    ).message_id;
    return { f, id };
  };
  it("waits for the ack however long the server stays away, then times the silence from it", async () => {
    const { f, id } = await relayed();
    expect(f.message().state).toBe("relayed");
    f.advance(8 * 24 * 60);
    await f.pass();
    expect(f.rows()[0]?.owner_attention).toBeNull();
    expect(f.io.send).toHaveBeenCalledOnce();
    expect(f.reviews.relayedFate(id, "linux", "author")).toBe("send");
    f.db.prepare("UPDATE release_messages SET state='sent',updated_at=?").run(f.at());
    f.advance(59);
    await f.pass();
    expect(f.rows()[0]?.owner_attention).toBeNull();
    f.advance(1);
    await f.pass();
    expect(f.rows()[0]?.owner_attention).toBe("author_silent");
  });
  it("sends findings still waiting for a server to the task the owner moved the link to", async () => {
    const { f, id } = await relayed();
    f.conflict();
    f.pick("other");
    expect(f.reviews.relayedFate(id, "linux", "author")).toBe("dropped");
    expect(f.message()).toMatchObject({ state: "pending", attempts: 0 });
    f.io.send.mockResolvedValue("queued");
    await f.pass();
    expect(f.io.send).toHaveBeenCalledTimes(2);
    expect(f.message()).toMatchObject({ state: "queued", thread_id: "other" });
  });
  it("readdresses relayed findings on its own pass when the link moved", async () => {
    const { f } = await relayed();
    f.conflict();
    f.pick("other");
    f.io.send.mockResolvedValue("queued");
    await f.pass();
    expect(f.io.send.mock.calls[1]?.[0]).toMatchObject({ thread_id: "other", attempts: 0 });
    expect(f.message()).toMatchObject({ state: "queued", thread_id: "other" });
  });
  it("drops findings of a review a newer attempt replaced, and the item for another task", async () => {
    const { f, id } = await relayed();
    expect(f.reviews.relayedFate(id, "linux", "other")).toBe("dropped");
    expect(f.message().state).toBe("relayed");
    f.db
      .prepare(
        `INSERT INTO release_reviews (attempt_id, target_id, repo, pr, head_sha, attempt, model_index, repo_path,
           state, created_at, updated_at) SELECT 'newer', target_id, repo, pr, head_sha, attempt + 1, 0, repo_path,
           'queued', 1, 1 FROM release_reviews`,
      )
      .run();
    expect(f.reviews.relayedFate(id, "linux", "author")).toBe("dropped");
    expect(f.message().state).toBe("superseded");
  });
  it("never sends a relayed landing message twice", async () => {
    const f = fixture();
    f.db
      .prepare(
        `INSERT INTO release_messages(message_id,attempt_id,server_id,thread_id,repo,pr,head_sha,kind,
           text,state,next_at,created_at,updated_at)
         VALUES('m1','landing-1','linux','author','a/b',1,?,'on_server','on the server','relayed',0,1,1)`,
      )
      .run(pull.headSha);
    await f.pass();
    expect(f.io.send).not.toHaveBeenCalled();
    expect(f.reviews.relayedFate("m1", "linux", "author")).toBe("send");
  });
});

it("keeps every review row when the owner approval is dropped from the schema", () => {
  const db = new Database(":memory:");
  const at = MIGRATIONS.indexOf("DROP TABLE release_approvals");
  expect(at).toBeGreaterThan(0);
  for (const statement of MIGRATIONS.slice(0, at)) db.exec(statement);
  db.prepare(
    `INSERT INTO release_reviews(attempt_id,target_id,repo,pr,head_sha,attempt,model_index,repo_path,
       state,blockers_json,owner_needed,owner_reason,created_at,updated_at)
     VALUES('r1','app','a/b',1,?,1,0,'/repo','done','[]',1,'prices',1,1)`,
  ).run("a".repeat(40));
  db.prepare("INSERT INTO release_approvals VALUES('a/b',1,?,1)").run("a".repeat(40));
  for (const statement of MIGRATIONS.slice(at)) db.exec(statement);
  expect(db.prepare("SELECT attempt_id,state,blockers_json FROM release_reviews").all()).toEqual([
    { attempt_id: "r1", state: "done", blockers_json: "[]" },
  ]);
  expect(
    db.prepare("SELECT name FROM sqlite_master WHERE name='release_approvals'").get(),
  ).toBeUndefined();
});

it("keeps each gap stored before tasks were told apart as an author of its provider", () => {
  const db = new Database(":memory:");
  const at = MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE pr_claimant_reads"));
  for (const sql of MIGRATIONS.slice(0, at)) db.exec(sql);
  db.prepare("INSERT INTO pr_author_gaps VALUES ('a/b', 1, 'acp-opencode')").run();
  for (const sql of MIGRATIONS.slice(at)) db.exec(sql);
  expect(db.prepare("SELECT * FROM pr_claimant_reads").all()).toEqual([
    {
      repo: "a/b",
      number: 1,
      server_id: "",
      thread_id: "provider:acp-opencode",
      provider_id: "acp-opencode",
      gap: 1,
    },
  ]);
});
