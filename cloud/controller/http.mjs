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
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 10240) throw Error();
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (size > 1024 && input?.op !== "connector_add") throw Error();
      // The loopback fetch client times out after five silent minutes, even
      // with a longer abort deadline. Whitespace keeps one JSON response open.
      const heartbeat = [
        "promote",
        "update",
        "rollback",
        "rollout",
        "backup_now",
        "recover_data",
      ].includes(input?.op)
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
