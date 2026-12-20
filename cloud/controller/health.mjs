import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const token = readFileSync("token", "utf8").trim();
const deadline = AbortSignal.timeout(15000);
while (!deadline.aborted) {
  try {
    const response = await fetch("http://127.0.0.1:18442/v1", {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ op: "list" }),
      redirect: "error",
      signal: deadline,
    });
    if (response.ok && Array.isArray((await response.json()).companies)) process.exit(0);
    break;
  } catch {
    await sleep(250);
  }
}
process.exitCode = 1;
