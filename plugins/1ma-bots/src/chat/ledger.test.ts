import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { fileAgentText as text } from "../../strings.js";
import { SlackStore } from "../slack/store.js";
import { MIGRATIONS } from "../store.js";
import { TelegramStore } from "../telegram/store.js";
import { CHAT_LEDGER_TABLES, ChatLedger } from "./ledger.js";
import { sendFileTool, type FileChannel, type OutFile } from "./send-file.js";

const NOW = 1_000_000;

describe("the chat record", () => {
  it("keeps chat messages given to tasks before it existed, past a disconnect", async () => {
    const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
    const db = bb.storage.database();
    const before = MIGRATIONS.indexOf(CHAT_LEDGER_TABLES);
    expect(before).toBeGreaterThan(0);
    bb.storage.migrate(db, MIGRATIONS.slice(0, before));
    // Queued before the upgrade: each channel recorded its message.
    db.prepare(
      "INSERT INTO telegram_inputs (bot_id, hash, conversation_key, created_at) VALUES (?, ?, ?, ?)",
    ).run("bot_a", "tg-hash", "dm:1", NOW);
    db.prepare(
      "INSERT INTO slack_inputs (bot_id, hash, conversation_key, created_at) VALUES (?, ?, ?, ?)",
    ).run("bot_b", "slack-hash", "T1:D1", NOW);
    bb.storage.migrate(db, [...MIGRATIONS]);
    new TelegramStore(db).forget("bot_a");
    new SlackStore(db).forget("bot_b");

    const ledger = new ChatLedger(db);
    expect(ledger.anyChatInput(["tg-hash"])).toBe(true);
    expect(ledger.anyChatInput(["slack-hash"])).toBe(true);
    expect(ledger.anyChatInput(["typed-in-1ma"])).toBe(false);

    const got: OutFile[] = [];
    const owner: FileChannel = {
      name: "slack",
      target: async () => ({ kind: "unlinked" }),
      toOwner: () => ({
        where: "owner:7",
        send: async (file) => {
          got.push(file);
        },
      }),
    };
    const gone: FileChannel = {
      name: "telegram",
      target: async () => ({ kind: "absent" }),
      toOwner: () => null,
    };
    const tool = sendFileTool({
      channels: [gone, owner],
      requireBot: () => "bot_a",
      chatTurn: async () => ledger.anyChatInput(["tg-hash"]),
      filesThisHour: (botId) => ledger.filesThisHour(botId, NOW),
      noteFile: (botId) => ledger.noteFile(botId, NOW),
      folderOf: async () => ({ hostId: "host_1", root: "/work" }),
      read: async () => ({ content: "offer", contentEncoding: "utf8" }),
    });
    const send = () =>
      tool.execute({ path: "/work/offer.pdf" }, { threadId: "thr_1" }).then(
        () => "sent",
        (error: unknown) => (error as Error).message,
      );
    expect(await send()).toBe(text.notThisTurn);
    expect(await send()).toBe(text.notThisTurn);
    expect(got).toEqual([]);
  });
});
