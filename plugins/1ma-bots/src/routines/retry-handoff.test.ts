import { describe, expect, it } from "vitest";
import { RETRY_DECISION_WAIT_MS, readRetryHandoff, type RetryHandoffApi } from "./retry-handoff.js";

const FAILED_AT = Date.parse("2026-12-08T10:00:00Z");

// provider-retry as 1ma-bots meets it: its plugin, its decision for the
// failed request, a retry it queued, and the turn requests in the task.
function api(world: {
  installed?: boolean;
  decision?: { requestId: string } | null;
  queuedRetry?: boolean;
  status?: "error" | "active" | "idle";
  retryOf?: string;
}) {
  const fake = {
    sdk: {
      threads: {
        get: async () => ({ status: world.status ?? "error", archivedAt: null, deletedAt: null }),
        queue: {
          list: async () =>
            world.queuedRetry ? [{ payload: { kind: "retry", reason: "subscription limit" } }] : [],
        },
        events: {
          list: async () => [
            {
              data: {
                requestId: world.retryOf ? "req_2" : "req_1",
                ...(world.retryOf && { retryOfRequestId: world.retryOf }),
              },
            },
          ],
        },
      },
      plugins: {
        experimental_discoverRpc: async () =>
          world.installed === false ? [] : [{ pluginId: "provider-retry" }],
        callRpc: async () => world.decision ?? null,
      },
    },
  };
  return fake as unknown as RetryHandoffApi;
}

const read = (world: Parameters<typeof api>[0], waited = 0) =>
  readRetryHandoff(api(world), { threadId: "thr_1", failedAt: FAILED_AT, now: FAILED_AT + waited });

describe("provider-retry's decision on a failed turn", () => {
  it("a retry it queued, after a subscription limit too, keeps the run waiting", async () => {
    expect(await read({ queuedRetry: true }, 3 * 60 * 60_000)).toMatchObject({
      kind: "stand-down",
    });
  });

  it("a retry already running keeps the run", async () => {
    expect(await read({ status: "active", retryOf: "req_1" })).toMatchObject({
      kind: "stand-down",
    });
  });

  it("no decision yet is waited for up to 60 seconds", async () => {
    expect(await read({}, RETRY_DECISION_WAIT_MS - 1)).toEqual({ kind: "wait" });
    expect(await read({}, RETRY_DECISION_WAIT_MS)).toEqual({ kind: "re-run" });
  });

  it("a decline for the failed request, or no provider-retry at all, means no retry comes", async () => {
    expect(await read({ decision: { requestId: "req_1" } })).toEqual({ kind: "re-run" });
    expect(await read({ installed: false })).toEqual({ kind: "re-run" });
  });
});
