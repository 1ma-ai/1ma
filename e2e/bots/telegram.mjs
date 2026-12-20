// Telegram's Bot API as far as 1ma-bots uses it, on loopback: the bots server
// reaches it through E2E_TELEGRAM_API_BASE, which the plugin accepts only for
// a loopback address.
import { createServer } from "node:http";

// The mentions and the leading command Telegram marks in a text.
function entitiesOf(text) {
  const marks = [];
  const command = /^\/[A-Za-z0-9_]+(?:@[A-Za-z0-9_]+)?/u.exec(text);
  if (command !== null) marks.push({ type: "bot_command", offset: 0, length: command[0].length });
  for (const mention of text.matchAll(/(?<![A-Za-z0-9_/])@[A-Za-z0-9_]{5,32}/gu))
    marks.push({ type: "mention", offset: mention.index, length: mention[0].length });
  return marks;
}

export const TELEGRAM_PORT = 18_431;
export const TELEGRAM_API_BASE = `http://127.0.0.1:${TELEGRAM_PORT}`;
export const BOT_TOKEN = "424242424:E2EfakeTokenMarker_abcdefghijklmnopqr";
export const BOT_USER = {
  id: 424242424,
  is_bot: true,
  first_name: "Courier",
  username: "courier_e2e_bot",
};

export function fakeTelegram() {
  const calls = [];
  const updates = [];
  // The bytes of each file a message carries, by its file_id.
  const files = new Map();
  const waiting = new Set();
  let nextUpdate = 1;
  let nextMessage = 1;
  const wake = () => {
    for (const resolve of waiting) resolve();
    waiting.clear();
  };
  const reply = (response, result) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, result }));
  };
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    const download = /^\/file\/bot([^/]+)\/files\/([\w-]+)$/u.exec(request.url ?? "");
    if (download !== null) {
      calls.push({ method: "download", params: { fileId: download[2] }, at: Date.now() });
      const bytes = download[1] === BOT_TOKEN ? files.get(download[2]) : undefined;
      response.writeHead(bytes === undefined ? 404 : 200);
      response.end(bytes);
      return;
    }
    const match = /^\/bot([^/]+)\/(\w+)$/u.exec(request.url ?? "");
    if (match === null || match[1] !== BOT_TOKEN) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
      return;
    }
    const method = match[2];
    const json = (request.headers["content-type"] ?? "").startsWith("application/json");
    const params = json && body !== "" ? JSON.parse(body) : { multipart: body };
    // A multipart upload keeps its bytes as sent.
    calls.push({ method, params, ...(!json && { raw: Buffer.concat(chunks) }), at: Date.now() });
    if (method === "getMe") return reply(response, BOT_USER);
    if (method === "getFile") {
      const bytes = files.get(params.file_id);
      if (bytes === undefined) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request" }));
        return;
      }
      return reply(response, {
        file_id: params.file_id,
        file_size: bytes.length,
        file_path: `files/${params.file_id}`,
      });
    }
    if (method === "getUpdates") {
      const offset = params.offset ?? 0;
      const deadline = Date.now() + Math.min(params.timeout ?? 0, 5) * 1000;
      for (;;) {
        const ready = updates.filter((update) => update.update_id >= offset);
        if (ready.length > 0 || Date.now() >= deadline || request.destroyed)
          return reply(response, ready);
        await new Promise((resolve) => {
          waiting.add(resolve);
          setTimeout(resolve, 500);
        });
      }
    }
    if (method === "sendMessage" || method === "sendDocument") {
      const messageId = 10_000 + nextMessage++;
      calls.at(-1).messageId = messageId;
      return reply(response, { message_id: messageId });
    }
    return reply(response, true);
  });
  return {
    calls,
    start: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(TELEGRAM_PORT, "127.0.0.1", resolve);
      }),
    stop: () => {
      wake();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    // A direct message from `from` to the bot, as Telegram hands it out.
    send(from, text) {
      const update = {
        update_id: nextUpdate++,
        message: {
          message_id: nextMessage++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: from.id, type: "private" },
          from,
          text,
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    // A direct message from `from` carrying files: `extra` holds the photo,
    // document or voice fields and a caption; `content` the bytes by file_id.
    sendFiles(from, extra, content) {
      for (const [fileId, bytes] of Object.entries(content)) files.set(fileId, Buffer.from(bytes));
      const update = {
        update_id: nextUpdate++,
        message: {
          message_id: nextMessage++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: from.id, type: "private" },
          from,
          ...extra,
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    // The people `from` picked in Telegram's contact picker after /add.
    share(from, users) {
      const update = {
        update_id: nextUpdate++,
        message: {
          message_id: nextMessage++,
          date: Math.floor(Date.now() / 1000),
          chat: { id: from.id, type: "private" },
          from,
          users_shared: { request_id: 1, users },
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    // Telegram's notice that `from` added the bot to `chat` (or changed its status there).
    join(from, chat, status = "member") {
      const update = {
        update_id: nextUpdate++,
        my_chat_member: {
          chat,
          from,
          new_chat_member: { status },
          old_chat_member: { status: ["left", "kicked"].includes(status) ? "member" : "left" },
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    // A message from `from` in the group `chat`; `extra` adds a reply or a topic.
    sendIn(chat, from, text, extra = {}) {
      const update = {
        update_id: nextUpdate++,
        message: {
          message_id: nextMessage++,
          date: Math.floor(Date.now() / 1000),
          chat,
          from,
          text,
          entities: entitiesOf(text),
          ...extra,
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    // A press on an inline button of a message the bot sent to `from`.
    press(from, messageId, data) {
      const update = {
        update_id: nextUpdate++,
        callback_query: {
          id: `cb-${nextUpdate}`,
          from,
          message: { message_id: messageId, chat: { id: from.id, type: "private" } },
          data,
        },
      };
      updates.push(update);
      wake();
      return update;
    },
    sent: (method = "sendMessage") => calls.filter((call) => call.method === method),
  };
}
