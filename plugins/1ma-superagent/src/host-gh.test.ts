import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ghMergeOutput, hostContract } from "./host-contract.js";
import { ghMerge, ghRead } from "./host-gh.js";

const FAKE_GH = `
const { appendFileSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const dir = process.argv[2];
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(process.argv.slice(3)) + "\\n");
const answer = JSON.parse(readFileSync(join(dir, "answer.json"), "utf8"));
setTimeout(() => {
  process.stdout.write(answer.stdout ?? "");
  process.stderr.write(answer.stderr ?? "");
  process.exitCode = answer.exit ?? 0;
}, answer.delayMs ?? 0);
`;

const H = "b".repeat(40);
const signal = new AbortController().signal;
let dir: string;
let command: string[];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "superagent-gh-"));
  await writeFile(join(dir, "gh.cjs"), FAKE_GH);
  command = [process.execPath, join(dir, "gh.cjs"), dir];
});

afterEach(() => rm(dir, { recursive: true, force: true }));

function included(status: string, body: unknown): string {
  return `HTTP/2.0 ${status}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`;
}

async function answer(value: {
  stdout?: string;
  stderr?: string;
  exit?: number;
  delayMs?: number;
}): Promise<void> {
  await writeFile(join(dir, "answer.json"), JSON.stringify(value));
}

async function calls(): Promise<string[][]> {
  const text = await readFile(join(dir, "calls.jsonl"), "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as string[]);
}

const merge = (deadline = Date.now() + 60_000) => ({
  repo: "example/app",
  number: 7,
  head: H,
  deadline,
});

describe("ghMerge", () => {
  it("1a sends one PUT with the head and the merge method, nothing else", async () => {
    await answer({
      stdout: included("200 OK", {
        sha: "c".repeat(40),
        merged: true,
        message: "Pull Request successfully merged",
      }),
    });
    const result = await ghMerge(merge(), signal, { command });
    expect(result).toEqual({
      status: "answered",
      httpStatus: 200,
      message: "Pull Request successfully merged",
    });
    expect(ghMergeOutput.parse(result)).toEqual(result);
    expect(await calls()).toEqual([
      [
        "api",
        "--include",
        "--method",
        "PUT",
        "-H",
        "Accept: application/vnd.github+json",
        "/repos/example/app/pulls/7/merge",
        "-f",
        `sha=${H}`,
        "-f",
        "merge_method=merge",
      ],
    ]);
  });

  it.each([
    ["1b not mergeable", "405 Method Not Allowed", 405, "Pull Request is not mergeable"],
    [
      "1c head moved",
      "409 Conflict",
      409,
      "Head branch was modified. Review and try the merge again.",
    ],
    ["1g 422 rejected input", "422 Unprocessable Entity", 422, "Validation Failed"],
  ])("%s is returned as data with GitHub's message", async (_name, line, status, message) => {
    await answer({
      stdout: included(line, { message, documentation_url: "https://docs.github.com" }),
      stderr: `gh: ${message} (HTTP ${status})`,
      exit: 1,
    });
    expect(await ghMerge(merge(), signal, { command })).toEqual({
      status: "answered",
      httpStatus: status,
      message,
    });
    expect(await calls()).toHaveLength(1);
  });

  it("1g no answer: a timeout is data, sent once", async () => {
    await answer({ delayMs: 5_000 });
    const result = await ghMerge(merge(), signal, { command, timeoutMs: 300 });
    expect(result).toMatchObject({ status: "no_answer" });
    expect(result.status === "no_answer" && result.message).toMatch(/timed out/);
    expect(await calls()).toHaveLength(1);
  });

  it("1g no answer: a network error is data", async () => {
    await answer({ stderr: "error connecting to api.github.com\n", exit: 1 });
    const result = await ghMerge(merge(), signal, { command });
    expect(result).toMatchObject({ status: "no_answer" });
    expect(result.status === "no_answer" && result.message).toMatch(/error connecting/);
  });

  it("20 paused worker cannot send after its deadline", async () => {
    await answer({ stdout: included("200 OK", { merged: true, message: "merged" }) });
    expect(await ghMerge(merge(1_000), signal, { command, now: () => 1_000 })).toEqual({
      status: "refused",
      reason: "deadline",
    });
    expect(await calls()).toHaveLength(0);
  });

  it("is never repeated by the retry layer, and never bypasses rules", () => {
    expect("experimental_retryable" in hostContract.ghMerge).toBe(false);
    expect(hostContract.gh.experimental_retryable).toBe(true);
    expect(hostContract.ghMerge.input.safeParse({ ...merge(), bypass_rules: true }).success).toBe(
      false,
    );
    expect(hostContract.ghMerge.input.safeParse({ ...merge(), head: "main" }).success).toBe(false);
  });
});

describe("ghRead", () => {
  it("reads a compare answer cut to its status, one request", async () => {
    await answer({ stdout: included("200 OK", { status: "ahead" }) });
    expect(
      await ghRead({ op: "compare", repo: "example/app", base: "a".repeat(40), head: H }, signal, {
        command,
      }),
    ).toEqual({ status: "ok", body: '{"status":"ahead"}', httpStatus: 200 });
    const [args] = await calls();
    expect(args).toContain("GET");
    expect(args?.slice(-2)).toEqual(["--jq", "{status}"]);
    expect(await calls()).toHaveLength(1);
  });

  it("turns an HTTP error and a missing status line into errors", async () => {
    await answer({ stdout: included("404 Not Found", { message: "Not Found" }), exit: 1 });
    expect(
      await ghRead({ op: "commitPulls", repo: "example/app", sha: H }, signal, { command }),
    ).toMatchObject({ status: "error", httpStatus: 404 });
    await answer({ stderr: "error connecting to api.github.com\n", exit: 1 });
    expect(
      await ghRead({ op: "commit", repo: "example/app", sha: H }, signal, { command }),
    ).toMatchObject({ status: "error", httpStatus: undefined });
  });

  const headed = (status: string, headers: string, body: unknown) =>
    `HTTP/2.0 ${status}\r\n${headers}\r\n\r\n${JSON.stringify(body)}`;

  it("returns the ETag and the limit headers, dropping garbage", async () => {
    await answer({
      stdout: headed(
        "200 OK",
        'ETag: W/"abc"\r\nX-RateLimit-Remaining: 4999\r\nX-RateLimit-Reset: 1700000000\r\nX-RateLimit-Resource: core\r\nRetry-After: soon',
        { number: 1 },
      ),
    });
    expect(
      await ghRead({ op: "pull", repo: "example/app", number: 1 }, signal, { command }),
    ).toEqual({
      status: "ok",
      body: '{"number":1}',
      httpStatus: 200,
      etag: 'W/"abc"',
      rate: { remaining: 4999, reset: 1700000000, resource: "core" },
    });
    await answer({
      stdout: headed("200 OK", "ETag: unquoted\r\nX-RateLimit-Remaining: -1", { number: 1 }),
    });
    expect(
      await ghRead({ op: "pull", repo: "example/app", number: 1 }, signal, { command }),
    ).toEqual({ status: "ok", body: '{"number":1}', httpStatus: 200 });
  });

  it("sends If-None-Match and reports a 304 as not modified", async () => {
    await answer({
      stdout: 'HTTP/2.0 304 Not Modified\r\nETag: "abc"\r\nX-RateLimit-Remaining: 4000\r\n\r\n',
      exit: 1,
    });
    expect(
      await ghRead({ op: "pull", repo: "example/app", number: 1, ifNoneMatch: '"abc"' }, signal, {
        command,
      }),
    ).toEqual({ status: "not_modified", rate: { remaining: 4000 } });
    const [args] = await calls();
    expect(args).toEqual(expect.arrayContaining(["-H", 'If-None-Match: "abc"']));
    expect(
      await ghRead({ op: "pull", repo: "example/app", number: 1 }, signal, { command }),
    ).toMatchObject({ status: "error", httpStatus: 304 });
  });

  it("keeps GitHub's message and the limit headers of a refused read", async () => {
    await answer({
      stdout: headed("403 Forbidden", "Retry-After: 120", {
        message: "You have exceeded a secondary rate limit.",
      }),
      stderr: "gh: HTTP 403\n",
      exit: 1,
    });
    const result = await ghRead({ op: "pull", repo: "example/app", number: 1 }, signal, {
      command,
    });
    expect(result).toMatchObject({ status: "error", httpStatus: 403, rate: { retryAfter: 120 } });
    expect(result.status === "error" && result.message).toContain("secondary rate limit");
  });
});
