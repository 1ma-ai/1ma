import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { fileAgentText as text } from "../../strings.js";
import { BotsError } from "../errors.js";
import { HOUR_MS } from "../limits.js";
import { MIGRATIONS } from "../store.js";
import { ChatLedger } from "./ledger.js";
import {
  DOCUMENT_MAX,
  FILES_PER_HOUR,
  IMAGE_MAX,
  sendFileTool,
  type ChannelName,
  type FileChannel,
  type FileTarget,
  type OutFile,
} from "./send-file.js";

const ROOT = "/work/repo";
const STORAGE = "/home/dev/.1ma/thread-storage/thr_1";

interface Fake {
  target: FileTarget["kind"];
  where?: string;
  owner?: boolean;
  ownerWhere?: string;
  sent: OutFile[];
  toOwner: OutFile[];
}

function setup(
  channels: Partial<Record<ChannelName, Partial<Fake>>> = { telegram: { target: "chat" } },
) {
  const fakes = new Map<ChannelName, Fake>();
  const disk = new Map<string, { content: string; contentEncoding: "utf8" | "base64" }>();
  const reads: string[] = [];
  let duringRead = () => {};
  let bot = "bot_1";
  let chatTurn = false;
  let clock = 1_000_000;
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const ledger = new ChatLedger(db);
  const list: FileChannel[] = Object.entries(channels).map(([name, given]) => {
    const fake: Fake = { target: "chat", sent: [], toOwner: [], owner: true, ...given };
    fakes.set(name as ChannelName, fake);
    return {
      name: name as ChannelName,
      target: async () =>
        fake.target === "chat"
          ? {
              kind: "chat",
              where: fake.where ?? `${name}:chat`,
              send: async (file) => {
                fake.sent.push(file);
              },
            }
          : { kind: fake.target },
      toOwner: () =>
        fake.owner === true
          ? {
              where: fake.ownerWhere ?? "owner:1",
              send: async (file: OutFile) => {
                fake.toOwner.push(file);
              },
            }
          : null,
    } as FileChannel;
  });
  const tool = sendFileTool({
    channels: list,
    requireBot: () => bot,
    chatTurn: async () => chatTurn,
    filesThisHour: (botId) => ledger.filesThisHour(botId, clock),
    noteFile: (botId) => ledger.noteFile(botId, clock),
    folderOf: async () => ({ hostId: "host_1", root: ROOT }),
    read: async (_folder, file) => {
      reads.push(file);
      await Promise.resolve();
      duringRead();
      const found = disk.get(file);
      if (found === undefined) throw new Error(`ENOENT: ${file}`);
      return found;
    },
  });
  const run = (input: { path: string; caption?: string; channel?: ChannelName }) =>
    tool.execute(input, { threadId: "thr_1" });
  const refusal = async (input: Parameters<typeof run>[0]) => {
    const error = await run(input).then(
      () => null,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BotsError);
    return (error as BotsError).message;
  };
  const put = (file: string, bytes: Uint8Array) =>
    disk.set(file, { content: Buffer.from(bytes).toString("base64"), contentEncoding: "base64" });
  const sent = () => [...fakes.values()].flatMap((fake) => [...fake.sent, ...fake.toOwner]);
  return {
    fakes,
    reads,
    put,
    run,
    refusal,
    sent,
    onRead: (work: () => void) => (duringRead = work),
    reassign: (to: string) => (bot = to),
    fromChat: (yes: boolean) => (chatTurn = yes),
    sentBefore: (count: number) => {
      for (let each = 0; each < count; each += 1) ledger.noteFile(bot, clock);
    },
    later: (ms: number) => (clock += ms),
  };
}

const bytes = (length: number) => Uint8Array.from({ length }, (_, index) => index % 256);

describe("bot_send_file", () => {
  it("sends the exact bytes, name, type and caption to the chat of the turn", async () => {
    const t = setup();
    const content = Uint8Array.from([0, 255, 80, 75, 3, 4, 10, 13]);
    t.put(`${ROOT}/out/contract.docx`, content);
    const result = JSON.parse(await t.run({ path: `${ROOT}/out/contract.docx`, caption: "Done" }));
    expect(result).toEqual({ sent: true, name: "contract.docx", bytes: 8, to: "telegram" });
    const [file] = t.fakes.get("telegram")!.sent;
    expect([...file!.bytes]).toEqual([...content]);
    expect(file).toMatchObject({
      name: "contract.docx",
      caption: "Done",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });
  });

  it("refuses paths outside the working folder, not plain, hidden or .env, reading nothing", async () => {
    const t = setup();
    const paths: [string, string][] = [
      ["/etc/passwd", text.outside(ROOT)],
      [`${ROOT}-other/x.pdf`, text.outside(ROOT)],
      [`${ROOT}/../repo2/x.pdf`, text.notAbsolute],
      [`${ROOT}/a/./x.pdf`, text.notAbsolute],
      ["out/x.pdf", text.notAbsolute],
      [`${STORAGE}/integration-keys/k.env`, text.outside(ROOT)],
      [`${STORAGE}/telegram/b.env`, text.outside(ROOT)],
      [`${STORAGE}/slack/b.env`, text.outside(ROOT)],
      [`${ROOT}/a/.git/config`, text.hidden],
      [`${ROOT}/.env.local`, text.hidden],
      [`${ROOT}/conf/prod.env`, text.hidden],
      [`${ROOT}/conf/PROD.ENV`, text.hidden],
      [ROOT, text.outside(ROOT)],
    ];
    for (const [path, reason] of paths) expect(await t.refusal({ path })).toBe(reason);
    expect(t.reads).toEqual([]);
    expect(t.sent()).toEqual([]);
  });

  it("names a file that cannot be read and sends nothing", async () => {
    const t = setup();
    expect(await t.refusal({ path: `${ROOT}/missing.pdf` })).toBe(
      text.unreadable(`ENOENT: ${ROOT}/missing.pdf`),
    );
    // The daemon refuses a directory as it does a missing file.
    expect(await t.refusal({ path: `${ROOT}/out` })).toBe(text.unreadable(`ENOENT: ${ROOT}/out`));
    expect(t.sent()).toEqual([]);
  });

  it("sends documents and images exactly at their caps and refuses one byte more", async () => {
    const t = setup();
    t.put(`${ROOT}/a.pdf`, new Uint8Array(DOCUMENT_MAX));
    t.put(`${ROOT}/b.pdf`, new Uint8Array(DOCUMENT_MAX + 1));
    t.put(`${ROOT}/a.png`, new Uint8Array(IMAGE_MAX));
    t.put(`${ROOT}/b.png`, new Uint8Array(IMAGE_MAX + 1));
    t.put(`${ROOT}/c.svg`, new Uint8Array(IMAGE_MAX + 1));
    await t.run({ path: `${ROOT}/a.pdf` });
    await t.run({ path: `${ROOT}/a.png` });
    await t.run({ path: `${ROOT}/c.svg` });
    expect(await t.refusal({ path: `${ROOT}/b.pdf` })).toBe(text.tooLarge(DOCUMENT_MAX));
    expect(await t.refusal({ path: `${ROOT}/b.png` })).toBe(text.tooLarge(IMAGE_MAX));
    expect(t.sent().map((file) => file.name)).toEqual(["a.pdf", "a.png", "c.svg"]);
  });

  it("refuses a linked task's turn that is not from its chat, never sending elsewhere", async () => {
    const t = setup({ telegram: { target: "refused" }, slack: { target: "unlinked" } });
    t.put(`${ROOT}/x.pdf`, bytes(3));
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    expect(await t.refusal({ path: `${ROOT}/x.pdf`, channel: "slack" })).toBe(text.notThisTurn);
    expect(t.sent()).toEqual([]);
  });

  it("sends a chat turn whose link is gone to no owner, on either channel", async () => {
    const t = setup({ telegram: { target: "unlinked" }, slack: { target: "unlinked" } });
    t.put(`${ROOT}/x.pdf`, bytes(3));
    t.fromChat(true);
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    expect(await t.refusal({ path: `${ROOT}/x.pdf`, channel: "telegram" })).toBe(text.notThisTurn);
    expect(t.sent()).toEqual([]);
    t.fromChat(false);
    await t.run({ path: `${ROOT}/x.pdf`, channel: "telegram" });
    expect(t.fakes.get("telegram")!.toOwner).toHaveLength(1);
  });

  it("sends an unlinked task's file to the owner, asking which channel when both are connected", async () => {
    const one = setup({ telegram: { target: "unlinked" }, slack: { target: "absent" } });
    one.put(`${ROOT}/x.pdf`, bytes(3));
    await one.run({ path: `${ROOT}/x.pdf` });
    expect(one.fakes.get("telegram")!.toOwner.map((file) => file.name)).toEqual(["x.pdf"]);

    const both = setup({ telegram: { target: "unlinked" }, slack: { target: "unlinked" } });
    both.put(`${ROOT}/x.pdf`, bytes(3));
    expect(await both.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.whichChannel);
    await both.run({ path: `${ROOT}/x.pdf`, channel: "slack" });
    expect(both.fakes.get("slack")!.toOwner).toHaveLength(1);
    expect(both.fakes.get("telegram")!.toOwner).toHaveLength(0);

    const none = setup({ telegram: { target: "absent" } });
    expect(await none.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.noChat);
    const ownerless = setup({ slack: { target: "unlinked", owner: false } });
    ownerless.put(`${ROOT}/x.pdf`, bytes(3));
    expect(await ownerless.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.noChat);
    expect(await ownerless.refusal({ path: `${ROOT}/x.pdf`, channel: "slack" })).toBe(
      text.notConnected("slack"),
    );
  });

  it("does not ask for a channel that cannot reach the owner", async () => {
    for (const [ready, waiting] of [
      ["telegram", "slack"],
      ["slack", "telegram"],
    ] as const) {
      const t = setup({
        [ready]: { target: "unlinked" },
        [waiting]: { target: "unlinked", owner: false },
      });
      t.put(`${ROOT}/x.pdf`, bytes(3));
      expect(JSON.parse(await t.run({ path: `${ROOT}/x.pdf` })).to).toBe(ready);
      expect(t.fakes.get(ready)!.toOwner).toHaveLength(1);
    }
  });

  it("sends an unlinked task's file to nobody when its owner or bot changes during the read", async () => {
    const t = setup({ telegram: { target: "unlinked" } });
    t.put(`${ROOT}/x.pdf`, bytes(3));
    const fake = t.fakes.get("telegram")!;
    t.onRead(() => (fake.ownerWhere = "owner:2"));
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    t.onRead(() => t.reassign("bot_2"));
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    expect(t.sent()).toEqual([]);
  });

  it("sends nothing when the chat of the turn changes or goes during the read", async () => {
    const t = setup();
    t.put(`${ROOT}/x.pdf`, bytes(3));
    const fake = t.fakes.get("telegram")!;
    t.onRead(() => (fake.target = "refused"));
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    fake.target = "chat";
    t.onRead(() => (fake.where = "telegram:another"));
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.notThisTurn);
    expect(t.sent()).toEqual([]);
  });

  it("sends at most 20 files an hour across Telegram and Slack", async () => {
    const t = setup({ telegram: { target: "chat" }, slack: { target: "absent" } });
    t.put(`${ROOT}/x.pdf`, bytes(3));
    t.sentBefore(FILES_PER_HOUR - 1);
    await t.run({ path: `${ROOT}/x.pdf` });
    expect(await t.refusal({ path: `${ROOT}/x.pdf` })).toBe(text.overLimit);
    expect(t.sent()).toHaveLength(1);
    t.later(HOUR_MS);
    await t.run({ path: `${ROOT}/x.pdf` });
    expect(t.sent()).toHaveLength(2);
  });

  it("takes the last slot of the hour once when two sends run at once", async () => {
    const t = setup();
    t.put(`${ROOT}/x.pdf`, bytes(3));
    t.sentBefore(FILES_PER_HOUR - 1);
    const results = await Promise.allSettled([
      t.run({ path: `${ROOT}/x.pdf` }),
      t.run({ path: `${ROOT}/x.pdf` }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((result) => result.status === "rejected")).toMatchObject({
      reason: { message: text.overLimit },
    });
    expect(t.sent()).toHaveLength(1);
  });
});
