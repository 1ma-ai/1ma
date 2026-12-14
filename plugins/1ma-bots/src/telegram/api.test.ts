import { describe, expect, it } from "vitest";
import { TELEGRAM_API_BASE, TelegramApiError, telegramApi, telegramApiBase } from "./api.js";

const TOKEN = "123456789:AAHmarkerTokenValue_abcdefghijklmnopqrst";

const failing = (body: unknown, status: number) => async () =>
  new Response(JSON.stringify(body), { status });

describe("telegramApi", () => {
  it("never repeats the token from Telegram's answer or the failed request", async () => {
    const refused = telegramApi(
      TOKEN,
      failing(
        {
          ok: false,
          error_code: 429,
          description: `Too Many Requests for bot${TOKEN}`,
          parameters: { retry_after: 5 },
        },
        429,
      ),
    );
    const error = await refused.call("sendMessage").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TelegramApiError);
    expect(error).toMatchObject({ status: 429, retryAfterSeconds: 5 });
    expect(String(error)).toContain("[token]");
    expect(String(error)).not.toContain("AAHmarker");

    const offline = telegramApi(TOKEN, async (url) => {
      throw new TypeError(`fetch failed for ${url}`);
    });
    const network = await offline.call("getMe").catch((caught: unknown) => caught);
    expect(network).toMatchObject({ status: null });
    expect(JSON.stringify(network) + String(network)).not.toContain("AAHmarker");
    expect((network as Error).cause).toBeUndefined();
  });

  it("downloads a file up to its limit and never names the address, which holds the token", async () => {
    const urls: string[] = [];
    const serving = (body: BodyInit, init?: ResponseInit) =>
      telegramApi(
        TOKEN,
        async (url) => {
          urls.push(url);
          return new Response(body, init);
        },
        "http://telegram.test",
      );
    expect(await serving("hello").download("photos/a.jpg", 5)).toEqual(
      new TextEncoder().encode("hello"),
    );
    expect(urls).toEqual([`http://telegram.test/file/bot${TOKEN}/photos/a.jpg`]);
    const stream = (chunks: number) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let index = 0; index < chunks; index += 1) controller.enqueue(new Uint8Array(4));
          controller.close();
        },
      });
    const failures = [
      await serving(stream(2))
        .download("a", 7)
        .catch((caught: unknown) => caught),
      await serving("x".repeat(8), { headers: { "content-length": "8" } })
        .download("a", 7)
        .catch((caught: unknown) => caught),
    ];
    for (const failure of failures)
      expect(failure).toMatchObject({ status: 400, message: expect.stringContaining("too big") });
    const missing = await serving("no", { status: 404 })
      .download("a", 7)
      .catch((c: unknown) => c);
    expect(missing).toMatchObject({ status: 404 });
    const offline = await telegramApi(TOKEN, async (url) => {
      throw new TypeError(`fetch failed for ${url}`);
    })
      .download("a", 7)
      .catch((caught: unknown) => caught);
    expect(offline).toMatchObject({ status: null });
    for (const error of [...failures, missing, offline])
      expect(JSON.stringify(error) + String(error)).not.toContain("AAHmarker");
  });

  it("keeps the address out of an error that stopping a body too big raises", async () => {
    const refusing = (headers: HeadersInit) =>
      telegramApi(
        TOKEN,
        async (url) =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(4));
              },
              cancel() {
                throw new Error(`cancel failed for ${url}`);
              },
            }),
            { headers },
          ),
        "http://telegram.test",
      );
    const sized: HeadersInit[] = [{ "content-length": "8" }, {}];
    for (const headers of sized) {
      const error = await refusing(headers)
        .download("a", 7)
        .catch((caught: unknown) => caught);
      expect(error).toMatchObject({ status: 400, message: expect.stringContaining("too big") });
      expect(JSON.stringify(error) + String(error)).not.toContain("AAHmarker");
    }
  });

  it("returns the result of an accepted call", async () => {
    const api = telegramApi(
      TOKEN,
      async () => new Response(JSON.stringify({ ok: true, result: { id: 7 } })),
    );
    await expect(api.call("getMe")).resolves.toEqual({ id: 7 });
  });
});

describe("telegramApiBase", () => {
  it("takes only a loopback address from the end-to-end tests", () => {
    const warnings: string[] = [];
    const warn = (message: string) => warnings.push(message);
    expect(telegramApiBase(undefined, warn)).toBe(TELEGRAM_API_BASE);
    expect(telegramApiBase("http://127.0.0.1:18431", warn)).toBe("http://127.0.0.1:18431");
    for (const refused of [
      "https://evil.example",
      "http://127.0.0.1.evil.example:80",
      "http://127.0.0.1:80/path",
      "http://localhost:80",
    ])
      expect(telegramApiBase(refused, warn)).toBe(TELEGRAM_API_BASE);
    expect(warnings.length).toBe(4);
  });
});
