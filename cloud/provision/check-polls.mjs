import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync } from "node:fs";

// Disposable Actions unit only. Journal fixed categories, never process output.
const original = child.execFileSync;
child.execFileSync = (file, args, options) => {
  if (file !== "/usr/bin/setpriv") return original(file, args, options);
  try {
    return original(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const tags = [
      "setpriv:",
      "ERR_MODULE_NOT_FOUND",
      "EACCES",
      "ENOENT",
      "EPERM",
      "EROFS",
      "EAFNOSUPPORT",
      "network error",
      "fetch failed",
      "BbHttpError",
      "401",
      "403",
      "404",
      "500",
      "ZodError",
      "TypeError",
      "SyntaxError",
      "RangeError",
      "ReferenceError",
      "Permission denied",
      "Operation not permitted",
      "local-access-token",
      "Bad Request",
      "unauthorized",
      "timed out",
    ];
    console.log(
      "PollTrace exit",
      error.status,
      tags.filter((t) => error.stderr?.includes(t)).join(","),
    );
    throw error;
  }
};
syncBuiltinESMExports();

process.on("exit", () => {
  const { checks } = JSON.parse(readFileSync("/var/lib/1ma-health/status.json"));
  const { code, reason } = checks.telegram;
  const tag = reason ?? code;
  if (
    [
      "timeout",
      "exit",
      "json",
      "row",
      "unavailable",
      "ok",
      "starting",
      "paused",
      "stale",
      "stopped",
      "network",
    ].includes(tag)
  )
    console.log("PollTrace status", tag);
});
