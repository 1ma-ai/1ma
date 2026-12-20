// A file the agent made, sent to the chat its turn came from (Telegram,
// Slack), or to the owner's direct messages for a task no chat is linked to.
// The agent names the path, 1ma checks it and uploads the bytes (OpenClaw's
// message tool with media, Hermes' deliverable mode).
import path from "node:path";
import { z } from "zod";
import { fileAgentText as text } from "../../strings.js";
import { BotsError } from "../errors.js";

export const FILE_TOOLS = ["bot_send_file"] as const;
export const FILES_PER_HOUR = 20;
export const CAPTION_MAX = 1000;
// What the host daemon reads at most: documents, and images other than SVG.
export const DOCUMENT_MAX = 25 * 1024 * 1024;
export const IMAGE_MAX = 10 * 1024 * 1024;

export type ChannelName = "telegram" | "slack";

export interface OutFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  caption: string | null;
}

// Where a channel would send the file of this task's current turn.
export type FileTarget =
  // The turn came from one conversation of this channel, still allowed.
  | { kind: "chat"; where: string; send(file: OutFile): Promise<void> }
  // The task answers a conversation of this channel, but this turn may not
  // send there; never sent anywhere else.
  | { kind: "refused" }
  // Connected, and neither the task nor this turn answers a conversation of
  // this channel.
  | { kind: "unlinked" }
  // Not connected.
  | { kind: "absent" };

export interface FileChannel {
  name: ChannelName;
  target(threadId: string, botId: string): Promise<FileTarget>;
  // The owner's direct messages, who that owner is, and the send that checks
  // again before uploading; null when not connected.
  toOwner(threadId: string, botId: string): Destination | null;
}

export interface Destination {
  where: string;
  send(file: OutFile): Promise<void>;
}

export interface FileFolder {
  hostId: string;
  root: string;
}

export interface SendFileHost {
  channels: readonly FileChannel[];
  requireBot(threadId: string): string;
  // Whether the current turn holds a message that came from a chat, through
  // any channel, even one disconnected since.
  chatTurn(threadId: string): Promise<boolean>;
  // Files sent this hour, kept apart from the channels a disconnect clears.
  filesThisHour(botId: string): number;
  noteFile(botId: string): void;
  // The task's working folder; null without one.
  folderOf(threadId: string, signal?: AbortSignal): Promise<FileFolder | null>;
  read(
    folder: FileFolder,
    file: string,
    signal?: AbortSignal,
  ): Promise<{ content: string; contentEncoding: "utf8" | "base64" }>;
}

const TYPES: Readonly<Record<string, string>> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".rtf": "application/rtf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".html": "text/html",
  ".json": "application/json",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
};

export const typeOf = (name: string) =>
  TYPES[path.posix.extname(name).toLowerCase()] ?? "application/octet-stream";

// Why the path is not sent, or null: absolute, as written, inside the working
// folder, no hidden part and no .env file. The daemon resolves links and
// refuses a real path outside the folder.
export function pathProblem(file: string, root: string): string | null {
  if (!path.posix.isAbsolute(file) || path.posix.normalize(file) !== file) return text.notAbsolute;
  const base = root.endsWith("/") ? root : `${root}/`;
  if (!file.startsWith(base)) return text.outside(root);
  const parts = file.slice(base.length).split("/");
  if (parts.some((part) => part === "" || part.startsWith(".")) || /\.env$/iu.test(file))
    return text.hidden;
  return null;
}

const refusedBy = (message: string) => new BotsError("forbidden", message);

export function sendFileTool(host: SendFileHost) {
  // The destination of this turn's file, decided as text replies decide it.
  const destination = async (
    threadId: string,
    botId: string,
    channel: ChannelName | undefined,
  ): Promise<Destination & { channel: FileChannel }> => {
    const targets = await Promise.all(
      host.channels.map(async (each) => ({ each, target: await each.target(threadId, botId) })),
    );
    if (targets.some(({ target }) => target.kind === "refused")) throw refusedBy(text.notThisTurn);
    const chats = targets.flatMap(({ each, target }) =>
      target.kind === "chat" ? [{ channel: each, where: target.where, send: target.send }] : [],
    );
    if (chats.length === 1) return chats[0]!;
    if (chats.length > 1) throw refusedBy(text.notThisTurn);
    // A chat turn whose link is gone (/new, a removal, a disconnect) goes to
    // no owner instead.
    if (await host.chatTurn(threadId)) throw refusedBy(text.notThisTurn);
    const connected = targets.flatMap(({ each, target }) => {
      const owner = target.kind === "unlinked" ? each.toOwner(threadId, botId) : null;
      return owner === null ? [] : [{ each, owner }];
    });
    const chosen =
      channel === undefined ? connected : connected.filter(({ each }) => each.name === channel);
    if (chosen.length === 0)
      throw new BotsError(
        "conflict",
        channel === undefined ? text.noChat : text.notConnected(channel),
      );
    if (chosen.length > 1) throw new BotsError("invalid", text.whichChannel);
    const { each: picked, owner } = chosen[0]!;
    return { channel: picked, where: `${picked.name}:${owner.where}`, send: owner.send };
  };

  return {
    name: "bot_send_file" as const,
    description: text.tool,
    parameters: z.object({
      path: z.string().trim().min(1).max(4096),
      caption: z.string().trim().min(1).max(CAPTION_MAX).optional(),
      channel: z.enum(["telegram", "slack"]).optional(),
    }),
    execute: async (
      input: { path: string; caption?: string | undefined; channel?: ChannelName | undefined },
      ctx: { threadId: string; signal?: AbortSignal },
    ): Promise<string> => {
      const botId = host.requireBot(ctx.threadId);
      const before = await destination(ctx.threadId, botId, input.channel);
      const overLimit = () => host.filesThisHour(botId) >= FILES_PER_HOUR;
      if (overLimit()) throw new BotsError("conflict", text.overLimit);
      const folder = await host.folderOf(ctx.threadId, ctx.signal);
      if (folder === null) throw new BotsError("conflict", text.noFolder);
      const problem = pathProblem(input.path, folder.root);
      if (problem !== null) throw refusedBy(problem);
      let read: Awaited<ReturnType<SendFileHost["read"]>>;
      try {
        read = await host.read(folder, input.path, ctx.signal);
      } catch (error) {
        throw new BotsError(
          "not_found",
          text.unreadable(error instanceof Error ? error.message : String(error)),
        );
      }
      const bytes = new Uint8Array(
        read.contentEncoding === "base64"
          ? Buffer.from(read.content, "base64")
          : Buffer.from(read.content, "utf8"),
      );
      const name = path.posix.basename(input.path);
      const mimeType = typeOf(name);
      const max =
        mimeType.startsWith("image/") && mimeType !== "image/svg+xml" ? IMAGE_MAX : DOCUMENT_MAX;
      if (bytes.byteLength > max) throw new BotsError("invalid", text.tooLarge(max));
      // Rechecked after the read: who may get it can change meanwhile.
      const after = await destination(ctx.threadId, botId, input.channel);
      if (after.where !== before.where || host.requireBot(ctx.threadId) !== botId)
        throw refusedBy(text.notThisTurn);
      // Counted with nothing awaited since the check: two calls at once take
      // one slot each.
      if (overLimit()) throw new BotsError("conflict", text.overLimit);
      host.noteFile(botId);
      await after.send({ name, mimeType, bytes, caption: input.caption ?? null });
      return JSON.stringify({ sent: true, name, bytes: bytes.byteLength, to: after.channel.name });
    },
  };
}
