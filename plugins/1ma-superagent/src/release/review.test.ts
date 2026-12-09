import { createFakeSdk } from "@get-bb/plugin-sdk/testing";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { MIGRATIONS } from "../schema.js";
import type { PullRequest } from "../github/reader.js";
import { PrStore } from "../pr-store.js";
import { createLocalExecutor } from "../executors/local.js";
import { createRemoteHttpExecutor } from "../executors/remote-http.js";
import { Reviews, usageLimit } from "./reviews.js";
import { ownerPathChanged } from "./review-host.js";

const target = {
  id: "app",
  repo: "a/b",
  macRepoPath: "/repo",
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
const result = { blockers: [{ file: "x", line: 1, scenario: "lost data" }], ownerNeeded: false };
function fixture(mode: "live" | "shadow" = "live") {
  const db = new Database(":memory:");
  MIGRATIONS.forEach((sql) => db.exec(sql));
  const links = new PrStore(db);
  let now = 2;
  const record = (change: Partial<typeof pull> = {}, claim = true) =>
    links.record(
      { ...pull, ...change },
      claim
        ? { kind: "claim", serverId: "linux", threadId: "author" }
        : { kind: "none", problem: null },
      null,
      now,
    );
  record();
  const io = {
    warn: vi.fn(),
    prepare: vi.fn(async () => ({ ownerNeeded: true, path: "/tree" })),
    spawn: vi.fn(async () => "reviewer"),
    find: vi.fn(async (): Promise<string | null> => null),
    clean: vi.fn(async () => {}),
    resume: vi.fn(async () => {}),
    send: vi.fn(async () => "queued" as const),
    language: async () => "en" as const,
  };
  const reviews = new Reviews(
    db,
    () => [{ ...target, mode }],
    io,
    () => now,
  );
  const rows = () =>
    db.prepare("SELECT * FROM release_reviews ORDER BY attempt").all() as {
      state: string;
      model_index: number;
      owner_attention: string | null;
      owner_needed: number;
      attempt_id: string;
    }[];
  const message = () =>
    db.prepare("SELECT * FROM release_messages").get() as { state: string; attempts: number };
  return {
    db,
    record,
    io,
    reviews,
    rows,
    message,
    keep: () => links.record(pull, { kind: "kept", conflict: null }, null, now),
    pass: () => reviews.pass(now),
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
  f.db.prepare("UPDATE release_reviews SET state='failed'").run();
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
  expect(f.rows()[0]?.owner_needed).toBe(1);
  const stale = fixture();
  await stale.pass();
  stale.record({ headSha: "b".repeat(40) });
  expect(await stale.reviews.verdict("reviewer", result)).toBe(false);
});
it("matches deletions and either name of a rename", () => {
  const paths = "D\0legal/file\0R100\0old/name\0new/name\0";
  for (const glob of ["legal/**", "old/**", "new/**"])
    expect(ownerPathChanged(paths, [glob])).toBe(true);
  expect(ownerPathChanged(paths, ["other/**"])).toBe(false);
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
  expect(f.rows().map((r) => r.model_index)).toEqual([0, 1]);
  await f.reviews.verdict("reviewer", result);
  await f.pass();
  expect(f.rows()).toHaveLength(2);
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
it("records shadow findings without writing to the author", async () => {
  const f = fixture("shadow");
  await f.pass();
  expect(await f.reviews.verdict("reviewer", result)).toBe(true);
  await f.pass();
  expect(f.rows()[0]?.state).toBe("done");
  expect(f.message()).toBeUndefined();
  expect(f.io.send).not.toHaveBeenCalled();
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
it("sends through the local SDK queue and remote send endpoint", async () => {
  const signal = new AbortController().signal;
  const { sdk, harness } = createFakeSdk({
    pluginId: "1ma-superagent",
    overrides: { threads: { send: async () => ({ delivery: "queued" }) } },
  });
  expect(await createLocalExecutor(sdk).send!("t", "msg", signal)).toBe("queued");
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
