// Slack as far as 1ma-bots uses it, on loopback: the Web API under /api/ (the
// bots server reaches it through E2E_SLACK_API_BASE), Socket Mode on a
// WebSocket of its own, and the gateway's Allow address under /s/ (through
// E2E_SLACK_ALLOW_BASE), which passes the browser on to the bots server as
// Caddy does. The plugin accepts both addresses only on loopback.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

export const SLACK_PORT = 18_432;
const ORIGIN = `http://127.0.0.1:${SLACK_PORT}`;
export const SLACK_API_BASE = `${ORIGIN}/api/`;
export const SLACK_ALLOW_BASE = `${ORIGIN}/s`;

// Every secret the fake hands out carries the marker, so a test can look for
// any of them in what the agent saw.
export const SECRET_MARKER = "E2EslackSecret";
export const REFRESH_TOKEN = `xoxe-1-${SECRET_MARKER}Refresh0`;
const CONFIG_TOKEN = `xoxe.xoxp-1-${SECRET_MARKER}Config`;
const APP_TOKEN = `xapp-1-A0E2E-${SECRET_MARKER}App`;
const BOT_TOKEN = `xoxb-1-${SECRET_MARKER}Bot`;
const CLIENT_SECRET = `${SECRET_MARKER}Client`;
const CODE = "e2e-oauth-code";
export const TEAM = { id: "T0E2E", name: "E2E Team" };
export const APP_ID = "A0E2E";
export const OWNER = "U0OWNER";
export const BOT_USER = "U0BOT";
export const DM = "D0OWNER";
// A colleague in the workspace and their DM with the bot.
export const PERSON = "U0EVE";
export const PERSON_DM = "D0EVE";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

// One server-to-client WebSocket frame: final, unmasked.
function frame(opcode, payload) {
  const length = payload.length;
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, length])
      : Buffer.from([0x80 | opcode, 126, length >> 8, length & 0xff]);
  return Buffer.concat([head, payload]);
}

// Client frames are masked and small here; one call takes the whole frames
// out of `buffer` and leaves the rest.
function readFrames(buffer, onFrame) {
  let offset = 0;
  for (;;) {
    if (buffer.length - offset < 2) break;
    const opcode = buffer[offset] & 0x0f;
    let length = buffer[offset + 1] & 0x7f;
    let at = offset + 2;
    if (length === 126) {
      if (buffer.length - at < 2) break;
      length = buffer.readUInt16BE(at);
      at += 2;
    } else if (length === 127) {
      if (buffer.length - at < 8) break;
      length = Number(buffer.readBigUInt64BE(at));
      at += 8;
    }
    if (buffer.length - at < 4 + length) break;
    const mask = buffer.subarray(at, at + 4);
    const payload = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
    onFrame(opcode, payload);
    offset = at + 4 + length;
  }
  return buffer.subarray(offset);
}

const bearer = (request) => /^Bearer (.+)$/u.exec(request.headers.authorization ?? "")?.[1];
const answer = (response, body) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

export function fakeSlack() {
  const calls = [];
  const pages = [];
  const sockets = [];
  const acks = new Map();
  let refresh = REFRESH_TOKEN;
  let rotations = 0;
  // Slack message IDs have six fractional digits. Messages in the same
  // millisecond still need distinct IDs, including replies from the bot.
  let lastMicros = 0;
  const timestamp = () => {
    lastMicros = Math.max(Date.now() * 1_000, lastMicros + 1);
    return (lastMicros / 1_000_000).toFixed(6);
  };
  let nextEnvelope = 1;
  let serverUrl = null;
  // Files people shared: what files.info tells of each, and its bytes under /files/.
  const files = new Map();
  const downloads = [];
  // Files the bot uploaded: the bytes posted to each upload address.
  const uploads = [];
  let nextUpload = 1;

  const methods = {
    "tooling.tokens.rotate": (params) => {
      if (params.refresh_token !== refresh) return { ok: false, error: "invalid_refresh_token" };
      rotations += 1;
      refresh = `xoxe-1-${SECRET_MARKER}Refresh${rotations}`;
      return {
        ok: true,
        token: CONFIG_TOKEN,
        refresh_token: refresh,
        team_id: TEAM.id,
        user_id: OWNER,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 43_200,
      };
    },
    "apps.manifest.create": (params, token) => {
      if (token !== CONFIG_TOKEN) return { ok: false, error: "invalid_auth" };
      const manifest = JSON.parse(params.manifest);
      if (manifest.settings?.socket_mode_enabled !== true)
        return { ok: false, error: "invalid_manifest" };
      return {
        ok: true,
        app_id: APP_ID,
        credentials: { client_id: "1.2", client_secret: CLIENT_SECRET },
        app_token: APP_TOKEN,
        oauth_authorize_url: `https://slack.com/oauth/v2/authorize?client_id=1.2&scope=${encodeURIComponent(manifest.oauth_config.scopes.bot.join(","))}`,
      };
    },
    "oauth.v2.access": (params) =>
      params.code === CODE && params.client_secret === CLIENT_SECRET
        ? {
            ok: true,
            access_token: BOT_TOKEN,
            bot_user_id: BOT_USER,
            app_id: APP_ID,
            team: TEAM,
            authed_user: { id: OWNER },
          }
        : { ok: false, error: "invalid_code" },
    "users.info": (params, token) =>
      token !== BOT_TOKEN
        ? { ok: false, error: "invalid_auth" }
        : params.user === OWNER
          ? {
              ok: true,
              user: {
                id: OWNER,
                name: "owner",
                real_name: "Owner",
                locale: "en-US",
                profile: { display_name: "Owner" },
              },
            }
          : params.user === PERSON
            ? {
                ok: true,
                user: {
                  id: PERSON,
                  name: "eve",
                  real_name: "Eve",
                  locale: "en-US",
                  profile: { display_name: "eve" },
                },
              }
            : { ok: false, error: "user_not_found" },
    "apps.connections.open": (_params, token) =>
      token === APP_TOKEN
        ? { ok: true, url: `ws://127.0.0.1:${SLACK_PORT}/socket` }
        : { ok: false, error: "invalid_auth" },
    "chat.postMessage": (params, token) =>
      token === BOT_TOKEN
        ? {
            ok: true,
            // As Slack does: a post to a user id lands in their DM with the bot.
            channel: { [OWNER]: DM, [PERSON]: PERSON_DM }[params.channel] ?? params.channel,
            ts: timestamp(),
          }
        : { ok: false, error: "invalid_auth" },
    "conversations.open": (_params, token) =>
      token === BOT_TOKEN
        ? { ok: true, channel: { id: DM } }
        : { ok: false, error: "invalid_auth" },
    "reactions.add": (_params, token) =>
      token === BOT_TOKEN ? { ok: true } : { ok: false, error: "invalid_auth" },
    "reactions.remove": (_params, token) =>
      token === BOT_TOKEN ? { ok: true } : { ok: false, error: "invalid_auth" },
    "auth.revoke": () => ({ ok: true, revoked: true }),
    "chat.update": (params, token) =>
      token === BOT_TOKEN
        ? { ok: true, channel: params.channel, ts: params.ts }
        : { ok: false, error: "invalid_auth" },
    "files.info": (params, token) => {
      if (token !== BOT_TOKEN) return { ok: false, error: "invalid_auth" };
      const file = files.get(params.file);
      if (file === undefined) return { ok: false, error: "file_not_found" };
      return {
        ok: true,
        file: {
          id: params.file,
          name: file.name,
          mimetype: file.mimetype,
          size: file.bytes.length,
          url_private: `${ORIGIN}/files/${params.file}/view`,
          url_private_download: `${ORIGIN}/files/${params.file}/download`,
        },
      };
    },
    "files.getUploadURLExternal": (_params, token) => {
      if (token !== BOT_TOKEN) return { ok: false, error: "invalid_auth" };
      const id = `F0UP${nextUpload++}`;
      return { ok: true, upload_url: `${ORIGIN}/upload/${id}`, file_id: id };
    },
    "files.completeUploadExternal": (params, token) =>
      token === BOT_TOKEN
        ? { ok: true, files: JSON.parse(params.files).map((file) => ({ id: file.id })) }
        : { ok: false, error: "invalid_auth" },
    "chat.postEphemeral": (_params, token) =>
      token === BOT_TOKEN
        ? { ok: true, message_ts: "1.000001" }
        : { ok: false, error: "invalid_auth" },
  };

  // The gateway's part: /s/<slk>?<query> goes on to the plugin's route with
  // the app's id in a header, and the page comes back as it is.
  const passOn = async (request, response, slkId, query) => {
    const forwarded = await fetch(`${serverUrl}/api/v1/plugins/1ma-bots/http/slack${query}`, {
      headers: {
        "x-1ma-slack": slkId,
        "accept-language": request.headers["accept-language"] ?? "",
      },
      redirect: "manual",
    });
    const body = await forwarded.text();
    if (!query.includes("probe=")) pages.push({ status: forwarded.status, body });
    response.writeHead(forwarded.status, {
      "content-type": forwarded.headers.get("content-type") ?? "text/plain",
    });
    response.end(body);
  };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", ORIGIN);
    const allow = /^\/s\/(slk_[0-9a-f]{16})$/u.exec(url.pathname);
    if (allow !== null && request.method === "GET") {
      await passOn(request, response, allow[1], url.search);
      return;
    }
    const download = /^\/files\/(F\w+)\/download$/u.exec(url.pathname);
    if (download !== null && request.method === "GET") {
      const token = bearer(request);
      downloads.push({ id: download[1], token });
      const file = files.get(download[1]);
      // As Slack does: without the bot token the file host answers with its sign-in page.
      if (token !== BOT_TOKEN || file === undefined) {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<html>Sign in</html>");
        return;
      }
      response.writeHead(200, {
        "content-type": file.mimetype,
        "content-length": String(file.bytes.length),
      });
      response.end(file.bytes);
      return;
    }
    const upload = /^\/upload\/(F\w+)$/u.exec(url.pathname);
    if (upload !== null && request.method === "POST") {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      // The library posts the file as one multipart field; keep its bytes.
      const type = request.headers["content-type"] ?? "";
      let bytes = body;
      if (type.startsWith("multipart/form-data")) {
        const form = await new Response(body, { headers: { "content-type": type } }).formData();
        const field = [...form.values()].find((value) => typeof value !== "string");
        bytes = field === undefined ? Buffer.alloc(0) : Buffer.from(await field.arrayBuffer());
      }
      uploads.push({ id: upload[1], bytes });
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`OK - ${bytes.length}`);
      return;
    }
    const method = /^\/api\/([\w.]+)$/u.exec(url.pathname)?.[1];
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const params = (request.headers["content-type"] ?? "").includes("application/json")
      ? JSON.parse(raw || "{}")
      : Object.fromEntries(new URLSearchParams(raw));
    if (method === undefined) {
      response.writeHead(404);
      response.end();
      return;
    }
    const token = bearer(request);
    const handle = methods[method];
    const result =
      handle === undefined ? { ok: false, error: "unknown_method" } : handle(params, token);
    calls.push({ method, params, result, at: Date.now() });
    answer(response, result);
  });

  server.on("upgrade", (request, socket) => {
    if (new URL(request.url ?? "/", ORIGIN).pathname !== "/socket") {
      socket.destroy();
      return;
    }
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}${WS_GUID}`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const entry = { socket, open: true };
    sockets.push(entry);
    const send = (opcode, payload) => {
      if (entry.open) socket.write(frame(opcode, payload));
    };
    entry.send = (message) => send(0x1, Buffer.from(JSON.stringify(message)));
    // Slack pings every few seconds; the client closes a connection it does
    // not hear from in 30.
    const pinger = setInterval(() => send(0x9, Buffer.from("ping")), 5_000);
    let pending = Buffer.alloc(0);
    const end = () => {
      entry.open = false;
      clearInterval(pinger);
    };
    socket.on("data", (data) => {
      pending = readFrames(Buffer.concat([pending, data]), (opcode, payload) => {
        if (opcode === 0x9) send(0xa, payload);
        else if (opcode === 0x8) {
          send(0x8, payload.subarray(0, 2));
          end();
          socket.end();
        } else if (opcode === 0x1) {
          const message = JSON.parse(payload.toString("utf8"));
          acks.get(message.envelope_id)?.();
        }
      });
    });
    socket.on("close", end);
    socket.on("error", end);
    entry.send({
      type: "hello",
      num_connections: 1,
      connection_info: { app_id: APP_ID },
      debug_info: { host: "e2e", approximate_connection_time: 3600 },
    });
  });

  // An envelope on the open connection; settles on its ack.
  const envelope = (type, payloadOf) => {
    const entry = sockets.findLast((each) => each.open);
    if (entry === undefined) throw new Error("no open Socket Mode connection");
    const id = `env-${nextEnvelope}`;
    nextEnvelope += 1;
    const acked = new Promise((resolve) => acks.set(id, resolve));
    entry.send({
      envelope_id: id,
      type,
      accepts_response_payload: false,
      retry_attempt: 0,
      retry_reason: "",
      payload: payloadOf(id),
    });
    return acked;
  };

  return {
    timestamp,
    start: (bbServerUrl) =>
      new Promise((resolve) => {
        serverUrl = bbServerUrl;
        server.listen(SLACK_PORT, "127.0.0.1", resolve);
      }),
    stop: () =>
      new Promise((resolve) => {
        for (const entry of sockets) entry.socket.destroy();
        server.close(() => resolve());
      }),
    calls: (method) => calls.filter((call) => method === undefined || call.method === method),
    pages: () => pages,
    // A file someone shared in Slack, for a message's `files` to name.
    share: (id, name, mimetype, bytes) => {
      files.set(id, { name, mimetype, bytes });
      return { id, name };
    },
    downloads: () => downloads,
    uploads: () => uploads,
    connected: () => sockets.some((entry) => entry.open),
    // The browser after Allow: Slack sends it to the redirect address with a code.
    allow: async (redirectUri, state) => {
      const target = new URL(redirectUri);
      target.searchParams.set("code", CODE);
      target.searchParams.set("state", state);
      const response = await fetch(target, { headers: { "accept-language": "en-US,en;q=0.9" } });
      return { status: response.status, body: await response.text() };
    },
    // An events_api delivery on the open connection; settles on its ack.
    deliver: (event) =>
      envelope("events_api", (id) => ({
        type: "event_callback",
        api_app_id: APP_ID,
        team_id: TEAM.id,
        event_id: `Ev${id}`,
        event_time: Math.floor(Date.now() / 1000),
        event,
      })),
    // A press of a button of the message `ts` in `channel`, as Slack sends it.
    press: (user, channel, ts, actionId) =>
      envelope("interactive", () => ({
        type: "block_actions",
        api_app_id: APP_ID,
        team: { id: TEAM.id },
        user: { id: user },
        container: { type: "message", channel_id: channel, message_ts: ts },
        channel: { id: channel },
        message: { ts },
        actions: [
          {
            type: "button",
            action_id: actionId,
            block_id: actionId.split(":").slice(0, 2).join(":"),
          },
        ],
      })),
  };
}
