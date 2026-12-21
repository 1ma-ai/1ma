import { once } from "node:events";
import { createServer } from "node:net";
import type * as nodemailer from "nodemailer";
import { expect, it, vi } from "vitest";
import { send } from "./connectors.js";

// Use the real SMTP transport, redirecting just its socket to this test's server.
let port: number;
vi.mock("nodemailer", async (importOriginal) => {
  const smtp = await importOriginal<typeof nodemailer>();
  return {
    createTransport: (options: object) =>
      smtp.createTransport({ ...options, host: "127.0.0.1", port }),
  };
});

it("refuses a server without STARTTLS before sending login or mail", async () => {
  const commands: string[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.write("220 smtp.example.org ready\r\n");
    socket.on("data", (chunk) => {
      const command = String(chunk).split(/\s/u)[0]!;
      commands.push(command);
      if (command === "EHLO") socket.write("250-smtp.example.org\r\n250 AUTH PLAIN LOGIN\r\n");
      else socket.end("502 not supported\r\n");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const local = server.address();
    if (!local || typeof local === "string") throw new Error();
    port = local.port;
    const from = "team@example.org";
    await expect(
      send(
        { kind: "email", from, to: "office@example.org", subject: "Report", body: "test" },
        {
          kind: "email",
          host: "smtp.example.org",
          from,
          user: "sender",
          password: "sentinel-password",
        },
      ),
    ).rejects.toThrow();
    expect(commands).toEqual(["EHLO", "STARTTLS"]);
  } finally {
    server.close();
    await once(server, "close");
  }
});
