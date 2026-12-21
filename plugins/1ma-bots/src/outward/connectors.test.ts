import { describe, expect, it, vi } from "vitest";
import { email, webhook, send, configuration } from "./connectors.js";

const { sendMail, transport } = vi.hoisted(() => {
  const record = vi.fn(async () => ({ accepted: ["office@example.org"] }));
  return { sendMail: record, transport: vi.fn(() => ({ sendMail: record })) };
});
vi.mock("nodemailer", () => ({ createTransport: transport }));

describe("outward connectors", () => {
  it("uses only one TLS SMTP envelope recipient and a plain body", async () => {
    const action = {
      kind: "email" as const,
      to: "office@example.org",
      from: "team@example.org",
      subject: "Report",
      body: "<html>",
    };
    await send(action, {
      kind: "email",
      host: "smtp.example.org",
      from: action.from,
      user: "sender",
      password: "sentinel-password",
    });
    expect(transport).toHaveBeenCalledWith(
      expect.objectContaining({
        port: 587,
        secure: false,
        requireTLS: true,
        disableFileAccess: true,
        disableUrlAccess: true,
        auth: { user: "sender", pass: "sentinel-password" },
      }),
    );
    expect(sendMail).toHaveBeenCalledWith({
      from: action.from,
      to: action.to,
      subject: action.subject,
      text: action.body,
      envelope: { from: action.from, to: [action.to] },
    });
    const { to, subject, body } = action;
    for (const input of [
      { to: to + ",extra@example.org", subject, body },
      { to, subject: "a\r\nBcc: extra@example.org", body },
      { to, subject, body, attachments: [] },
      { to, subject, body: "a\u202eb" },
    ])
      expect(email.safeParse(input).success).toBe(false);
  });

  it("posts the exact JSON only to the configured HTTPS endpoint, without following a redirect", async () => {
    const url = "https://example.org/orders";
    const body = '{"order":42}';
    const fetch = vi.fn(
      async () =>
        new Response(null, { status: 307, headers: { location: "https://other.example.org" } }),
    );
    await expect(
      send(
        { kind: "webhook", url, body },
        { kind: "webhook", url, token: "sentinel-token" },
        fetch,
      ),
    ).rejects.toThrow();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({
        method: "POST",
        body,
        redirect: "error",
        headers: { "content-type": "application/json", authorization: "Bearer sentinel-token" },
      }),
    );
    expect(webhook.safeParse({ body, url }).success).toBe(false);
    expect(webhook.safeParse({ body: "bad" }).success).toBe(false);
    for (const endpoint of [
      "http://example.org",
      "https://user:pass@example.org",
      "https://example.org/?secret=token",
      "https://example.org/#token",
    ])
      expect(() =>
        configuration("webhook", `WEBHOOK_URL='${endpoint}'\nWEBHOOK_TOKEN='sentinel-token'`),
      ).toThrow();
  });
});
