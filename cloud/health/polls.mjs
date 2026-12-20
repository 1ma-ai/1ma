import { lstatSync } from "node:fs";
import config from "./config.json" with { type: "json" };

export function homeOwner(home, stat = lstatSync) {
  const entry = stat(home);
  const { uid, gid } = entry;
  if (!entry.isDirectory() || !(uid > 0 && gid > 0)) throw Error("Unsafe service home");
  return { uid, gid };
}

export function verifyReader({ uid, gid }, identity = process) {
  if (
    identity.getuid() !== uid ||
    identity.geteuid() !== uid ||
    identity.getgid() !== gid ||
    identity.getegid() !== gid ||
    identity.getgroups().some((group) => group !== gid)
  )
    throw Error("Unexpected reader privileges");
}

if (import.meta.main) {
  verifyReader(homeOwner(config.home));
  const { BBSdk } = await import("bb-app");

  const sdk = new BBSdk({ baseUrl: process.env.BB_SERVER_URL });
  const polls = await sdk.plugins.callRpc({
    pluginId: "1ma-bots",
    method: "bots.v2.telegramHealth",
    input: {},
    outputSchema: { parse: (value) => value },
  });
  process.stdout.write(JSON.stringify(polls));
}
