import { isDeepStrictEqual } from "node:util";
import { writeFileSync, existsSync } from "node:fs";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./server.js";

function ownerHost({
  pluginId,
  settings,
}: {
  pluginId: string;
  settings: { url: string; token: string };
}) {
  return createFakePluginHost({
    pluginId,
    settings,
    sdk: {
      plugins: {
        async callRpc({ pluginId, method, input, outputSchema }) {
          expect(pluginId).toBe("1ma-bots");
          expect(method).toBe("bots.v1.forThread");
          if (isDeepStrictEqual(input, { threadId: "thr_fail" })) throw Error("SENTINEL");
          return outputSchema.parse(
            isDeepStrictEqual(input, { threadId: "thr_bot" }) ? { botId: "bot_a" } : null,
          );
        },
      },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());
it("accepts an optional IANA time zone on both create paths", async () => {
  const settings = { url: "http://127.0.0.1:18442", token: "scope" };
  const { bb, harness } = ownerHost({ pluginId: "1ma-cloud", settings });
  const bodies: unknown[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ company: "lipa", size: "CX33", state: "installing" });
  });
  plugin(bb);
  try {
    const order = { company: "lipa", requestId: "request-lipa", cents: 899, phone: "+10000000000" };
    const args = ["create", order.company, order.requestId, "899", order.phone];
    const timezone = "America/New_York";
    await harness.behavior.callAgentTool("cloud_create", { ...order, timezone });
    expect((await harness.behavior.runCli([...args, timezone])).exitCode).toBe(0);
    expect((await harness.behavior.runCli(args)).exitCode).toBe(0);
    for (const invalid of ["Europe/Unknown", "+02:00", ""])
      expect((await harness.behavior.runCli([...args, invalid])).exitCode).toBe(1);
    const create = { op: "create", ...order };
    expect(bodies).toEqual([{ ...create, timezone }, { ...create, timezone }, create]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
it("only forwards typed calls and returns no controller credentials", async () => {
  const settings = { url: "http://127.0.0.1:18442", token: "scope" };
  const { bb, harness } = ownerHost({ pluginId: "1ma-cloud", settings });
  const secrets = ["HOSTING_SENTINEL", "DNS_SENTINEL", "BACKUP_SENTINEL", "SSH_SENTINEL"];
  const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body));
    const row = { company: "lipa", state: "active", cents: 899, size: "CX33", secrets };
    return Response.json(op === "list" ? { companies: [row], freeTokens: 1 } : row);
  });
  vi.stubGlobal("fetch", fetcher);
  plugin(bb);
  try {
    for (const op of ["list", "status", "create", "delete", "restore"]) {
      const args = op === "list" ? [] : ["lipa"];
      const result = await harness.behavior.callAgentTool(
        "cloud_" + op,
        op === "create"
          ? { company: "lipa", requestId: "request-lipa", cents: 899, phone: "+10000000000" }
          : args.length
            ? { company: "lipa" }
            : {},
      );
      const cli = await harness.behavior.runCli([
        op,
        ...args,
        ...(op === "create" ? ["request-lipa", "899", "+10000000000"] : []),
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
    const rejected = await harness.behavior.runCli([
      "create",
      "lipa",
      "request-lipa",
      "899",
      "+10000000000",
    ]);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toContain("provider refused");
    expect(rejected.stderr).toContain("fresh request ID");
    expect(rejected.stderr).toContain("every few minutes");
    fetcher.mockRejectedValueOnce(Error(secrets.join(" ")));
    expect(JSON.stringify(await harness.behavior.callAgentTool("cloud_list", {}))).not.toContain(
      "SENTINEL",
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("routes the fleet commands and tools with typed arguments, stripping unexpected VM output", async () => {
  const { bb, harness } = ownerHost({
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
      "key_link",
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
    expect(send).toHaveBeenCalledTimes(16);
  } finally {
    await harness.lifecycle.dispose();
  }
});
it("takes a protected form once and never returns the token or vendor key", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const token = "123456789:BOT_SENTINEL_abcdefghijklmnopqrst";
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (body.op !== "add_token" || body.token !== token) throw Error(token);
    return Response.json({ freeTokens: 1, token, key: "VENDOR_SENTINEL" });
  });
  vi.stubGlobal("fetch", send);
  plugin(bb);
  try {
    const form = await harness.behavior.runCli(["token-prepare"]);
    expect(form.exitCode).toBe(0);
    const { ticket, file } = JSON.parse(form.stdout);
    expect(file.startsWith(bb.storage.experimental_directory() + "/")).toBe(true);
    writeFileSync(file, "TELEGRAM_BOT_TOKEN='" + token + "'\n", { mode: 0o600 });
    const result = await harness.behavior.callAgentTool("cloud_token_add", { ticket });
    expect(result).toMatchObject({ isError: false });
    expect(JSON.stringify(result)).toContain("freeTokens");
    expect(existsSync(file)).toBe(false);
    writeFileSync(file, "TELEGRAM_BOT_TOKEN='" + token + "'\n");
    const replay = await harness.behavior.runCli(["token-add", ticket]);
    expect(replay.exitCode).toBe(1);
    expect(existsSync(file)).toBe(false);
    const prepare = (await harness.behavior.callAgentTool("cloud_token_prepare", {})) as {
      content: { text: string }[];
    };
    const second = JSON.parse(prepare.content[0]!.text);
    writeFileSync(second.file, "TELEGRAM_BOT_TOKEN='invalid'\n");
    const malformed = await harness.behavior.runCli(["token-add", second.ticket]);
    expect(malformed.exitCode).toBe(1);
    expect(existsSync(second.file)).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      JSON.stringify([form, result, prepare, replay, malformed, harness.inspection.logEntries]),
    ).not.toContain("SENTINEL");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("cloud_status keeps the Telegram failure category and drops command output", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const ok = { code: "ok" };
  const telegram = { code: "unavailable", reason: "timeout", stderr: "SENTINEL" };
  vi.stubGlobal("fetch", async () =>
    Response.json({
      company: "lipa",
      size: "CX33",
      state: "active",
      health: {
        time: 1,
        overall: "red",
        lastRepair: null,
        checks: {
          telegram,
          server: ok,
          proxy: ok,
          disk: ok,
          memory: ok,
          key: ok,
          budget: ok,
          backup: ok,
        },
      },
    }),
  );
  plugin(bb);
  try {
    const status = await harness.behavior.callAgentTool("cloud_status", { company: "lipa" });
    expect(JSON.stringify(status)).toContain("timeout");
    expect(JSON.stringify(status)).not.toContain("SENTINEL");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("offers a fixed backup result, lists only snapshot IDs and times and recovers by ID or latest", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const id = "a".repeat(64),
    time = 1711111111;
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body));
    const result =
      op === "snapshots" ? { snapshots: [{ id, time, paths: ["PATH_SENTINEL"] }] } : { ok: true };
    return Response.json({
      company: "lipa",
      size: "CX33",
      state: "active",
      ...result,
      password: "PASSWORD_SENTINEL",
      username: "USER_SENTINEL",
    });
  });
  vi.stubGlobal("fetch", send);
  plugin(bb);
  try {
    for (const [op, snapshot] of [
      ["backup_now", undefined],
      ["snapshots", undefined],
      ["recover_data", undefined],
      ["recover_data", id],
    ] as const) {
      const args = { company: "lipa", ...(snapshot ? { snapshot } : {}) };
      const tool = await harness.behavior.callAgentTool("cloud_" + op, args);
      const cli = await harness.behavior.runCli([
        op.replaceAll("_", "-"),
        "lipa",
        ...(snapshot ? [snapshot] : []),
      ]);
      expect(cli.exitCode).toBe(0);
      expect(tool).toMatchObject({ isError: false });
      expect(JSON.stringify([tool, cli])).not.toContain("SENTINEL");
      expect(JSON.parse(cli.stdout)).toEqual(
        op === "snapshots" ? { snapshots: [{ id, time }] } : { ok: true },
      );
      for (const [, init] of send.mock.calls.slice(-2))
        expect(JSON.parse(String(init.body))).toEqual({ op, ...args });
    }
    expect((await harness.behavior.runCli(["recover-data", "lipa", "--target"])).exitCode).toBe(1);
    expect(send).toHaveBeenCalledTimes(8);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("update and rollback accept only a company and rollout returns bounded per-company outcomes", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const { op } = JSON.parse(String(init.body));
    const entry = {
      company: "lipa",
      result: op === "rollback" ? "rolled_back" : "updated",
      extra: "SENTINEL",
    };
    return Response.json(op === "rollout" ? { results: [entry] } : entry);
  });
  vi.stubGlobal("fetch", send);
  plugin(bb);
  try {
    for (const op of ["update", "rollback", "rollout"]) {
      const argv = op === "rollout" ? [op] : [op, "lipa"];
      const args = op === "rollout" ? {} : { company: "lipa" };
      const tool = await harness.behavior.callAgentTool("cloud_" + op, args);
      const cli = await harness.behavior.runCli(argv);
      expect(cli.exitCode).toBe(0);
      expect(tool).toMatchObject({ isError: false });
      expect(JSON.stringify([tool, cli])).not.toContain("SENTINEL");
      expect(cli.stdout).toContain(op === "rollback" ? "rolled_back" : "updated");
      expect((await harness.behavior.runCli([...argv, "arbitrary-release"])).exitCode).toBe(1);
      for (const [, init] of send.mock.calls.slice(-2))
        expect(JSON.parse(String(init.body))).toEqual({ op, ...args });
    }
    expect(send).toHaveBeenCalledTimes(6);
    send.mockResolvedValueOnce(Response.json({ company: "lipa", reason: "telegram_unavailable" }));
    const refusal = await harness.behavior.runCli(["update", "lipa"]);
    expect(refusal.exitCode).toBe(1);
    expect(refusal.stdout + refusal.stderr).toContain("telegram_unavailable");
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("restricts Bots threads on both paths and refuses when the lookup fails", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const send = vi.fn(async () =>
    Response.json({ company: "lipa", size: "CX33", state: "active", pairCode: "pair 123456" }),
  );
  vi.stubGlobal("fetch", send);
  plugin(bb);
  const { callAgentTool, runCli } = harness.behavior;
  const target = { company: "lipa" };
  try {
    for (const threadId of ["thr_bot", "thr_fail"]) {
      const ctx = { threadId };
      expect(await callAgentTool("cloud_delete", target, ctx)).toMatchObject({ isError: true });
      expect(
        await callAgentTool("cloud_change_responsible", { ...target, phone: "+10000000000" }, ctx),
      ).toMatchObject({ isError: true });
      expect((await runCli(["delete", "lipa"], ctx)).exitCode).toBe(1);
      expect((await runCli(["token-prepare"], ctx)).exitCode).toBe(1);
    }
    expect(send).not.toHaveBeenCalled();
    const status = await callAgentTool("cloud_status", target, { threadId: "thr_bot" });
    expect(status).toMatchObject({ isError: false });
    expect(JSON.stringify(status)).not.toContain("123456");
    expect(await callAgentTool("cloud_status", target, { threadId: "thr_fail" })).toMatchObject({
      isError: true,
    });
    expect(await callAgentTool("cloud_delete", target, { threadId: "thr_owner" })).toMatchObject({
      isError: false,
    });
    expect((await runCli(["delete", "lipa"], { threadId: "thr_owner" })).exitCode).toBe(0);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("promotes a run ID only from an owner thread and returns just its commit", async () => {
  const { bb, harness } = ownerHost({
    pluginId: "1ma-cloud",
    settings: { url: "http://127.0.0.1:18442", token: "scope" },
  });
  const release = "c".repeat(40);
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    expect(JSON.parse(String(init.body))).toEqual({ op: "promote", runId: "123" });
    return Response.json({ release, secret: "SENTINEL" });
  });
  vi.stubGlobal("fetch", send);
  plugin(bb);
  try {
    const cli = harness.behavior.runCli;
    expect((await cli(["promote", "123"], { threadId: "thr_bot" })).exitCode).toBe(1);
    expect((await cli(["promote", "--ref"])).exitCode).toBe(1);
    expect(JSON.parse((await cli(["promote", "123"], { threadId: "thr_owner" })).stdout)).toEqual({
      release,
    });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it.each(["email", "webhook"])(
  "takes a single-use %s form without returning its values",
  async (kind) => {
    const { bb, harness } = ownerHost({
      pluginId: "1ma-cloud",
      settings: { url: "http://127.0.0.1:18442", token: "scope" },
    });
    const company = "lipa";
    const content =
      kind === "email"
        ? "SMTP_HOST='mail.example'\nSMTP_FROM='team@example.com'\nSMTP_USER='sender'\nSMTP_PASSWORD='FORM_SENTINEL'\n"
        : "WEBHOOK_URL='https://sink.example/'\nWEBHOOK_TOKEN='FORM_SENTINEL'\n";
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body))).toEqual({
        op: "connector_add",
        company,
        kind,
        content,
      });
      return Response.json({ company, state: "active", size: "CX33", ok: true, content });
    });
    vi.stubGlobal("fetch", send);
    plugin(bb);
    const { runCli, callAgentTool } = harness.behavior;
    try {
      const form = await runCli(["connector-prepare"]);
      expect(form.exitCode).toBe(0);
      const { ticket, file } = JSON.parse(form.stdout);
      writeFileSync(file, content, { mode: 0o600 });
      const args = { company, kind, ticket };
      expect(
        await callAgentTool("cloud_connector_add", args, { threadId: "thr_bot" }),
      ).toMatchObject({ isError: true });
      const result = await callAgentTool("cloud_connector_add", args, { threadId: "thr_owner" });
      expect(result).toMatchObject({ isError: false });
      expect(existsSync(file)).toBe(false);
      writeFileSync(file, content);
      const replay = await runCli(["connector-add", company, kind, ticket]);
      expect(replay.exitCode).toBe(1);
      expect(existsSync(file)).toBe(false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(JSON.stringify([result, replay, harness.inspection.logEntries])).not.toContain(
        "SENTINEL",
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  },
);
