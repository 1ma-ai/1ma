// Loaded only in the isolated Actions network namespace. Telegram is a fake
// transport. Model traffic still crosses a real HTTPS connection.
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:https";

const base = "/var/lib/1ma-proxy/";
const fetchReal = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  if (url === "https://api.telegram.org/bot42:fixture/sendMessage") {
    appendFileSync(base + "sent", options.body + "\n");
    return Response.json({ ok: true });
  }
  return fetchReal(url, options);
};
const read = (name) => readFileSync("/opt/" + name);
createServer({ cert: read("cert.pem"), key: read("key.pem") }, async (req, res) => {
  let body = "";
  for await (const data of req) body += data;
  const input = JSON.parse(body);
  if (
    req.url !== "/v1/chat/completions" ||
    req.headers.authorization !== "Bearer fixture-vendor-never-disclose" ||
    input.model !== "fixture"
  ) {
    res.writeHead(401);
    res.end(req.headers.authorization);
    return;
  }
  appendFileSync(base + "calls", "call\n");
  const follow = body.includes("SECOND_TURN");
  const content = follow
    ? body.includes("FIRST_ANSWER")
      ? "RESUMED_ANSWER"
      : "NO_HISTORY"
    : "FIRST_ANSWER";
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      id: "chatcmpl-fixture",
      object: "chat.completion",
      model: "fixture",
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
    }),
  );
}).listen(18444, "127.0.0.1");
