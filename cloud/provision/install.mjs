import { spawn, execFile } from "node:child_process";
import { createReadStream, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify, isDeepStrictEqual } from "node:util";
import { once } from "node:events";
import { isIPv4 } from "node:net";

async function* files(dir, gh) {
  for (const file of [
    ...(gh ? [gh] : []),
    ...["attestation.json", "manifest.json", "company.tgz", "opencode"].map((f) => join(dir, f)),
  ]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(statSync(file).size);
    yield length;
    yield* createReadStream(file);
  }
}
async function* payload(gh, dir, setup) {
  yield* files(dir, gh);
  const profile = Buffer.from(JSON.stringify(setup));
  const size = Buffer.alloc(4);
  size.writeUInt32BE(profile.length);
  yield size;
  yield profile;
}
const run = promisify(execFile);
export const options = [
  "-F",
  "/dev/null",
  "-T",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "GlobalKnownHostsFile=/dev/null",
  "-o",
  "IdentitiesOnly=yes",
  "-o",
  "BatchMode=yes",
  "-o",
  "ConnectTimeout=15",
];

export async function register(ssh, { ip, generation }) {
  if (!isIPv4(ip)) throw Error();
  const temp = mkdtempSync(join(tmpdir(), "company-"));
  try {
    const { stdout } = await run("ssh-keyscan", ["-T", "5", "-t", "ed25519", ip], {
      timeout: 10000,
      maxBuffer: 4096,
    });
    const key = stdout.trim().split(" ").slice(1).join(" ");
    if (!/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(key)) return null;
    const known = join(temp, "known_hosts");
    writeFileSync(known, ip + " " + key + "\n");
    const response = await run(
      "ssh",
      [
        ...options,
        "-o",
        "UserKnownHostsFile=" + known,
        "-i",
        ssh,
        "cloud-operator@" + ip,
        "register",
      ],
      { timeout: 15000, maxBuffer: 4096 },
    );
    return response.stdout.trim() === generation ? key : null;
  } catch {
    return null;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export async function install({ ssh, gh, releases }, order, setup) {
  const { ip, release, hostKey } = order;
  const dir = await promoted(releases, order);
  if (
    !isIPv4(ip) ||
    !/^[a-f0-9]{40}$/.test(release) ||
    !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey)
  )
    throw Error();
  const temp = mkdtempSync(join(tmpdir(), "company-"));
  try {
    const known = join(temp, "known_hosts");
    writeFileSync(known, ip + " " + hostKey + "\n");
    const child = spawn(
      "ssh",
      [
        ...options,
        "-o",
        "UserKnownHostsFile=" + known,
        "-i",
        ssh,
        "cloud-operator@" + ip,
        "install",
      ],
      { stdio: ["pipe", "ignore", "ignore"], timeout: 600000 },
    );
    const [, [code]] = await Promise.all([
      pipeline(payload(gh, dir, setup), child.stdin),
      once(child, "close"),
    ]);
    if (code !== 0) throw Error("Install failed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function pins({ release, serviceDigest, workerDigest }) {
  if (
    typeof release !== "string" ||
    !/^[a-f0-9]{40}$/.test(release) ||
    ![serviceDigest, workerDigest].every(
      (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value),
    )
  )
    throw Error();
  return { release, serviceDigest, workerDigest };
}

async function hashFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function promoted(store, expected) {
  const wanted = pins(expected);
  const dir = join(store, wanted.release);
  const read = async (name) => JSON.parse(await readFile(join(dir, name), "utf8"));
  const approval = await read("promotion.json");
  if (
    !isDeepStrictEqual(approval, wanted) ||
    (await read("manifest.json")).opencodeSha256 !== wanted.workerDigest ||
    (await hashFile(join(dir, "company.tgz"))) !== wanted.serviceDigest ||
    (await hashFile(join(dir, "opencode"))) !== wanted.workerDigest
  )
    throw Error();
  return dir;
}

export async function apply({ ssh, releases, current = releases }, order, target, op) {
  let dir;
  try {
    await promoted(current, order);
    dir = await promoted(releases, target);
  } catch {
    return { reason: "release_invalid" };
  }
  const { pinned } = await import("./transport.mjs");
  return pinned(ssh, order, async (args) => {
    const child = spawn("ssh", [...args, "apply-" + order.generation], {
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 24000000,
    });
    const header = JSON.stringify({ op, source: pins(order), target: pins(target) }) + "\n";
    async function* input() {
      yield Buffer.from(header);
      if (op === "update") yield* files(dir);
    }
    const output = async () => {
      let result = "";
      for await (const chunk of child.stdout) {
        result += chunk;
        if (result.length > 100) throw Error();
      }
      return result.trim();
    };
    const [, , result] = await Promise.all([
      pipeline(input(), child.stdin),
      once(child, "close").then(([code]) => {
        if (code !== 0) throw Error();
      }),
      output(),
    ]);
    if (result === (op === "update" ? "updated" : "rolled_back")) return { result };
    if (
      [
        "release_invalid",
        "turns_busy",
        "telegram_unavailable",
        "update_failed",
        "rollback_failed",
        "recovery_failed",
      ].includes(result)
    )
      return { reason: result };
    throw Error();
  });
}
