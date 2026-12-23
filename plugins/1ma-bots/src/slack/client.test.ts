import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SLACK_API_BASE, SlackApiError, slackApiBase, slackClient, type Fetch } from "./client.js";

// Shaped as Slack's own and as the end-to-end fake's (e2e/bots/slack.mjs).
const BASE = "http://127.0.0.1:4567/api/";
const E2E_BASE = "http://127.0.0.1:18432/api/";
const TOKEN = "xoxb-1-MARKERtoken";

interface Sent {
  url: string;
  headers: Record<string, string>;
  form: Record<string, string>;
}

function fakeFetch(answer: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    const headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
    );
    const body = init?.body;
    const form =
      typeof body === "string"
        ? Object.fromEntries(new URLSearchParams(body))
        : ({} as Record<string, string>);
    const each = { url: String(url), headers, form };
    sent.push(each);
    const response = await answer(each);
    return response as unknown as Awaited<ReturnType<Fetch>>;
  };
  return { fetch, sent };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("slackClient", () => {
  it("sends the refresh token as a form field and no Authorization header", async () => {
    const warnings: string[] = [];
    const { fetch, sent } = fakeFetch(() =>
      json({
        ok: true,
        token: "xoxe.xoxp-1-a",
        refresh_token: "xoxe-1-b",
        team_id: "T1",
        user_id: "U1",
      }),
    );
    const client = slackClient({ apiBase: BASE, warn: (line) => warnings.push(line), fetch });
    const answer = await client
      .api(null)
      .call("tooling.tokens.rotate", { refresh_token: "xoxe-1-MARKER" });
    expect(answer).toMatchObject({ team_id: "T1" });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`${BASE}tooling.tokens.rotate`);
    expect(sent[0]!.form.refresh_token).toBe("xoxe-1-MARKER");
    expect(sent[0]!.headers.authorization).toBeUndefined();
    expect(warnings.join("\n")).not.toContain("MARKER");
  });

  it("sends a token in the Authorization header alone", async () => {
    const { fetch, sent } = fakeFetch(() => json({ ok: true }));
    await slackClient({ apiBase: BASE, warn: () => {}, fetch })
      .api(TOKEN)
      .call("auth.test");
    expect(sent[0]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(sent[0]!.form)).not.toContain("MARKER");
  });

  it("names Slack's refusal without the tokens it quotes", async () => {
    const warnings: string[] = [];
    const { fetch } = fakeFetch(() =>
      json({ ok: false, error: "invalid_auth", response_metadata: { messages: [`bad ${TOKEN}`] } }),
    );
    const error = await slackClient({ apiBase: BASE, warn: (line) => warnings.push(line), fetch })
      .api(TOKEN)
      .call("chat.postMessage", { channel: "D1", text: "hi" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({
      method: "chat.postMessage",
      code: "invalid_auth",
      passing: false,
    });
    expect((error as SlackApiError).reason).toBe("invalid_auth bad [token]");
    expect(String(error)).not.toContain("MARKER");
    expect(warnings.join("\n")).not.toContain("MARKER");
  });

  it("calls an answer it cannot read passing, without the secrets in it", async () => {
    for (const body of [
      '{"ok":true,"app_id":"A1","credentials":{"client_secret":"MARKERsecret',
      "markersecret_bad_gateway",
      "abcdef0123456789abcdef0123456789",
      '["MARKER"]',
      '"MARKER"',
      '{"ok":false,"error":"MARKER secret text"}',
    ]) {
      const warnings: string[] = [];
      const { fetch } = fakeFetch(
        () => new Response(body, { headers: { "content-type": "application/json" } }),
      );
      const error = await slackClient({ apiBase: BASE, warn: (line) => warnings.push(line), fetch })
        .api(TOKEN)
        .call("apps.manifest.create", { manifest: "{}" })
        .catch((caught: unknown) => caught);
      expect(error, body).toBeInstanceOf(SlackApiError);
      expect((error as SlackApiError).passing, body).toBe(true);
      for (const shown of [String(error), (error as SlackApiError).reason, warnings.join("\n")]) {
        expect(shown).not.toMatch(/marker/iu);
        expect(shown).not.toContain("abcdef0123456789");
      }
    }
  });

  it("leaves a file upload's plain answer to the library", async () => {
    const { fetch, sent } = fakeFetch(({ url }) => {
      if (url.endsWith("files.getUploadURLExternal"))
        return json({ ok: true, upload_url: "https://files.slack.com/upload/v1/x", file_id: "F1" });
      if (url.startsWith("https://files.slack.com/"))
        return new Response("OK - 5", { headers: { "content-type": "text/plain" } });
      return json({ ok: true, files: [{ id: "F1" }] });
    });
    await slackClient({ apiBase: BASE, warn: () => {}, fetch })
      .api(TOKEN)
      .upload({ channel: "D1", name: "reply.md", content: "hello", comment: "A reply" });
    expect(sent.map((each) => each.url)).toEqual([
      `${BASE}files.getUploadURLExternal`,
      "https://files.slack.com/upload/v1/x",
      `${BASE}files.completeUploadExternal`,
    ]);
  });

  it("stops an upload before the request ahead of which it was called off", async () => {
    const { fetch, sent } = fakeFetch(() =>
      json({ ok: true, upload_url: "https://files.slack.com/upload/v1/x", file_id: "F1" }),
    );
    const off = new Error("called off");
    const error = await slackClient({ apiBase: BASE, warn: () => {}, fetch })
      .api(TOKEN)
      .upload({ channel: "C1", name: "reply.md", content: "hello", comment: null }, () => {
        if (sent.length === 1) throw off;
      })
      .catch((caught: unknown) => caught);
    expect(error).toBe(off);
    expect(sent.map((each) => each.url)).toEqual([`${BASE}files.getUploadURLExternal`]);
  });

  it("names no upload address when Slack's file host refuses without a retry time", async () => {
    const { fetch } = fakeFetch(({ url }) => {
      if (url.endsWith("files.getUploadURLExternal"))
        return json({
          ok: true,
          upload_url: "https://files.slack.com/upload/v1/MARKERslot",
          file_id: "F1",
        });
      return new Response("", { status: 429 });
    });
    const error = await slackClient({ apiBase: BASE, warn: () => {}, fetch })
      .api(TOKEN)
      .upload({ channel: "D1", name: "x.pdf", content: Uint8Array.from([1]), comment: null })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SlackApiError);
    expect((error as SlackApiError).reason).toContain("<address>");
    expect(String(error)).not.toContain("MARKER");
  });

  it("calls a failure to reach Slack passing, without the token", async () => {
    const { fetch } = fakeFetch(() => {
      throw new TypeError(`fetch failed with ${TOKEN}`);
    });
    const error = await slackClient({ apiBase: BASE, warn: () => {}, fetch })
      .api(TOKEN)
      .call("auth.test")
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: null, passing: true });
    expect(String(error)).not.toContain("MARKER");
  });

  it("takes only a loopback address for the tests' fake Slack", () => {
    const warnings: string[] = [];
    expect(slackApiBase(undefined, (line) => warnings.push(line))).toBe(SLACK_API_BASE);
    expect(slackApiBase(BASE, (line) => warnings.push(line))).toBe(BASE);
    expect(slackApiBase(E2E_BASE, (line) => warnings.push(line))).toBe(E2E_BASE);
    expect(slackApiBase("https://evil.example/api/", (line) => warnings.push(line))).toBe(
      SLACK_API_BASE,
    );
    expect(warnings).toHaveLength(1);
  });
});

// Slack's file host, as fetch answers it: one answer per address.
function fileHost(answers: Record<string, () => Response>) {
  const sent: { url: string; authorization: string | undefined; redirect: unknown }[] = [];
  const fetchFile: typeof globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: String(url),
      authorization: headers.get("authorization") ?? undefined,
      redirect: init?.redirect,
    });
    const answer = answers[String(url)];
    if (answer === undefined) throw new TypeError("fetch failed");
    return answer();
  };
  return { fetchFile, sent };
}

const FILE = "https://files.slack.com/files-pri/T1-F1/download/report.pdf";
const bytes = (count: number) => new Response(new Uint8Array(count), { status: 200 });
const download = (
  answers: Record<string, () => Response>,
  url = FILE,
  maxBytes = 10,
  apiBase = SLACK_API_BASE,
) => {
  const host = fileHost(answers);
  const client = slackClient({ apiBase, warn: () => {}, fetchFile: host.fetchFile });
  const result = client
    .api(TOKEN)
    .download(url, maxBytes)
    .catch((error: unknown) => error);
  return { result, sent: host.sent };
};

describe("slackClient's file download", () => {
  it("fetches a file from Slack's file host with the bot token, following no redirect itself", async () => {
    const { result, sent } = download({ [FILE]: () => bytes(4) });
    expect(await result).toEqual(new Uint8Array(4));
    expect(sent).toEqual([{ url: FILE, authorization: `Bearer ${TOKEN}`, redirect: "manual" }]);
  });

  it("sends the token to no host but Slack's, over https alone, and first to its file host", async () => {
    for (const url of [
      "https://slack.com/x",
      "https://files-edge.slack.com/x",
      "https://files.slack.com.evil.example/x",
      "http://files.slack.com/x",
      "https://user:pass@files.slack.com/x",
      "https://files.slack.com:8443/x",
      "https://example.com/x",
      `${E2E_BASE.replace("/api/", "")}/files/x`,
    ]) {
      const { result, sent } = download({ [url]: () => bytes(1) }, url);
      expect(await result).toMatchObject({ code: "file_host", passing: false });
      expect(sent).toEqual([]);
    }
  });

  it("follows a redirect that stays on Slack and stops at one that leaves it", async () => {
    const moved = "https://files-edge.slack.com/x";
    const { result, sent } = download({
      [FILE]: () => new Response(null, { status: 302, headers: { location: moved } }),
      [moved]: () => bytes(3),
    });
    expect(await result).toEqual(new Uint8Array(3));
    expect(sent.map((each) => each.url)).toEqual([FILE, moved]);
    const away = download({
      [FILE]: () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }),
      "https://evil.example/x": () => bytes(3),
    });
    expect(await away.result).toMatchObject({ code: "file_host", passing: false });
    expect(away.sent.map((each) => each.url)).toEqual([FILE]);
  });

  it("takes a sign-in page for a failure, not for the file", async () => {
    const { result } = download({
      [FILE]: () =>
        new Response("<html>Sign in</html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
    expect(await result).toMatchObject({ code: "html_answer", passing: false });
  });

  it("stops at the limit, by the size Slack names or by the bytes that come", async () => {
    const named = download({
      [FILE]: () => new Response(new Uint8Array(5), { headers: { "content-length": "11" } }),
    });
    expect(await named.result).toBe("too_large");
    const streamed = download({ [FILE]: () => bytes(11) });
    expect(await streamed.result).toBe("too_large");
  });

  it("leaves a busy or unreachable host to the retry and takes a refusal as lasting", async () => {
    for (const [status, passing] of [
      [429, true],
      [503, true],
      [404, false],
      [403, false],
    ] as const) {
      const { result } = download({ [FILE]: () => new Response("no", { status }) });
      const error = await result;
      expect(error).toBeInstanceOf(SlackApiError);
      expect(error).toMatchObject({ passing });
      expect(String(error)).not.toContain("MARKER");
    }
    const { result } = download({});
    expect(await result).toMatchObject({ code: null, passing: true });
  });

  it("takes the tests' fake Slack on loopback only when the API is there too", async () => {
    const local = `${E2E_BASE.replace("/api/", "")}/files/F1`;
    const { result, sent } = download({ [local]: () => bytes(2) }, local, 10, E2E_BASE);
    expect(await result).toEqual(new Uint8Array(2));
    expect(sent).toHaveLength(1);
    const other = download({ [local]: () => bytes(2) }, local, 10, BASE);
    expect(await other.result).toMatchObject({ code: "file_host" });
  });
});

describe("slackClient's Socket Mode connection", () => {
  let server: Server | null = null;
  // Every accepted connection, also one upgraded after its test ended: an HTTP
  // server keeps a half-closed socket open, and close() waits for it.
  const accepted = new Set<Socket>();
  afterEach(async () => {
    const closing = new Promise((resolve) => server?.close(resolve) ?? resolve(undefined));
    for (const socket of accepted) socket.destroy();
    accepted.clear();
    await closing;
    server = null;
  });

  // A WebSocket server that accepts the connection and never says hello.
  const silent = async () => {
    server = createServer();
    server.on("connection", (socket) => {
      accepted.add(socket);
      socket.once("close", () => accepted.delete(socket));
    });
    server.on("upgrade", (request, socket) => {
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64");
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket`;
  };

  it("tries to open once and leaves retrying to its caller", async () => {
    const { fetch, sent } = fakeFetch(() => {
      throw new TypeError("fetch failed");
    });
    const opening = slackClient({ apiBase: BASE, warn: () => {}, fetch }).socket(
      "xapp-1-MARKER",
      async () => {},
      new AbortController().signal,
    );
    await expect(opening).rejects.toMatchObject({ method: "apps.connections.open", code: null });
    expect(sent.map((each) => each.url)).toEqual([`${BASE}apps.connections.open`]);
  });

  it("stops opening when its signal ends, also before Slack said hello", async () => {
    const url = await silent();
    const { fetch } = fakeFetch(() => json({ ok: true, url }));
    const controller = new AbortController();
    const started = Date.now();
    const opening = slackClient({ apiBase: BASE, warn: () => {}, fetch }).socket(
      "xapp-1-MARKER",
      async () => {},
      controller.signal,
    );
    setTimeout(() => controller.abort(), 200);
    await expect(opening).rejects.toBeInstanceOf(SlackApiError);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it.each([1, 2, 4, 6, 8])(
    "stops opening when its signal ends %ims in, while the connection is still opening",
    async (delay) => {
      const url = await silent();
      const { fetch } = fakeFetch(() => json({ ok: true, url }));
      const controller = new AbortController();
      const opening = slackClient({ apiBase: BASE, warn: () => {}, fetch }).socket(
        "xapp-1-MARKER",
        async () => {},
        controller.signal,
      );
      setTimeout(() => controller.abort(), delay);
      await expect(opening).rejects.toBeInstanceOf(SlackApiError);
    },
  );
});
