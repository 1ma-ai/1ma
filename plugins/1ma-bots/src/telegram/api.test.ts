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
