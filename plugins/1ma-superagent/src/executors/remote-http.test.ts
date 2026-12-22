import { describe, expect, it } from "vitest";
import type { PagingLimits } from "./paging.js";
import { DefiniteSpawnFailure } from "../observation.js";
import { type Fetch, createRemoteHttpExecutor } from "./remote-http.js";

const limits: PagingLimits = {
  pageSize: 2,
  maxPages: 5,
  pageTimeoutMs: 1_000,
  totalTimeoutMs: 5_000,
};

function apiThread(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    projectId: "proj_app",
    environmentId: "env_app",
    title: null,
    titleFallback: `Chat ${id}`,
    providerId: "claude-code",
    status: "idle",
    visibility: "visible",
    parentThreadId: null,
    originPluginId: null,
    createdAt: 1,
    updatedAt: 5,
    runtime: { displayStatus: "idle" },
    queuedWork: "none",
    hasPendingInteraction: false,
    ...overrides,
  };
}

function fakeServer(routes: Record<string, () => Response | Promise<Response>>) {
  const requested: string[] = [];
  const fetch: Fetch = async (input) => {
    const url = new URL(input);
    const key = `${url.pathname}${url.search}`;
    requested.push(key);
    const route = routes[key] ?? routes[url.pathname];
    if (route === undefined) return new Response("not found", { status: 404 });
    return route();
  };
  return { fetch, requested };
}

const json = (body: unknown) => () => Response.json(body);

const projects = json([
  { id: "proj_app", gitRemoteUrl: "https://github.com/example/app.git", kind: "standard" },
]);
const environments = json([
  { id: "env_app", projectId: "proj_app", branchName: "feature/x", status: "ready" },
]);

async function outcomeOf(
  status: number,
  answer: (status: number) => Response = (code) =>
    Response.json({ code: "invalid_request", message: "refused" }, { status: code }),
) {
  const server = fakeServer({
    "/api/v1/threads": () => answer(status),
  });
  const executor = createRemoteHttpExecutor({
    serverId: "linux",
    baseUrl: "http://linux.test",
    fetch: server.fetch,
    limits,
  });
  return executor
    .spawn(
      {
        projectId: "proj_app",
        providerId: "claude-code",
        model: "m",
        prompt: "p",
        title: "t",
        label: { nonce: "lbl_x" },
      },
      new AbortController().signal,
    )
    .then(
      () => "bound",
      (error: unknown) => (error instanceof DefiniteSpawnFailure ? "failed" : "unknown"),
    );
}

describe("remote-http executor", () => {
  it("reads one chat's status from that chat's own route", async () => {
    const server = fakeServer({
      "/api/v1/threads/thr_late": json(apiThread("thr_late", { status: "active" })),
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: server.fetch,
      limits,
    });
    expect(await executor.threadStatus("thr_late", new AbortController().signal)).toBe("active");
    expect(server.requested).toEqual(["/api/v1/threads/thr_late"]);
  });

  it("pages through live chats and maps them", async () => {
    const server = fakeServer({
      "/api/v1/threads?archived=false&includeHidden=true&limit=2&offset=0": json([
        apiThread("thr_a"),
        apiThread("thr_b", { visibility: "hidden" }),
      ]),
      "/api/v1/threads?archived=false&includeHidden=true&limit=2&offset=2": json([
        apiThread("thr_c"),
      ]),
      "/api/v1/environments": environments,
      "/api/v1/projects": projects,
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test:38886/",
      fetch: server.fetch,
      limits,
      now: () => 42,
    });
    const result = await executor.snapshot(new AbortController().signal);
    expect(result.completeness).toBe("complete");
    expect(result.observedAt).toBe(42);
    expect(
      result.items.threads.map((thread) => [thread.threadId, thread.hidden, thread.title]),
    ).toEqual([
      ["thr_a", false, "Chat thr_a"],
      ["thr_b", true, "Chat thr_b"],
      ["thr_c", false, "Chat thr_c"],
    ]);
    expect(result.items.environments).toEqual([
      { environmentId: "env_app", projectId: "proj_app", branch: "feature/x" },
    ]);
  });

  it("fails instead of returning an empty list when the server is down", async () => {
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: async () => {
        throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
      },
      limits,
    });
    const result = await executor.snapshot(new AbortController().signal);
    expect(result.completeness).toBe("failed");
    expect(result.items.threads).toEqual([]);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("rejects a chat list of an unexpected shape", async () => {
    const server = fakeServer({
      "/api/v1/threads": json([{ ...apiThread("thr_a"), updatedAt: "yesterday" }]),
      "/api/v1/environments": environments,
      "/api/v1/projects": projects,
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: server.fetch,
      limits,
    });
    const result = await executor.snapshot(new AbortController().signal);
    expect(result.completeness).toBe("failed");
    expect(result.error).toMatch(/tasks: .*unexpected shape at 0\.updatedAt/);
  });

  it("is partial when chats are listed but environments are not", async () => {
    const server = fakeServer({
      "/api/v1/threads": json([apiThread("thr_a")]),
      "/api/v1/environments": () => new Response("boom", { status: 500 }),
      "/api/v1/projects": projects,
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: server.fetch,
      limits,
    });
    const result = await executor.snapshot(new AbortController().signal);
    expect(result.completeness).toBe("partial");
    expect(result.error).toContain("environments: GET /environments?limit=2&offset=0 answered 500");
  });
});

describe("remote-http task outcome", () => {
  it("cuts the executor's last message to 600 characters and keys it by the finished turn", async () => {
    const server = fakeServer({
      "/api/v1/threads/thr_t/interactions": json([]),
      "/api/v1/threads/thr_t/events?types=turn/completed&order=desc&limit=1": json([
        { id: "evt_9", data: { status: "completed" } },
      ]),
      "/api/v1/threads/thr_t/output": json({ output: "x".repeat(2_000) }),
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: server.fetch,
      limits,
    });
    const outcome = await executor.taskOutcome("thr_t", new AbortController().signal);
    expect(outcome?.kind).toBe("done");
    expect(outcome?.key).toBe("evt_9");
    expect(outcome?.text).toHaveLength(600);
  });

  it("reports a pending question before the last turn", async () => {
    const server = fakeServer({
      "/api/v1/threads/thr_t/interactions": json([{ id: "int_1", status: "pending" }]),
    });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: server.fetch,
      limits,
    });
    expect(await executor.taskOutcome("thr_t", new AbortController().signal)).toEqual({
      kind: "question",
      key: "int_1",
      text: null,
    });
  });
});

describe("remote-http time limits", () => {
  it("gives up on every request that does not answer in time, not only on list pages", async () => {
    const hanging: Fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: hanging,
      limits: { ...limits, pageTimeoutMs: 50 },
    });
    const signal = new AbortController().signal;
    await expect(executor.taskOutcome("thr_t", signal)).rejects.toBeDefined();
    await expect(executor.queuedWaits("thr_t", signal)).rejects.toBeDefined();
    await expect(executor.projectRemote("proj_x", signal)).rejects.toBeDefined();
    await expect(executor.clearQueueAndStop("thr_t", () => true, signal)).rejects.toBeDefined();
  });

  it("sends the asked reasoning level with a spawn request", async () => {
    const bodies: unknown[] = [];
    const executor = createRemoteHttpExecutor({
      serverId: "linux",
      baseUrl: "http://linux.test",
      fetch: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json({ id: "thr_new" });
      },
      limits,
    });
    const request = {
      projectId: "p",
      providerId: "claude-code",
      model: "m",
      prompt: "go",
      title: "t",
      label: { nonce: "lbl_x" },
    };
    const signal = new AbortController().signal;
    await executor.spawn({ ...request, reasoningLevel: "high" }, signal);
    await executor.spawn(request, signal);
    expect(bodies[0]).toMatchObject({ reasoningLevel: "high" });
    expect(bodies[1]).not.toHaveProperty("reasoningLevel");
  });

  it("treats every answer to a started spawn request as an unknown outcome", async () => {
    const statuses = [400, 401, 403, 404, 408, 409, 422, 425, 429, 500, 502];
    expect(await Promise.all(statuses.map((status) => outcomeOf(status)))).toEqual(
      statuses.map(() => "unknown"),
    );
  });

  it("never takes an error body as proof that no chat was created", async () => {
    const fromServer = (status: number) =>
      Response.json(
        { code: "project_not_found", message: "Project not found", retryable: false },
        { status },
      );
    const unauthorized = (status: number) =>
      Response.json({ code: "unauthorized", message: "Unauthorized" }, { status });
    const foreignJson = (status: number) =>
      Response.json({ code: "route_not_found", message: "No matching route" }, { status });
    const html = (status: number) =>
      new Response("<html><body><h1>404 Not Found</h1></body></html>", {
        status,
        headers: { "content-type": "text/html" },
      });
    expect(await outcomeOf(404, fromServer)).toBe("unknown");
    expect(await outcomeOf(401, unauthorized)).toBe("unknown");
    expect(await outcomeOf(404, foreignJson)).toBe("unknown");
    expect(await outcomeOf(404, html)).toBe("unknown");
  });
});
