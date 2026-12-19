import { spawn, execFile } from "node:child_process";
import { createReadStream, statSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { once } from "node:events";
import { isIPv4 } from "node:net";

async function* payload(gh, dir, company, generation) {
  for (const file of [
    gh,
    ...["attestation.json", "manifest.json", "company.tgz", "opencode"].map((f) => join(dir, f)),
  ]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(statSync(file).size);
    yield length;
    yield* createReadStream(file);
  }
  // Gate A. WP9 supplies the enrolled bot and policy over this private stream.
  const profile = Buffer.from(
    JSON.stringify({
      company,
      host: generation + ".setup.invalid",
      bot: "0:fixture",
      policy: {
        provider: "Example",
        endpoint: "https://model.invalid/v1/chat/completions",
        model: "fixture",
        context: 8192,
        input: 100,
        output: 300,
        limit: 1,
      },
    }),
  );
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

export async function install(
  { ssh, gh, releases },
  { ip, release, hostKey, company, generation },
) {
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
      pipeline(payload(gh, join(releases, release), company, generation), child.stdin),
      once(child, "close"),
    ]);
    if (code !== 0) throw Error("Install failed");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
