import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

export function api(token, controller) {
  if (!token) throw Error("Missing controller token");
  const expected = Buffer.from("Bearer " + token);
  return createServer({ requestTimeout: 10000 }, async (req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    try {
      const auth = Buffer.from(req.headers.authorization ?? "");
      if (req.url !== "/v1" || auth.length !== expected.length || !timingSafeEqual(auth, expected))
        throw Error();
      if (req.method !== "POST" || req.headers["content-type"] !== "application/json")
        throw Error();
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) throw Error();
      }
      const input = JSON.parse(body);
      // The loopback fetch client times out after five silent minutes, even
      // with a longer abort deadline. Whitespace keeps one JSON response open.
      const heartbeat = ["update", "rollback", "rollout", "backup_now", "recover_data"].includes(
        input?.op,
      )
        ? setInterval(() => res.write(" "), 60000)
        : undefined;
      try {
        const result = await controller.request(input);
        res.end(JSON.stringify(result ?? {}));
      } finally {
        clearInterval(heartbeat);
      }
    } catch {
      if (!res.headersSent) res.writeHead(403);
      res.end("{}");
    }
  });
}
