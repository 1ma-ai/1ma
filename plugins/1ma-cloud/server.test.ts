import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./server.js";

afterEach(() => vi.unstubAllGlobals());
it("only forwards typed calls and returns no controller credentials", async () => {
  const settings = { url: "http://127.0.0.1:18442", token: "scope" };
  const { bb, harness } = createFakePluginHost({ pluginId: "1ma-cloud", settings });
  const secrets = ["HOSTING_SENTINEL", "DNS_SENTINEL", "BACKUP_SENTINEL", "SSH_SENTINEL"];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body));
    const row = { company: "lipa", state: "active", cents: 899, size: "CX33", secrets };
    return Response.json(op === "list" ? [row] : row);
  });
  vi.stubGlobal("fetch", fetcher);
  plugin(bb);
  try {
    for (const op of ["list", "status", "create", "delete", "restore"]) {
      const args = op === "list" ? [] : ["lipa"];
      const result = await harness.behavior.callAgentTool(
        "cloud_" + op,
        op === "create"
          ? { company: "lipa", requestId: "request-lipa", cents: 899 }
          : args.length
            ? { company: "lipa" }
            : {},
      );
      const cli = await harness.behavior.runCli([
        op,
        ...args,
        ...(op === "create" ? ["request-lipa", "899"] : []),
      ]);
      expect(cli.exitCode).toBe(0);
      for (const output of [result, cli]) {
        expect(JSON.stringify(output)).toContain("lipa");
        expect(JSON.stringify(output)).not.toMatch(/SENTINEL|scope/);
      }
    }
    expect(await bb.storage.kv.list()).toEqual([]);
    for (const [url, init] of fetcher.mock.calls) {
      expect(String(url)).toBe("http://127.0.0.1:18442/v1");
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer scope");
      expect(String(init.body)).not.toMatch(/scope|SENTINEL/);
    }
    expect(JSON.stringify([settings, await bb.storage.kv.list()])).not.toContain("SENTINEL");
    expect(fetcher).toHaveBeenCalledTimes(10);
    expect((await harness.behavior.runCli(["approve", "lipa"])).exitCode).not.toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(10);
    fetcher.mockResolvedValueOnce(
      Response.json({
        company: "lipa",
        size: "CX33",
        cents: 899,
        state: "rejected",
        reason: "provider_refused",
      }),
    );
    const rejected = await harness.behavior.runCli(["create", "lipa", "request-lipa", "899"]);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toContain("provider refused");
    fetcher.mockRejectedValueOnce(Error(secrets.join(" ")));
    expect(JSON.stringify(await harness.behavior.callAgentTool("cloud_list", {}))).not.toContain(
      "SENTINEL",
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("routes the fleet commands and tools with typed arguments, stripping unexpected VM output", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const send = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json({
      company: "lipa",
      size: "CX33",
      state: "active",
      ok: true,
      op: JSON.parse(String(init.body)).op,
      pairCode: "pair 123456",
      token: "SENTINEL",
    }),
  );
  vi.stubGlobal("fetch", send);
  plugin(bb);
  try {
    for (const op of [
      "diagnostics",
      "restart",
      "pause",
      "resume",
      "restore_settings",
      "change_responsible",
      "access",
    ]) {
      const extra =
        op === "change_responsible"
          ? { phone: "+10000000000" }
          : op === "diagnostics"
            ? { lines: 4 }
            : {};
      const args = { company: "lipa", ...extra };
      const cli = await harness.behavior.runCli([
        op.replaceAll("_", "-"),
        "lipa",
        ...Object.values(extra).map(String),
      ]);
      expect(cli.exitCode).toBe(0);
      const tool = await harness.behavior.callAgentTool("cloud_" + op, args);
      expect(tool).toMatchObject({ isError: false });
      expect(JSON.stringify([cli, tool])).not.toContain("SENTINEL");
      expect(JSON.stringify([cli, tool]).includes("pair 123456")).toBe(op === "change_responsible");
      for (const [, init] of send.mock.calls.slice(-2))
        expect(JSON.parse(String(init.body))).toEqual({ op, ...args });
    }
    expect(send).toHaveBeenCalledTimes(14);
  } finally {
    await harness.lifecycle.dispose();
  }
});
