import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { once } from "node:events";
import { api } from "./http.mjs";
import { operation } from "./controller.mjs";

test("the scoped bearer has no other methods, paths, enrollment or order controls", async (t) => {
  const server = api("scope", { request: operation });
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const send = (body, path = "/v1", token = "scope", method = "POST") =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: server.address().port,

          path,
          method,
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        },
        (r) => {
          r.resume();
          resolve(r.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(body));
    });
  assert.equal(await send({ op: "list" }), 200);
  for (const args of [
    [{ op: "approve" }],
    [{ op: "list" }, "/register"],
    [{ op: "list" }, "/v1", "wrong"],
    [{ op: "list" }, "/v1", "scope", "PUT"],
    [{ op: "list" }, "/v1?secret"],
    [{ op: "list", url: "x" }],
    ["x".repeat(3000)],
  ])
    assert.notEqual(await send(...args), 200);
});
