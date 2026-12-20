import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

assert.equal(process.env.GITHUB_ACTIONS, "true");
// Distinguish an installed SDK failure from one specific to the unit sandbox.
// Never forward child output, which can include a bot ID or an HTTP error.
const protections = [
  "NoNewPrivileges=true",
  "PrivateTmp=true",
  "ProtectSystem=strict",
  "ProtectHome=true",
  "RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
];
for (const properties of [[], protections]) {
  const result = spawnSync(
    "sudo",
    [
      "systemd-run",
      "--quiet",
      "--pipe",
      "--wait",
      "--collect",
      ...properties.map((value) => "--property=" + value),
      "/usr/bin/env",
      "-i",
      "HOME=/var/lib/1ma",
      "BB_DATA_DIR=/var/lib/1ma/data",
      "BB_SERVER_URL=http://127.0.0.1:38886",
      "PATH=/usr/bin:/bin",
      "/usr/bin/setpriv",
      "--reuid=cloud-service",
      "--regid=cloud-service",
      "--clear-groups",
      "/opt/company/service/bin/node",
      "/opt/company/service/cloud/health/polls.mjs",
    ],
    { encoding: "utf8", timeout: 10000, maxBuffer: 65536 },
  );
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
  let shape = "invalid";
  try {
    const rows = JSON.parse(result.stdout);
    if (Array.isArray(rows)) shape = rows.length === 1 ? "one" : "other";
  } catch {}
  console.log(
    "Poll reader",
    properties.length ? "restricted" : "plain",
    result.status,
    shape,
    tags.filter((tag) => result.stderr?.includes(tag)),
  );
}
