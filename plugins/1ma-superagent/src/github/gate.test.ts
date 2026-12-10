import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { GhRate, GhRequest, GhResult } from "../host-contract.js";
import { MIGRATIONS } from "../schema.js";
import { GitHubGate, GitHubWaiting, HOURLY_SHARE } from "./gate.js";

const signal = new AbortController().signal;
const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);
const pull: GhRequest = { op: "pull", repo: "example/app", number: 1 };
const commit: GhRequest = { op: "commit", repo: "example/app", sha: "a".repeat(40) };

function database(): Database.Database {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

function harness(db = database()) {
  let now = T0;
  const answers: GhResult[] = [];
  const sent: GhRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const inner = async (request: GhRequest): Promise<GhResult> => {
    sent.push(request);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    return answers.shift() ?? { status: "ok", body: "{}", httpStatus: 200 };
  };
  const gate = new GitHubGate(db, inner, () => now);
  return {
    db,
    gate,
    sent,
    answers,
    maxInFlight: () => maxInFlight,
    at: (ms: number) => {
      now = T0 + ms;
    },
    read: (request: GhRequest = commit, bounded = false) => gate.api(bounded)(request, signal),
  };
}

const error = (httpStatus: number, rate?: GhRate, message = "HTTP error"): GhResult => ({
  status: "error",
  message,
  httpStatus,
  ...(rate ? { rate } : {}),
});
const resetIn = (ms: number) => Math.floor((T0 + ms) / 1000);

describe("GitHubGate waits", () => {
  it("waits for the primary reset and sends nothing before it, also after a restart", async () => {
    const h = harness();
    h.answers.push(error(403, { remaining: 0, reset: resetIn(20 * 60_000) }));
    expect(await h.read()).toMatchObject({ status: "error", httpStatus: 403 });
    expect(h.gate.waiting()).toEqual({
      until: (resetIn(20 * 60_000) + 1) * 1000,
      reason: "primary",
    });
    await expect(h.read()).rejects.toBeInstanceOf(GitHubWaiting);
    const restarted = harness(h.db);
    await expect(restarted.read()).rejects.toThrow(
      /GitHub limit: waiting until 12:20 UTC \(primary\)/,
    );
    expect(restarted.sent).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
    h.at(21 * 60_000);
    expect(await h.read()).toMatchObject({ status: "ok" });
  });

  it("honours Retry-After up to a day", async () => {
    const h = harness();
    h.answers.push(error(429, { retryAfter: 120 }));
    await h.read();
    expect(h.gate.waiting()).toEqual({ until: T0 + 120_000, reason: "secondary" });
    h.at(121_000);
    h.answers.push(error(403, { retryAfter: 10 * 24 * 3600 }));
    await h.read();
    expect(h.gate.waiting()?.until).toBe(T0 + 121_000 + 24 * 3600_000);
  });

  it("backs off a bare 429 and a rate-limit 403, and a success resets the streak", async () => {
    const h = harness();
    h.answers.push(error(429));
    await h.read();
    expect(h.gate.waiting()).toEqual({ until: T0 + 60_000, reason: "secondary" });
    h.at(60_000);
    h.answers.push(error(403, undefined, "You have exceeded a secondary rate limit"));
    await h.read();
    expect(h.gate.waiting()).toEqual({ until: T0 + 60_000 + 120_000, reason: "secondary" });
    h.at(180_000);
    await h.read();
    h.answers.push(error(429));
    await h.read();
    expect(h.gate.waiting()).toEqual({ until: T0 + 180_000 + 60_000, reason: "secondary" });
  });

  it("caps the backoff at 15 minutes", async () => {
    const h = harness();
    let at = 0;
    for (let k = 0; k < 6; k += 1) {
      h.answers.push(error(429));
      await h.read();
      at = h.gate.waiting()!.until - T0;
      h.at(at);
    }
    h.answers.push(error(429));
    await h.read();
    expect(h.gate.waiting()!.until - (T0 + at)).toBe(15 * 60_000);
  });

  it("treats a permissions 403 as an ordinary error", async () => {
    const h = harness();
    h.answers.push(
      error(403, { remaining: 4000, reset: resetIn(600_000) }, "Resource not accessible"),
    );
    await h.read();
    expect(h.gate.waiting()).toBeNull();
  });

  it("keeps the reserve of the core window for the agents", async () => {
    const h = harness();
    h.answers.push({
      status: "ok",
      body: "{}",
      httpStatus: 200,
      rate: { remaining: 150, reset: resetIn(30 * 60_000), resource: "core" },
    });
    await h.read();
    expect(h.gate.waiting()).toEqual({
      until: (resetIn(30 * 60_000) + 1) * 1000,
      reason: "reserve",
    });
    await expect(h.read()).rejects.toThrow(/reserve/);
    const search = harness();
    search.answers.push({
      status: "ok",
      body: "{}",
      httpStatus: 200,
      rate: { remaining: 3, reset: resetIn(60_000), resource: "search" },
    });
    await search.read();
    expect(search.gate.waiting()).toBeNull();
  });

  it("caps a reset-derived wait at 61 minutes and ignores a past reset", async () => {
    const h = harness();
    h.answers.push(error(403, { remaining: 0, reset: resetIn(3 * 3600_000) }));
    await h.read();
    expect(h.gate.waiting()?.until).toBe(T0 + 61 * 60_000);
    const past = harness();
    past.answers.push(error(403, { remaining: 0, reset: resetIn(-60_000) }));
    await past.read();
    expect(past.gate.waiting()).toBeNull();
  });

  it("keeps the latest deadline of the rules that apply", async () => {
    const h = harness();
    h.answers.push(error(403, { remaining: 0, reset: resetIn(30 * 60_000), retryAfter: 60 }));
    await h.read();
    expect(h.gate.waiting()).toEqual({
      until: (resetIn(30 * 60_000) + 1) * 1000,
      reason: "primary",
    });
    const later = harness();
    later.answers.push(error(429, { remaining: 0, reset: resetIn(60_000), retryAfter: 600 }));
    await later.read();
    expect(later.gate.waiting()).toEqual({ until: T0 + 600_000, reason: "secondary" });
  });

  it("does not send a merge during a wait, and learns a wait from a merge answer", async () => {
    const h = harness();
    let merges = 0;
    const send = async () => {
      merges += 1;
      return {
        status: "answered" as const,
        httpStatus: 403,
        message: "API rate limit exceeded",
        rate: { remaining: 0, reset: resetIn(10 * 60_000) },
      };
    };
    expect(await h.gate.merge(send)).toMatchObject({ status: "answered" });
    expect(await h.gate.merge(send)).toEqual({ status: "refused", reason: "github_limit" });
    expect(merges).toBe(1);
    await expect(h.read()).rejects.toBeInstanceOf(GitHubWaiting);
    expect(h.sent).toHaveLength(0);
  });

  it("checks the wait after taking the request slot", async () => {
    const h = harness();
    h.answers.push(error(429, { retryAfter: 60 }));
    const first = h.read();
    const second = h.read();
    await first;
    await expect(second).rejects.toBeInstanceOf(GitHubWaiting);
    expect(h.sent).toHaveLength(1);
  });

  it("sends one request at a time", async () => {
    const h = harness();
    await Promise.all(Array.from({ length: 5 }, () => h.read()));
    expect(h.sent).toHaveLength(5);
    expect(h.maxInFlight()).toBe(1);
  });
});

describe("GitHubGate conditional reads", () => {
  it("answers a 304 with the cached body and sends the ETag", async () => {
    const h = harness();
    h.answers.push({ status: "ok", body: '{"number":1}', httpStatus: 200, etag: '"v1"' });
    expect(await h.read(pull)).toMatchObject({ body: '{"number":1}' });
    h.answers.push({ status: "not_modified", rate: { remaining: 4000 } });
    expect(await h.read(pull)).toEqual({ status: "ok", body: '{"number":1}', httpStatus: 304 });
    expect(
      h.sent.map((request) => ("ifNoneMatch" in request ? request.ifNoneMatch : null)),
    ).toEqual([null, '"v1"']);
    h.answers.push({ status: "ok", body: "{}", httpStatus: 200 });
    await h.read(commit);
    expect("ifNoneMatch" in h.sent[2]!).toBe(false);
  });

  it("refuses a 304 it has no body for", async () => {
    const h = harness();
    h.answers.push({ status: "not_modified" });
    expect(await h.read(pull)).toMatchObject({ status: "error" });
  });
});

describe("GitHubGate hourly share", () => {
  it("stops only bounded reads when the share is used, and a 304 is free", async () => {
    const h = harness();
    for (let i = 0; i < HOURLY_SHARE; i += 1) await h.read(commit, i % 2 === 0);
    await expect(h.read(commit, true)).rejects.toThrow(
      /share of this plugin is used up until 13:00/,
    );
    expect(await h.read(commit, false)).toMatchObject({ status: "ok" });
    h.at(60 * 60_000 + 1);
    expect(await h.read(commit, true)).toMatchObject({ status: "ok" });
  });

  it("does not count a 304 against the share", async () => {
    const h = harness();
    h.answers.push({ status: "ok", body: "{}", httpStatus: 200, etag: '"v"' });
    await h.read(pull, true);
    for (let i = 0; i < HOURLY_SHARE + 10; i += 1) {
      h.answers.push({ status: "not_modified" });
      await h.read(pull, true);
    }
    for (let i = 0; i < HOURLY_SHARE - 1; i += 1) await h.read(commit, true);
    await expect(h.read(commit, true)).rejects.toBeInstanceOf(GitHubWaiting);
  });
});
