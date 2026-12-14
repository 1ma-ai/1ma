import { describe, expect, it } from "vitest";
import { SLACK_API_BASE, SlackApiError, slackApiBase, slackClient, type Fetch } from "./client.js";

const BASE = "http://127.0.0.1:4567/";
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
    expect(slackApiBase("https://evil.example/api/", (line) => warnings.push(line))).toBe(
      SLACK_API_BASE,
    );
    expect(warnings).toHaveLength(1);
  });
});
