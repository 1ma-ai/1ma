import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { createServer, isIPv4 } from "node:net";
import { options } from "./install.mjs";

export async function pinned(ssh, { ip, generation, hostKey }, run) {
  if (
    !isIPv4(ip) ||
    !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey) ||
    !/^[a-f0-9]{32}$/.test(generation)
  )
    throw Error();
  const temp = mkdtempSync(join(tmpdir(), "company-"));
  try {
    const known = join(temp, "known_hosts");
    writeFileSync(known, ip + " " + hostKey + "\n");
    return await run([
      ...options,
      "-o",
      "UserKnownHostsFile=" + known,
      "-i",
      ssh,
      "cloud-operator@" + ip,
    ]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function execute(ssh, order, body) {
  return pinned(
    ssh,
    order,
    (args) =>
      new Promise((resolve, reject) => {
        const child = execFile(
          "ssh",
          [...args, "operate-" + order.generation],
          {
            timeout:
              body.op === "status"
                ? 20000
                : ["backup_now", "recover_data"].includes(body.op)
                  ? 12000000
                  : 300000,
            maxBuffer: 16384,
          },
          (err, stdout) => {
            if (err) return reject(err);
            try {
              resolve(JSON.parse(stdout));
            } catch {
              reject(Error());
            }
          },
        );
        child.stdin.on("error", reject);
        child.stdin.end(JSON.stringify(body));
      }),
  );
}

export async function forward(attach) {
  const sockets = new Set();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    attach(socket);
  });
  server.maxConnections = 16;
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const duration = 300000;
  const expiresAt = Date.now() + duration;
  const timer = setTimeout(close, duration);
  function close() {
    clearTimeout(timer);
    if (server.listening) server.close();
    for (const socket of sockets) socket.destroy();
  }
  try {
    const response = await fetch("http://127.0.0.1:" + port + "/api/v1/threads", {
      redirect: "error",
      headers: { connection: "close" },
      signal: AbortSignal.timeout(20000),
    });
    await response.body?.cancel();
    if (response.status !== 401) throw Error();
    return { port, expiresAt, close };
  } catch {
    close();
    throw Error();
  }
}

export function access(ssh, order) {
  return forward((socket) => {
    pinned(ssh, order, async (args) => {
      const child = spawn("ssh", [...args, "forward-" + order.generation], {
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 300000,
      });
      socket.on("close", () => child.kill());
      child.stdin.on("error", () => socket.destroy());
      socket.pipe(child.stdin);
      child.stdout.pipe(socket);
      await once(child, "close");
    }).catch(() => socket.destroy());
  });
}
