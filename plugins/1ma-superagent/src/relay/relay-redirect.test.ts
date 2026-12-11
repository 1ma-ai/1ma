import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { MIGRATIONS } from "../schema.js";
import { fakeExecutor, snapshot } from "../test-helpers.js";
import { RelayCaller } from "./caller.js";

const servers: Server[] = [];

async function listen(handle: (path: string) => { status: number; location?: string }) {
  const seen: string[] = [];
  const server = createServer((request, response) => {
    seen.push(`${request.method} ${request.url}`);
    const answer = handle(request.url ?? "");
    response.statusCode = answer.status;
    if (answer.location) response.setHeader("location", answer.location);
    response.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

it("sends its token to no server the control redirects to", async () => {
  const other = await listen(() => ({ status: 200 }));
  const control = await listen((path) => ({ status: 307, location: `${other.url}${path}` }));
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const warnings: string[] = [];
  const caller = new RelayCaller({
    db,
    local: fakeExecutor("mac", { snapshot: async () => snapshot([]) }),
    thread: async () => ({ projectId: "p", providerId: "x" }),
    writeTicket: async () => {},
    fetch,
    now: Date.now,
    warn: (message) => warnings.push(message),
  });
  expect(
    await caller.exchange(
      { server: "mac", url: control.url, token: "t".repeat(40) },
      new AbortController().signal,
    ),
  ).toBe("failed");
  expect(control.seen).toEqual(["POST /api/v1/plugins/1ma-superagent/rpc/relay.v1.exchange"]);
  expect(other.seen).toEqual([]);
  expect(warnings).toEqual([expect.stringMatching(/could not be reached/)]);
});
