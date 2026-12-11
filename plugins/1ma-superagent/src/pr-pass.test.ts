import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GitHubReader, PullRequest } from "./github/reader.js";
import { GitHubWaiting } from "./github/gate.js";
import type { Completeness, Executor, MetadataRead, ServerId } from "./observation.js";
import { runPrPass } from "./pr-pass.js";
import { PrStore } from "./pr-store.js";
import { toPullRequestDto } from "./work-rpc.js";
import { cardSchema } from "./card.js";
import { askAboutConflicts, conflictKind } from "./kinds/pr-conflict.js";
import { QuestionStore } from "./questions.js";
import { type RepoPolicy, repoPolicy } from "./repos.js";
import { MIGRATIONS } from "./schema.js";
import { Store } from "./store.js";
import { fakeExecutor, threadSummary } from "./test-helpers.js";

const REMOTE = "https://github.com/example/app.git";
const policy = repoPolicy(
  [{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["linux-bot"] } }],
  [],
);

function pull(number: number, overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    repo: "example/app",
    number,
    state: "open",
    author: "linux-bot",
    headRepo: "example/app",
    headRef: `feature/${number}`,
    headSha: `sha${number}`,
    draft: false,
    baseRef: "main",
    createdAt: 0,
    updatedAt: 5_000,
    ...overrides,
  };
}

const claimantReads = (db: Database.Database) =>
  db.prepare("SELECT server_id,thread_id,provider_id,gap FROM pr_claimant_reads").all();

function claimsOf(number: number, branch = `feature/${number}`, claimedAt = 1) {
  return { claims: [{ repo: "example/app", number, branch, claimedAt }] };
}

function setup(options: {
  threads: Record<ServerId, Array<{ id: string; branch?: string }>>;
  folder?: boolean;
  metadata?: Record<string, unknown>;
  pulls: PullRequest[];
  models?: Record<string, string>;
  policy?: RepoPolicy;
}) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = new Store(db);
  const settings = { policy: options.policy ?? policy };
  const prStore = new PrStore(db, () => settings.policy);
  for (const [serverId, threads] of Object.entries(options.threads) as Array<
    [ServerId, Array<{ id: string; branch?: string }>]
  >) {
    for (const thread of threads) {
      const environmentId = `env_${thread.id}`;
      const result = {
        observedAt: 1,
        completeness: "complete" as const,
        items: {
          threads: [threadSummary({ threadId: thread.id, environmentId })],
          environments: [{ environmentId, projectId: "proj_app", branch: thread.branch ?? "main" }],
          projects: [{ projectId: "proj_app", gitRemoteUrl: options.folder ? null : REMOTE }],
        },
      };
      store.applySnapshot(serverId, result.items, { observedAt: 1, completeness: "partial" }, null);
    }
  }
  const reads: string[] = [];
  const admission = { ok: true, onPull: (_number: number) => {} };
  const github: GitHubReader = {
    async pull(repo, number) {
      reads.push(`pull ${number}`);
      admission.onPull(number);
      const found = options.pulls.find((candidate) => candidate.number === number);
      if (found === undefined) throw new Error(`no ${repo}#${number}`);
      return found;
    },
    async mainHead() {
      throw new Error("not used");
    },
    async buildVerdict() {
      throw new Error("not used");
    },
    async recentPulls(repo, since) {
      reads.push(`recent ${since}`);
      return {
        pulls: options.pulls.filter(
          (candidate) => candidate.repo === repo && candidate.updatedAt >= since,
        ),
        complete: true,
      };
    },
  };
  const failing = new Set<ServerId>();
  const unreadIds = new Set<string>();
  const executor = (serverId: ServerId): Executor =>
    fakeExecutor(serverId, {
      async readMetadata(threadIds): Promise<MetadataRead> {
        if (failing.has(serverId)) throw new Error("metadata batch 2 failed");
        return {
          rows: threadIds
            .filter((threadId) => options.metadata?.[threadId] !== undefined)
            .map((threadId) => ({ threadId, metadata: options.metadata?.[threadId] })),
          unread: threadIds.filter((threadId) => unreadIds.has(threadId)),
        };
      },
      async threadModel(threadId) {
        return options.models?.[threadId] ?? null;
      },
    });
  const run = (now: number, observed: Partial<Record<ServerId, Completeness>> = {}) =>
    runPrPass({
      store,
      prStore,
      github,
      policy: settings.policy,
      executors: new Map([
        ["mac", executor("mac")],
        ["linux", executor("linux")],
      ]),
      localServer: "mac",
      remotelessProjects: new Map([["linux", new Set(options.folder ? ["proj_app"] : [])]]),
      observed: new Map([
        ["mac", observed.mac ?? "complete"],
        ["linux", observed.linux ?? "complete"],
      ]),
      now,
      signal: new AbortController().signal,
      admitted: () => admission.ok,
    });
  const archive = (serverId: ServerId) =>
    store.applySnapshot(
      serverId,
      { threads: [], environments: [], projects: [] },
      { observedAt: 2, completeness: "complete" },
      null,
    );
  return {
    db,
    store,
    prStore,
    run,
    reads,
    failing,
    unreadIds,
    archive,
    admission,
    settings,
    metadata: options.metadata,
  };
}

describe("runPrPass", () => {
  it("links a PR to the one chat that claimed it and records its model as provenance", async () => {
    const { db, prStore, run } = setup({
      threads: {
        mac: [{ id: "thr_mac", branch: "feature/7" }],
        linux: [{ id: "thr_linux", branch: "feature/7" }],
      },
      metadata: { thr_linux: claimsOf(7) },
      pulls: [pull(7)],
      models: { thr_linux: "claude-opus-5-5" },
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: "claim",
      deliveryServerId: "linux",
      deliveryThreadId: "thr_linux",
      branchHint: "mac:thr_mac,linux:thr_linux",
      provenanceGap: false,
    });
    expect(prStore.chatModels("example/app", 7)).toEqual([
      {
        providerId: "claude-code",
        model: "claude-opus-5-5",
        firstSeenAt: 10_000,
        lastSeenAt: 10_000,
      },
    ]);
    expect(claimantReads(db)).toEqual([
      { server_id: "linux", thread_id: "thr_linux", provider_id: "claude-code", gap: 0 },
    ]);
  });

  it("delivers to the one chat on a shared branch that claimed a PR, and never calls its model the provenance", async () => {
    const models: Record<string, string> = { thr_b: "model-before" };
    const { prStore, run } = setup({
      threads: {
        mac: [
          { id: "thr_a", branch: "feature/7" },
          { id: "thr_b", branch: "feature/7" },
        ],
        linux: [],
      },
      metadata: { thr_b: claimsOf(7) },
      pulls: [pull(7, { author: "mac-bot" })],
      models,
    });
    models.thr_b = "model-after";
    await run(10_000);
    const link = prStore.get("example/app", 7);
    expect(link).toMatchObject({ linkKind: "claim", deliveryThreadId: "thr_b" });
    const dto = link === null ? null : toPullRequestDto(link, prStore);
    expect(dto?.link.basis).toBe("claimed by the chat");
    expect(dto?.provenance).toBe("unknown");
    expect(dto?.chatModels).toEqual({
      basis: "claimed by the chat",
      complete: true,
      models: [{ providerId: "claude-code", model: "model-after" }],
    });
  });

  it("reads a linked chat no listing holds: it keeps its link while it claims and loses it once deleted", async () => {
    const t = setup({
      threads: { mac: [], linux: [{ id: "thr_linux", branch: "feature/7" }] },
      metadata: { thr_linux: claimsOf(7) },
      pulls: [pull(7)],
    });
    await t.run(10_000);
    t.archive("linux");
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: "claim",
      deliveryThreadId: "thr_linux",
      linkConfirmedAt: 20_000,
    });
    delete t.metadata?.thr_linux;
    await t.run(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({ deliveryThreadId: null });
    expect(t.prStore.claimants("example/app", 7)).toEqual([]);
  });

  it("reads a chat no listing holds for every pull request it held, whichever repositories stay watched", async () => {
    const repos = ["example/app", "example/lib"];
    const pulls = repos.map((repo, i) =>
      pull(i + 1, { repo, headRepo: repo, headRef: `feature/${i + 1}` }),
    );
    const watch = (watched: string[]) =>
      repoPolicy(
        watched.map((repo) => ({ repo, accounts: { mac: [], linux: ["linux-bot"] } })),
        [],
      );
    const metadata: Record<string, unknown> = {
      thr_f: {
        claims: pulls.map((pr) => ({
          repo: pr.repo,
          number: pr.number,
          branch: pr.headRef,
          claimedAt: 1,
          checkoutConfirmed: true,
        })),
      },
    };
    const t = setup({
      folder: true,
      threads: { mac: [], linux: [{ id: "thr_f" }] },
      policy: watch(repos),
      pulls,
      metadata,
    });
    await t.run(10_000);
    t.archive("linux");
    await t.run(20_000);
    for (const pr of pulls)
      expect(t.prStore.get(pr.repo, pr.number)).toMatchObject({
        deliveryThreadId: "thr_f",
        linkConfirmedAt: 20_000,
      });
    t.settings.policy = watch(["example/lib"]);
    delete metadata["thr_f"];
    await t.run(30_000);
    expect(t.prStore.get("example/lib", 2)).toMatchObject({ deliveryThreadId: null });
    expect(t.prStore.claimants("example/lib", 2)).toEqual([]);
  });

  it("links no new pull request to a listed chat whose project became excluded, though it holds another's link", async () => {
    const metadata: Record<string, unknown> = { thr_linux: claimsOf(7) };
    const t = setup({
      threads: { mac: [], linux: [{ id: "thr_linux", branch: "feature/7" }] },
      policy: repoPolicy(
        [{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["linux-bot"] } }],
        ["example/private"],
      ),
      metadata,
      pulls: [pull(7), pull(8)],
    });
    await t.run(10_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({ deliveryThreadId: "thr_linux" });
    metadata["thr_linux"] = {
      claims: [...claimsOf(7).claims, ...claimsOf(8).claims],
    };
    t.store.applySnapshot(
      "linux",
      {
        threads: [threadSummary({ threadId: "thr_linux", environmentId: "env_thr_linux" })],
        environments: [
          { environmentId: "env_thr_linux", projectId: "proj_app", branch: "feature/7" },
        ],
        projects: [
          { projectId: "proj_app", gitRemoteUrl: "https://github.com/example/private.git" },
        ],
      },
      { observedAt: 3, completeness: "complete" },
      null,
    );
    await t.run(20_000);
    expect(t.prStore.get("example/app", 8)?.deliveryThreadId ?? null).toBeNull();
    expect(t.prStore.get("example/app", 8)?.linkConfirmedAt ?? null).toBeNull();
    // Seen in the excluded project, it is no claimant read without a listing: nothing confirms it.
    expect(t.prStore.get("example/app", 7)?.linkConfirmedAt).toBe(10_000);
  });

  describe("keeps a link it cannot see this pass", () => {
    const linked = () =>
      setup({
        threads: { mac: [], linux: [{ id: "thr_linux", branch: "feature/7" }] },
        metadata: { thr_linux: claimsOf(7) },
        pulls: [pull(7)],
      });
    const expectKept = (prStore: PrStore) =>
      expect(prStore.get("example/app", 7)).toMatchObject({
        linkKind: "claim",
        deliveryThreadId: "thr_linux",
        linkConfirmedAt: 10_000,
      });

    it("when its server did not answer", async () => {
      const t = linked();
      await t.run(10_000);
      await t.run(20_000, { linux: "failed" });
      expectKept(t.prStore);
    });

    it("when its server names the chat's metadata as unread", async () => {
      const t = linked();
      await t.run(10_000);
      delete t.metadata?.thr_linux;
      t.unreadIds.add("thr_linux");
      await t.run(20_000);
      expectKept(t.prStore);
    });

    it("when reading the chats' metadata partly failed", async () => {
      const t = linked();
      await t.run(10_000);
      t.failing.add("linux");
      await t.run(20_000);
      expectKept(t.prStore);
    });

    describe("from a second chat's claim, and records the conflict", () => {
      const contested = () => {
        const t = setup({
          threads: {
            mac: [],
            linux: [
              { id: "thr_linux", branch: "feature/7" },
              { id: "thr_other", branch: "feature/7" },
            ],
          },
          metadata: { thr_linux: claimsOf(7) },
          pulls: [pull(7)],
        });
        return t;
      };
      const expectContested = (prStore: PrStore) =>
        expect(prStore.get("example/app", 7)).toMatchObject({
          linkKind: "claim",
          deliveryThreadId: "thr_linux",
          linkConfirmedAt: 10_000,
          conflictChat: "linux:thr_other",
        });

      it("when its chat was archived", async () => {
        const t = contested();
        await t.run(10_000);
        if (t.metadata !== undefined) t.metadata.thr_other = claimsOf(7);
        t.store.applySnapshot(
          "linux",
          {
            threads: [threadSummary({ threadId: "thr_other", environmentId: "env_thr_other" })],
            environments: [
              { environmentId: "env_thr_other", projectId: "proj_app", branch: "feature/7" },
            ],
            projects: [{ projectId: "proj_app", gitRemoteUrl: REMOTE }],
          },
          { observedAt: 2, completeness: "complete" },
          null,
        );
        await t.run(20_000);
        expectContested(t.prStore);
        const questions = new QuestionStore(t.db);
        await askAboutConflicts(t.prStore, questions, 20_000, async () => "ru");
        await askAboutConflicts(t.prStore, questions, 21_000);
        const [question] = questions.waiting();
        expect(question?.kind).toBe("pr_conflict");
        expect(question?.card.title).toBe("Вторая задача заявила example/app#7");
        expect(questions.waiting()).toHaveLength(1);
        if (question === undefined) throw new Error("no question");
        expect(
          conflictKind(t.prStore, t.store).onAnswer(question, "move:0", 20_500),
        ).toBeUndefined();
        expect(t.prStore.get("example/app", 7)).toMatchObject({
          linkKind: "claim",
          deliveryThreadId: "thr_other",
          conflictChat: null,
        });
      });

      it("when its server did not answer", async () => {
        const t = setup({
          threads: {
            mac: [{ id: "thr_mac", branch: "feature/7" }],
            linux: [{ id: "thr_other", branch: "feature/7" }],
          },
          metadata: { thr_mac: claimsOf(7) },
          pulls: [pull(7, { author: "shared-bot" })],
          policy: repoPolicy(
            [
              {
                repo: "example/app",
                accounts: { mac: ["shared-bot"], linux: ["shared-bot"] },
              },
            ],
            [],
          ),
        });
        await t.run(10_000);
        expect(t.prStore.get("example/app", 7)?.deliveryThreadId).toBe("thr_mac");
        if (t.metadata !== undefined) t.metadata.thr_other = claimsOf(7);
        await t.run(20_000, { mac: "failed" });
        expect(t.prStore.get("example/app", 7)).toMatchObject({
          linkKind: "claim",
          deliveryServerId: "mac",
          deliveryThreadId: "thr_mac",
          linkConfirmedAt: 10_000,
          conflictChat: "linux:thr_other",
        });
      });

      it("but moves it once the linked chat was read without its claim", async () => {
        const t = contested();
        await t.run(10_000);
        if (t.metadata !== undefined) {
          t.metadata.thr_linux = { claims: [] };
          t.metadata.thr_other = claimsOf(7);
        }
        await t.run(20_000);
        expect(t.prStore.get("example/app", 7)).toMatchObject({
          linkKind: "claim",
          deliveryThreadId: "thr_other",
          linkConfirmedAt: 20_000,
          conflictChat: null,
        });
      });
    });

    it("and drops it once its chat was read without the claim", async () => {
      const t = linked();
      await t.run(10_000);
      if (t.metadata !== undefined) t.metadata.thr_linux = { claims: [] };
      await t.run(20_000);
      expect(t.prStore.get("example/app", 7)).toMatchObject({
        linkKind: null,
        deliveryThreadId: null,
      });
    });
  });

  it("hides and stops using a link once its repository is excluded", async () => {
    const { db, prStore, run } = setup({
      threads: { mac: [], linux: [{ id: "thr_linux", branch: "feature/7" }] },
      metadata: { thr_linux: claimsOf(7) },
      pulls: [pull(7)],
    });
    await run(10_000);
    expect(prStore.forThread("linux", "thr_linux")).toHaveLength(1);
    const excluded = new PrStore(db, () => repoPolicy([], ["example/app"]));
    expect(excluded.get("example/app", 7)).toBeNull();
    expect(excluded.all()).toEqual([]);
    expect(excluded.forThread("linux", "thr_linux")).toEqual([]);
  });

  it("refuses a claim made before the pull request was opened", async () => {
    const { prStore, run } = setup({
      threads: { mac: [{ id: "thr_a", branch: "feature/7" }], linux: [] },
      metadata: { thr_a: claimsOf(7, "feature/7", 100) },
      pulls: [pull(7, { author: "mac-bot", createdAt: 200 })],
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      claimProblem: "the claim is older than the pull request",
    });
  });

  it("leaves a PR on a shared branch unlinked when no chat claimed it", async () => {
    const { prStore, run } = setup({
      threads: {
        mac: [
          { id: "thr_a", branch: "feature/7" },
          { id: "thr_b", branch: "feature/7" },
        ],
        linux: [],
      },
      pulls: [pull(7, { author: "mac-bot" })],
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      deliveryThreadId: null,
      claimProblem: null,
      branchHint: "mac:thr_a,mac:thr_b",
    });
  });

  it("leaves a PR claimed by two chats unlinked", async () => {
    const { prStore, run } = setup({
      threads: { mac: [{ id: "thr_a" }, { id: "thr_b" }], linux: [] },
      metadata: { thr_a: claimsOf(7), thr_b: claimsOf(7) },
      pulls: [pull(7, { author: "mac-bot" })],
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      claimProblem: "claimed by 2 chats",
    });
  });

  it("keeps the reason a claim was refused", async () => {
    const { prStore, run } = setup({
      threads: { mac: [{ id: "thr_a" }], linux: [] },
      metadata: { thr_a: claimsOf(7) },
      pulls: [pull(7, { author: "linux-bot" })],
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)?.claimProblem).toBe(
      "the pull request author is not a GitHub account of the mac server",
    );
  });

  it("keeps a manual link over a later claim, with unknown provenance", async () => {
    const { prStore, run } = setup({
      threads: { mac: [{ id: "thr_a" }], linux: [{ id: "thr_linux" }] },
      metadata: { thr_linux: claimsOf(7) },
      pulls: [pull(7)],
      models: { thr_linux: "claude-opus-5-5" },
    });
    await run(10_000);
    expect(prStore.setManualLink("example/app", 7, "mac", "thr_a")).toBe(true);
    await run(20_000);
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: "manual",
      deliveryServerId: "mac",
      deliveryThreadId: "thr_a",
    });
    expect(prStore.chatModels("example/app", 7)).toEqual([]);
  });

  it("marks a gap in provenance when the delivery server was not observed", async () => {
    const { db, prStore, run } = setup({
      threads: { mac: [], linux: [{ id: "thr_linux" }] },
      metadata: { thr_linux: claimsOf(7) },
      pulls: [pull(7)],
    });
    await run(10_000);
    expect(prStore.get("example/app", 7)?.provenanceGap).toBe(true);
    expect(claimantReads(db)).toMatchObject([
      { server_id: "linux", thread_id: "thr_linux", gap: 1 },
    ]);
  });

  it("keeps the cursor where it was when the batch it covers is dropped", async () => {
    const pulls = [pull(1, { updatedAt: 1_000 })];
    const { prStore, run, admission } = setup({ threads: { mac: [], linux: [] }, pulls });
    await run(10_000);
    prStore.setCursor("example/app", 1_500);
    pulls.push(pull(2, { updatedAt: 2_000 }), pull(3, { updatedAt: 3_000 }));
    admission.onPull = () => {
      admission.ok = false;
    };
    await run(20_000);
    expect(prStore.get("example/app", 2)).toBeNull();
    expect(prStore.cursor("example/app")).toBe(1_500);
    admission.ok = true;
    admission.onPull = () => {};
    await run(30_000);
    expect([prStore.get("example/app", 2)?.number, prStore.get("example/app", 3)?.number]).toEqual([
      2, 3,
    ]);
    expect(prStore.cursor("example/app")).toBe(3_000);
  });

  it("rereads a known PR by number after it closed, and looks back only from its cursor", async () => {
    const pulls = [pull(7)];
    const { prStore, run, reads } = setup({ threads: { mac: [], linux: [] }, pulls });
    await run(10_000);
    expect(prStore.get("example/app", 7)?.prState).toBe("open");
    pulls[0] = pull(7, { state: "merged", updatedAt: 4_000 });
    await run(20_000);
    expect(reads).toContain("pull 7");
    expect(reads).toContain("recent 5000");
    expect(prStore.get("example/app", 7)?.prState).toBe("merged");
  });

  it("links a merged PR that a task claims only after it merged", async () => {
    const pulls = [pull(7, { state: "merged", updatedAt: 4_000 })];
    const metadata: Record<string, unknown> = {};
    const t = setup({
      threads: { mac: [], linux: [{ id: "thr_a", branch: "feature/7" }] },
      metadata,
      pulls,
    });
    await t.run(10_000);
    expect(t.prStore.get("example/app", 7)?.linkKind ?? null).toBeNull();
    metadata.thr_a = claimsOf(7);
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      prState: "merged",
      linkKind: "claim",
      deliveryServerId: "linux",
      deliveryThreadId: "thr_a",
    });
  });

  it("reads every list first, then rereads oldest observation first, so a cut pass rotates", async () => {
    const pulls = [1, 2, 3, 4].map((number) => pull(number));
    const t = setup({
      threads: { mac: [], linux: [] },
      pulls,
      policy: repoPolicy(
        [
          { repo: "example/app", accounts: {} },
          { repo: "example/other", accounts: {} },
        ],
        [],
      ),
    });
    await t.run(10_000);
    for (const [index, number] of [1, 2, 3, 4].entries())
      pulls[index] = pull(number, { updatedAt: 4_000 });
    let allowed = 2;
    t.admission.onPull = () => {
      if (allowed-- <= 0) throw new GitHubWaiting(60_000, "budget");
    };
    const pass = async (now: number) => {
      t.reads.length = 0;
      allowed = 2;
      await t.run(now);
      return [...t.reads];
    };
    const second = await pass(20_000);
    expect(second.slice(0, 2).every((read) => read.startsWith("recent"))).toBe(true);
    expect(second.slice(2)).toEqual(["pull 1", "pull 2", "pull 3", "pull 4"]);
    expect((await pass(30_000)).slice(2)).toEqual(["pull 3", "pull 4", "pull 1", "pull 2"]);
    expect(t.prStore.get("example/app", 3)?.observedAt).toBe(30_000);
  });

  it("moves a pull request whose reread fails behind the others", async () => {
    const pulls = [1, 2, 3].map((number) => pull(number));
    const t = setup({ threads: { mac: [], linux: [] }, pulls });
    await t.run(10_000);
    for (const [index, number] of [1, 2, 3].entries())
      pulls[index] = pull(number, { updatedAt: 4_000 });
    let allowed = 1;
    t.admission.onPull = (number) => {
      if (allowed-- <= 0) throw new GitHubWaiting(60_000, "budget");
      if (number === 1) throw new Error("HTTP 502");
    };
    const pass = async (now: number) => {
      t.reads.length = 0;
      allowed = 1;
      await t.run(now);
      return t.reads.filter((read) => read.startsWith("pull"));
    };
    expect(await pass(20_000)).toEqual(["pull 1", "pull 2", "pull 3"]);
    expect((await pass(30_000))[0]).toBe("pull 2");
    expect((await pass(40_000))[0]).toBe("pull 3");
    expect((await pass(50_000))[0]).toBe("pull 1");
  });

  it("moves a claimed pull request GitHub never showed behind the others", async () => {
    const pulls = [pull(5)];
    const t = setup({
      threads: {
        mac: [],
        linux: [
          { id: "thr_ghost", branch: "feature/99" },
          { id: "thr_five", branch: "feature/5" },
        ],
      },
      metadata: { thr_ghost: claimsOf(99), thr_five: claimsOf(5) },
      pulls,
    });
    let allowed = 1;
    t.admission.onPull = () => {
      if (allowed-- <= 0) throw new GitHubWaiting(60_000, "budget");
    };
    const pass = async (now: number, slots = 1) => {
      t.reads.length = 0;
      allowed = slots;
      await t.run(now);
      return t.reads.filter((read) => read.startsWith("pull"));
    };
    await pass(10_000, 0);
    pulls[0] = pull(5, { updatedAt: 4_000 });
    expect((await pass(20_000))[0]).toBe("pull 99");
    expect((await pass(30_000))[0]).toBe("pull 5");
    expect(t.prStore.get("example/app", 99)).toBeNull();
  });
});

describe("a second claim on a linked PR", () => {
  const folderClaim = { claims: [{ ...claimsOf(7).claims[0]!, checkoutConfirmed: true }] };
  const contested = (others: string[], folder = false) => {
    const metadata: Record<string, unknown> = { thr_old: folder ? folderClaim : claimsOf(7) };
    const pulls = [pull(7)];
    const t = setup({
      threads: {
        mac: [],
        linux: [
          { id: "thr_old", branch: "feature/7" },
          ...others.map((id) => ({ id, branch: "feature/7" })),
        ],
      },
      metadata,
      pulls,
      folder,
    });
    const questions = new QuestionStore(t.db);
    const pass = async (now: number, observed: Partial<Record<ServerId, Completeness>> = {}) => {
      await t.run(now, observed);
      await askAboutConflicts(t.prStore, questions, now);
    };
    const conflicts = () =>
      questions.waiting().filter((question) => question.kind === "pr_conflict");
    return { ...t, metadata, pulls, questions, pass, conflicts };
  };

  it.each(["current claim", "unread claim", "author removed from settings"])(
    "checks a folder thread before moving delivery (%s)",
    async (claimState) => {
      const t = contested(["thr_new"], true);
      await t.pass(10_000);
      expect(t.prStore.get("example/app", 7)?.deliveryThreadId).toBe("thr_old");
      t.metadata.thr_new = folderClaim;
      await t.pass(20_000);
      expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("linux:thr_new");
      const [question] = t.conflicts();
      if (question === undefined) throw new Error("no conflict card");
      expect(t.questions.markOpen(question.id, "thr_bot", "token", 20_500)).toBe(true);
      if (claimState === "unread claim") {
        delete t.metadata.thr_new;
        t.failing.add("linux");
        await t.pass(21_000);
        expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("linux:thr_new");
      }
      if (claimState === "author removed from settings")
        t.settings.policy = repoPolicy(
          [{ repo: "example/app", accounts: { mac: [], linux: ["other-bot"] } }],
          [],
        );
      const kinds = new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]);
      const outcome = t.questions.answer(question.id, "token", "move:0", kinds, 22_000);
      const move = claimState === "current claim";
      expect(t.prStore.get("example/app", 7)).toMatchObject({
        linkKind: "claim",
        deliveryThreadId: move ? "thr_new" : "thr_old",
      });
      expect(outcome).toBe(move ? "applied" : "stale");
    },
  );

  it("keeps the link while the linked chat is read again with its claim, and calls the other a conflict", async () => {
    const t = contested(["thr_new"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000, { linux: "failed" });
    await t.pass(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: "claim",
      deliveryThreadId: "thr_old",
      linkConfirmedAt: 10_000,
      conflictChat: "linux:thr_new",
    });
  });

  it("asks one card over three passes of an unchanged conflict", async () => {
    const t = contested(["thr_new"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000);
    const [first] = t.conflicts();
    await t.pass(30_000);
    await t.pass(40_000);
    expect(t.conflicts().map((question) => question.id)).toEqual([first?.id]);
    expect(t.questions.waiting()).toHaveLength(1);
  });

  it("asks again when the same pair conflicts after the first card was cancelled automatically", async () => {
    const t = contested(["thr_new"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000);
    const [first] = t.conflicts();
    if (first === undefined) throw new Error("no conflict card");
    delete t.metadata.thr_new;
    await t.pass(30_000);
    expect(t.questions.get(first.id)?.state).toBe("canceled");
    expect(t.conflicts()).toEqual([]);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(40_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_old",
      conflictChat: "linux:thr_new",
    });
    expect(t.conflicts()).toHaveLength(1);
    expect(t.conflicts()[0]?.id).not.toBe(first.id);
  });

  it("asks one new card when a PR with an unchanged conflict closes and opens again, and refuses the old card", async () => {
    const t = contested(["thr_new"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000);
    const [first] = t.conflicts();
    if (first === undefined) throw new Error("no conflict card");
    expect(t.questions.markOpen(first.id, "thr_bot", "tok_1", 20_500)).toBe(true);
    t.pulls[0] = pull(7, { state: "closed", updatedAt: 6_000 });
    await t.pass(30_000);
    expect(t.conflicts()).toEqual([]);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      conflictChat: null,
      conflictSince: null,
    });
    t.pulls[0] = pull(7, { updatedAt: 7_000 });
    await t.pass(40_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_old",
      conflictChat: "linux:thr_new",
      conflictSince: 40_000,
    });
    const again = t.conflicts();
    expect(again).toHaveLength(1);
    expect(again[0]?.id).not.toBe(first.id);
    expect(
      t.questions.answer(
        first.id,
        "tok_1",
        "keep",
        new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]),
        40_500,
      ),
    ).toBe("unknown");
  });

  it("does not ask again while the same conflict goes on after the owner closed the card", async () => {
    const t = contested(["thr_new"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000);
    const [first] = t.conflicts();
    if (first === undefined) throw new Error("no conflict card");
    expect(t.questions.markOpen(first.id, "thr_bot", "tok_1", 20_500)).toBe(true);
    t.questions.closeAs(first.id, "tok_1", "dismissed");
    await t.pass(30_000);
    await t.pass(40_000);
    expect(t.conflicts()).toEqual([]);
  });

  it("cancels the card and asks one new card when the participants change", async () => {
    const t = contested(["thr_new", "thr_third"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    await t.pass(20_000);
    const [first] = t.conflicts();
    if (first === undefined) throw new Error("no conflict card");
    t.metadata.thr_third = claimsOf(7);
    await t.pass(30_000);
    expect(t.questions.get(first.id)?.state).toBe("canceled");
    const now = t.conflicts();
    expect(now).toHaveLength(1);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_old",
      conflictChat: "linux:thr_new,linux:thr_third",
    });
    const options = now[0]?.card.options.map((option) => option.id);
    expect(options).toEqual(["keep", "move:0", "move:1"]);
  });

  it("moves the link only once the linked chat is read without its claim and one other claimant remains", async () => {
    const t = contested(["thr_new", "thr_third"]);
    await t.pass(10_000);
    t.metadata.thr_new = claimsOf(7);
    t.metadata.thr_third = claimsOf(7);
    t.metadata.thr_old = { claims: [] };
    await t.pass(20_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      claimProblem: "claimed by 2 chats",
    });
    delete t.metadata.thr_third;
    await t.pass(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: "claim",
      deliveryThreadId: "thr_new",
      conflictChat: null,
    });
  });
});

it("links each checkout's PR in a shared folder", async () => {
  const repos = ["example/app", "example/site"];
  const branches = ["feat-a", "feat-b"];
  const pulls = repos.map((repo, i) =>
    pull(i + 1, { repo, headRepo: repo, headRef: branches[i]! }),
  );
  const { run, prStore } = setup({
    folder: true,
    threads: { mac: [], linux: [{ id: "first" }, { id: "second" }] },
    policy: repoPolicy(
      repos.map((repo) => ({ repo, accounts: { mac: [], linux: ["linux-bot"] } })),
      [],
    ),
    pulls,
    metadata: Object.fromEntries(
      pulls.map((pr, i) => [
        i === 0 ? "first" : "second",
        {
          claims: [
            {
              repo: pr.repo,
              number: pr.number,
              branch: pr.headRef,
              claimedAt: 1,
              checkoutConfirmed: true,
            },
          ],
        },
      ]),
    ),
  });
  await run(10000);
  for (const [i, pr] of pulls.entries())
    expect(prStore.get(pr.repo, pr.number)?.deliveryThreadId).toBe(i === 0 ? "first" : "second");
});

describe("two claims before any link", () => {
  const twoClaims = () => {
    const metadata: Record<string, unknown> = { thr_a: claimsOf(7), thr_b: claimsOf(7) };
    const pulls = [pull(7)];
    const t = setup({
      threads: {
        mac: [],
        linux: [
          { id: "thr_a", branch: "feature/7" },
          { id: "thr_b", branch: "feature/7" },
        ],
      },
      metadata,
      pulls,
    });
    const questions = new QuestionStore(t.db);
    const kinds = new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]);
    const pass = async (now: number) => {
      await t.run(now);
      await askAboutConflicts(t.prStore, questions, now);
    };
    const card = () => questions.waiting().find((question) => question.kind === "pr_conflict");
    const choose = (option: string, now: number) => {
      const question = card();
      if (question === undefined) throw new Error("no conflict card");
      expect(questions.markOpen(question.id, "thr_bot", "token", now)).toBe(true);
      return questions.answer(question.id, "token", option, kinds, now);
    };
    return { ...t, metadata, pulls, pass, card, choose };
  };
  const released = (link: ReturnType<PrStore["get"]>) =>
    link?.linkKind === "claim" && link.linkConfirmedAt !== null && link.conflictChat === null;

  it("asks the owner, and the choice holds on later passes", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      conflictChat: "linux:thr_a,linux:thr_b",
    });
    expect(t.card()?.card.options.map((option) => option.id)).toEqual(["move:0", "move:1"]);
    expect(t.choose("move:1", 11_000)).toBe("applied");
    for (const now of [20_000, 30_000]) {
      await t.pass(now);
      const link = t.prStore.get("example/app", 7);
      expect(link?.deliveryThreadId).toBe("thr_b");
      expect(released(link)).toBe(true);
      expect(t.card()).toBeUndefined();
    }
  });

  it("takes no choice made for a head that has moved on", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.pass(20_000);
    const claimants = ["linux:thr_a", "linux:thr_b"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 21_000)).toBe(false);
    expect(t.prStore.get("example/app", 7)).toMatchObject({ linkKind: null });
    expect(t.prStore.choice("example/app", 7)).toBeNull();
  });

  it("asks again when the head changes or a new claimant appears", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    t.choose("move:0", 11_000);
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.pass(20_000);
    expect(released(t.prStore.get("example/app", 7))).toBe(false);
    expect(t.card()).toBeDefined();
    t.choose("keep", 21_000);
    await t.pass(25_000);
    expect(released(t.prStore.get("example/app", 7))).toBe(true);
    t.metadata.thr_c = claimsOf(7);
    t.store.applySnapshot(
      "linux",
      {
        threads: [threadSummary({ threadId: "thr_c", environmentId: "env_thr_c" })],
        environments: [{ environmentId: "env_thr_c", projectId: "proj_app", branch: "feature/7" }],
        projects: [{ projectId: "proj_app", gitRemoteUrl: REMOTE }],
      },
      { observedAt: 2, completeness: "partial" },
      null,
    );
    await t.pass(30_000);
    expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("linux:thr_b,linux:thr_c");
    expect(released(t.prStore.get("example/app", 7))).toBe(false);
  });

  it("takes no answer to a card asked before a push, and asks again for the new head", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    const old = t.card();
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.run(20_000);
    expect(t.choose("move:0", 21_000)).toBe("stale");
    expect(t.prStore.get("example/app", 7)).toMatchObject({ linkKind: null });
    await t.pass(25_000);
    expect(t.card()?.id).not.toBe(old?.id);
    expect(t.choose("move:0", 26_000)).toBe("applied");
    await t.pass(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      headSha: "sha7b",
      deliveryThreadId: "thr_a",
    });
    expect(released(t.prStore.get("example/app", 7))).toBe(true);
  });

  it("replaces a waiting card at once when the head moves", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    const old = t.card();
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.pass(20_000);
    expect(t.card()?.id).not.toBe(old?.id);
    expect(t.card()?.expectedVersion).toContain("sha7b");
  });

  it("forgets the choice when the chosen task withdraws, so its return asks again", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    t.choose("move:0", 11_000);
    await t.pass(20_000);
    t.metadata.thr_a = { claims: [] };
    await t.pass(30_000);
    expect(t.prStore.get("example/app", 7)?.deliveryThreadId).toBe("thr_b");
    t.metadata.thr_a = claimsOf(7);
    await t.pass(40_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_b",
      conflictChat: "linux:thr_a",
    });
    expect(released(t.prStore.get("example/app", 7))).toBe(false);
    expect(t.card()).toBeDefined();
  });

  it("forgets the choice when a new claimant appears, even if it withdraws again", async () => {
    const metadata: Record<string, unknown> = { thr_a: claimsOf(7), thr_b: claimsOf(7) };
    const t = setup({
      threads: {
        mac: [],
        linux: ["thr_a", "thr_b", "thr_c"].map((id) => ({ id, branch: "feature/7" })),
      },
      metadata,
      pulls: [pull(7)],
    });
    const questions = new QuestionStore(t.db);
    const kinds = new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]);
    const pass = async (now: number) => {
      await t.run(now);
      await askAboutConflicts(t.prStore, questions, now);
    };
    const card = () => questions.waiting().find((question) => question.kind === "pr_conflict");
    await pass(10_000);
    const question = card();
    expect(question).toBeDefined();
    expect(questions.markOpen(question!.id, "thr_bot", "token", 11_000)).toBe(true);
    expect(questions.answer(question!.id, "token", "move:0", kinds, 11_000)).toBe("applied");
    metadata.thr_c = claimsOf(7);
    await pass(20_000);
    delete metadata.thr_c;
    await pass(30_000);
    expect(t.prStore.choice("example/app", 7)).toBeNull();
    expect(released(t.prStore.get("example/app", 7))).toBe(false);
    expect(card()).toBeDefined();
  });

  it("forgets the choice when the head moves, even if it moves back", async () => {
    const t = twoClaims();
    await t.pass(10_000);
    t.choose("move:0", 11_000);
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.pass(20_000);
    t.pulls[0] = pull(7, { updatedAt: 25_000 });
    await t.pass(30_000);
    expect(t.prStore.choice("example/app", 7)).toBeNull();
    expect(released(t.prStore.get("example/app", 7))).toBe(false);
    expect(t.card()).toBeDefined();
  });

  it("fits four claimants, and a link with three others, into one card", async () => {
    const t = twoClaims();
    t.metadata.thr_c = claimsOf(7);
    t.metadata.thr_d = claimsOf(7);
    t.store.applySnapshot(
      "linux",
      {
        threads: ["thr_a", "thr_b", "thr_c", "thr_d"].map((threadId) =>
          threadSummary({ threadId, environmentId: `env_${threadId}` }),
        ),
        environments: ["thr_a", "thr_b", "thr_c", "thr_d"].map((threadId) => ({
          environmentId: `env_${threadId}`,
          projectId: "proj_app",
          branch: "feature/7",
        })),
        projects: [{ projectId: "proj_app", gitRemoteUrl: REMOTE }],
      },
      { observedAt: 2, completeness: "complete" },
      null,
    );
    await t.pass(10_000);
    const first = t.card()?.card;
    expect(cardSchema.safeParse(first).success).toBe(true);
    expect(first?.options.map((option) => option.id)).toEqual(["move:0", "move:1", "move:2"]);
    expect(first?.observed).toContain("and 1 more");
    t.choose("move:0", 11_000);
    t.pulls[0] = pull(7, { headSha: "sha7b", updatedAt: 15_000 });
    await t.pass(20_000);
    const second = t.card()?.card;
    expect(cardSchema.safeParse(second).success).toBe(true);
    expect(second?.options.map((option) => option.id)).toEqual(["keep", "move:0", "move:1"]);
  });

  it("keeps the other claimant of a choice known while its chat is unread on a new head", async () => {
    const pulls = [pull(7, { author: "mac-bot" })];
    const t = setup({
      threads: {
        mac: [{ id: "thr_mac", branch: "feature/7" }],
        linux: [{ id: "thr_linux", branch: "feature/7" }],
      },
      metadata: { thr_mac: claimsOf(7), thr_linux: claimsOf(7) },
      pulls,
      policy: repoPolicy(
        [{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["mac-bot"] } }],
        [],
      ),
    });
    await t.run(10_000);
    const claimants = ["linux:thr_linux", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_linux" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.failing.add("mac");
    pulls[0] = pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 15_000 });
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_linux",
      conflictChat: "mac:thr_mac",
    });
  });

  const choiceAcrossServers = (linux: string[]) => {
    const metadata: Record<string, unknown> = { thr_mac: claimsOf(7), thr_a: claimsOf(7) };
    const pulls = [pull(7, { author: "mac-bot" })];
    const t = setup({
      threads: {
        mac: [{ id: "thr_mac", branch: "feature/7" }],
        linux: linux.map((id) => ({ id, branch: "feature/7" })),
      },
      metadata,
      pulls,
      policy: repoPolicy(
        [{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["mac-bot"] } }],
        [],
      ),
    });
    return { ...t, metadata, pulls };
  };

  it("keeps an unread claimant known after the chosen task withdraws", async () => {
    const t = choiceAcrossServers(["thr_a", "thr_c"]);
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.failing.add("mac");
    t.metadata.thr_a = { claims: [] };
    await t.run(20_000);
    t.metadata.thr_c = claimsOf(7);
    await t.run(30_000);
    const reopened = new PrStore(t.db, () => t.settings.policy);
    await t.run(40_000);
    const link = reopened.get("example/app", 7);
    expect(link?.conflictChat?.split(",")).toContain("mac:thr_mac");
    expect(
      link?.linkKind === "claim" && link.linkConfirmedAt !== null && link.conflictChat === null,
    ).toBe(false);
  });

  it("does not bring back a claimant whose withdrawal was read", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.metadata.thr_mac = { claims: [] };
    await t.run(20_000);
    t.failing.add("mac");
    t.pulls[0] = pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 25_000 });
    await t.run(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_a",
      conflictChat: null,
    });
  });

  it("keeps a withdrawal read while GitHub missed the pull request", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.metadata.thr_mac = { claims: [] };
    t.pulls.splice(0);
    await t.run(20_000);
    t.failing.add("mac");
    t.pulls.push(pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 25_000 }));
    await t.run(30_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_a",
      conflictChat: null,
    });
  });

  it("keeps a withdrawal from a conflict read while GitHub missed the pull request", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    t.metadata.thr_mac = { claims: [] };
    await t.run(10_000);
    t.metadata.thr_mac = claimsOf(7);
    t.pulls[0] = pull(7, { author: "mac-bot", updatedAt: 15_000 });
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("mac:thr_mac");
    t.metadata.thr_mac = { claims: [] };
    t.pulls.splice(0);
    await t.run(30_000);
    t.failing.add("mac");
    t.pulls.push(pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 35_000 }));
    await t.run(40_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_a",
      conflictChat: null,
    });
  });

  it("forgets a choice whose chosen task withdrew while GitHub missed the pull request", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.metadata.thr_a = { claims: [] };
    t.pulls.splice(0);
    await t.run(20_000);
    expect(t.prStore.choice("example/app", 7)).toBeNull();
  });

  it("seeds the known claimants from conflict lists recorded before they were stored", () => {
    const db = new Database(":memory:");
    const at = MIGRATIONS.findIndex((statement) => statement.includes("CREATE TABLE pr_claimants"));
    for (const statement of MIGRATIONS.slice(0, at)) db.exec(statement);
    const store = new PrStore(db, () => repoPolicy([], []));
    store.record(
      pull(7),
      { kind: "none", problem: "claimed by 2 chats", claimants: "linux:thr_a,mac:thr_b" },
      null,
      1,
    );
    db.exec(MIGRATIONS[at]!);
    expect(store.claimants("example/app", 7).toSorted()).toEqual(["linux:thr_a", "mac:thr_b"]);
  });

  it("takes no answer to a card that offers a task whose withdrawal was read", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    const questions = new QuestionStore(t.db);
    const kinds = new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]);
    const pass = async (now: number) => {
      await t.run(now);
      await askAboutConflicts(t.prStore, questions, now);
    };
    const card = () => questions.waiting().find((question) => question.kind === "pr_conflict");
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.pulls[0] = pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 15_000 });
    await pass(20_000);
    const asked = card();
    expect(asked?.card.options.map((option) => option.id)).toEqual(["keep", "move:0"]);
    expect(questions.markOpen(asked!.id, "thr_bot", "token", 21_000)).toBe(true);
    t.metadata.thr_mac = { claims: [] };
    t.pulls.splice(0);
    await t.run(30_000);
    expect(questions.answer(asked!.id, "token", "move:0", kinds, 31_000)).toBe("stale");
    expect(t.prStore.get("example/app", 7)?.deliveryThreadId).toBe("thr_a");
    t.failing.add("mac");
    t.pulls.push(pull(7, { author: "mac-bot", headSha: "sha7c", updatedAt: 35_000 }));
    await pass(40_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      deliveryThreadId: "thr_a",
      conflictChat: null,
    });
  });

  it("asks again when a task that withdrew before the owner's answer claims again", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    const questions = new QuestionStore(t.db);
    const kinds = new Map([["pr_conflict", conflictKind(t.prStore, t.store)]]);
    await t.run(10_000);
    const claimants = ["linux:thr_a", "mac:thr_mac"];
    const chosen = { serverId: "linux", threadId: "thr_a" };
    expect(t.prStore.choose("example/app", 7, "sha7", claimants, chosen, 11_000)).toBe(true);
    t.pulls[0] = pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 15_000 });
    await t.run(20_000);
    await askAboutConflicts(t.prStore, questions, 20_000);
    const asked = questions.waiting().find((question) => question.kind === "pr_conflict");
    expect(questions.markOpen(asked!.id, "thr_bot", "token", 21_000)).toBe(true);
    t.metadata.thr_mac = { claims: [] };
    t.pulls.splice(0);
    await t.run(30_000);
    expect(questions.answer(asked!.id, "token", "keep", kinds, 31_000)).toBe("applied");
    t.metadata.thr_mac = claimsOf(7);
    t.pulls.push(pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 35_000 }));
    await t.run(40_000);
    expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("mac:thr_mac");
  });

  it("seeds a claim link recorded before the known claimants were stored", () => {
    const db = new Database(":memory:");
    const at = MIGRATIONS.findIndex((statement) => statement.includes("CREATE TABLE pr_claimants"));
    for (const statement of MIGRATIONS.slice(0, at)) db.exec(statement);
    const store = new PrStore(db, () => repoPolicy([], []));
    store.record(pull(7), { kind: "claim", serverId: "linux", threadId: "thr_a" }, null, 1);
    db.exec(MIGRATIONS[at]!);
    expect(store.claimants("example/app", 7)).toEqual(["linux:thr_a"]);
  });

  it("keeps an unread claimant last seen holding its claim", async () => {
    const t = choiceAcrossServers(["thr_a"]);
    await t.run(10_000);
    t.failing.add("mac");
    t.pulls[0] = pull(7, { author: "mac-bot", headSha: "sha7b", updatedAt: 15_000 });
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)?.conflictChat?.split(",")).toContain("mac:thr_mac");
  });

  it("does not confirm the readable claimant while the other one is unread", async () => {
    const t = setup({
      threads: {
        mac: [{ id: "thr_mac", branch: "feature/7" }],
        linux: [{ id: "thr_linux", branch: "feature/7" }],
      },
      metadata: { thr_mac: claimsOf(7), thr_linux: claimsOf(7) },
      pulls: [pull(7, { author: "mac-bot" })],
      policy: repoPolicy(
        [{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["mac-bot"] } }],
        [],
      ),
    });
    await t.run(10_000);
    expect(t.prStore.get("example/app", 7)?.conflictChat).toBe("linux:thr_linux,mac:thr_mac");
    t.failing.add("mac");
    await t.run(20_000);
    expect(t.prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      deliveryThreadId: null,
      conflictChat: "linux:thr_linux,mac:thr_mac",
    });
  });
});
