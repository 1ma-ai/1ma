import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Server, STUB_MODEL, STUB_PROVIDER, waitFor } from "../../e2e/lib/servers.mjs";
import { BOT_TOKEN, fakeTelegram, TELEGRAM_API_BASE } from "../../e2e/bots/telegram.mjs";

export const answered = (calls, id, text) =>
  calls.some(({ params }) => params.chat_id === id && params.text === text);

export async function smoke(release, home, launch, providerFile) {
  const telegram = fakeTelegram();
  process.env.E2E_TELEGRAM_API_BASE = TELEGRAM_API_BASE;
  await telegram.start();
  try {
    const { sdk, stop } = await launch("start", home, providerFile);
    try {
      const { plugins } = await sdk.plugins.list();
      const agentsOnly = plugins.filter(
        ({ id, enabled }) =>
          enabled &&
          (id === "bb--harness" ||
            (id.startsWith("provider-") && !["provider-retry", "provider-usage"].includes(id))),
      );
      assert.deepEqual(
        agentsOnly.map(({ id }) => id),
        ["provider-acp"],
      );
      const log = join(home, "agent.log");
      const server = new Server({ name: "company", root: home, port: 38886, packageDir: release });
      server.home = home;
      server.dataDir = join(home, "data");
      server.hostId = () =>
        sdk.hosts.list().then((hosts) => hosts.find((h) => h.status === "connected")?.id);
      const projectId = await server.createProject("Fixture", join(home, "repo"));
      const pluginId = "provider-acp";
      const { values } = await sdk.plugins.getSettings({ pluginId });
      const agents = JSON.parse(values.customAgents);
      assert.equal(agents[0].id, "opencode");
      agents.push({
        id: "stub",
        displayName: "Stub",
        command: process.execPath,
        args: [join(import.meta.dirname, "../../e2e/lib/stub-acp-agent.mjs")],
        env: { E2E_STUB_LOG: log },
      });
      await sdk.plugins.updateSettings({
        pluginId,
        values: { customAgents: JSON.stringify(agents) },
      });
      const rpc = (method, input, key) =>
        sdk.plugins.callRpc({
          pluginId: "1ma-bots",
          method,
          input,
          outputSchema: {
            parse(value) {
              assert.equal(typeof value[key], "string");
              return value[key];
            },
          },
        });
      const model = { providerId: STUB_PROVIDER, model: STUB_MODEL };
      const botId = await rpc(
        "bots.v2.create",
        {
          name: "Courier",
          newChat: {
            projectId,
            execution: { ...model, reasoningLevel: "medium" },
            permissionMode: "accept-edits",
            workplace: "folder",
          },
        },
        "id",
      );
      const input = (text) => [{ type: "text", text, mentions: [] }];
      const threadId = await rpc(
        "bots.v1.startThread",
        {
          botId,
          request: {
            projectId,
            ...model,
            environment: { type: "project-default" },
            input: input("[stub:reply ready]"),
          },
        },
        "threadId",
      );
      let turn = 0;
      const idle = async () => {
        turn++;
        await waitFor("completed turn " + turn, 60000, async () => {
          const events = await sdk.threads.events.list({
            threadId,
            types: ["turn/completed"],
            limit: 100,
          });
          return events.length >= turn;
        });
        await sdk.threads.wait({ threadId, status: "idle", timeoutMs: 60000 });
      };
      await idle();
      const tool = async (name) => {
        await sdk.threads.send({
          threadId,
          mode: "auto",
          input: input("[stub:call " + name + " {}]"),
        });
        await idle();
        return readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
          .find((entry) => entry.kind === "tool" && entry.name === name)?.output;
      };
      const file = /"file":"([^"]+)"/u.exec(await tool("bot_telegram_connect"))?.[1];
      assert.ok(file, "Telegram setup file");
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, "TELEGRAM_BOT_TOKEN='" + BOT_TOKEN + "'\n", { mode: 0o600 });
      const code = /pair \d{6}/u.exec(await tool("bot_telegram_finish"))?.[0];
      assert.ok(code, "Telegram pairing code");
      const owner = { id: 5005, is_bot: false, first_name: "Owner", language_code: "en" };
      const reply = (text) =>
        waitFor("Telegram reply", 60000, () => answered(telegram.sent(), owner.id, text));
      telegram.send(owner, code);
      await reply('Done: you own the bot "Courier". Write your tasks here.');
      telegram.send(owner, "[stub:reply Report is ready]");
      await reply("Report is ready");
      console.log("Coworker answered through fake Telegram");
    } finally {
      await stop();
    }
  } finally {
    await telegram.stop();
  }
}
