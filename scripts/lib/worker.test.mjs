import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

test("the cloud worker only gets its own conversation's capabilities", () => {
  const result = spawnSync("python3", ["-I", "cloud/worker/test/policy.py"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
