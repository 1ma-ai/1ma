import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { options } from "../provision/install.mjs";

const validId = (n) => Number.isSafeInteger(n) && n > 0;
const directory = (generation) => {
  if (!/^[a-f0-9]{32}$/.test(generation)) throw Error();
  return "company-" + generation;
};
async function erase({ username, server, hostKey, keyFile }, folder) {
  const temp = mkdtempSync(join(tmpdir(), "storage-"));
  try {
    const known = join(temp, "known_hosts");
    writeFileSync(known, "[" + server + "]:23 " + hostKey + "\n");
    await promisify(execFile)(
      "ssh",
      [
        ...options,
        "-o",
        "UserKnownHostsFile=" + known,
        "-p",
        "23",
        "-i",
        keyFile,
        username + "@" + server,
        "rm",
        "-rf",
        folder,
      ],
      { timeout: 120000, maxBuffer: 4096 },
    );
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export class StorageBox {
  constructor({ id, hostKey, hosting, keyFile = "./storage-key" }, call, removeDirectory = erase) {
    if (
      !validId(id) ||
      typeof hostKey !== "string" ||
      !/^ssh-ed25519 [A-Za-z0-9+/]{68}$/.test(hostKey) ||
      !hosting
    )
      throw Error();
    this.id = id;
    this.hostKey = hostKey;
    this.keyFile = keyFile;
    this.path = "/storage_boxes/" + id;
    this.removeDirectory = removeDirectory;
    this.call =
      call ??
      (async (path, body, method = body ? "POST" : "GET") => {
        const res = await fetch("https://api.hetzner.com/v1" + path, {
          method,
          headers: { authorization: "Bearer " + hosting, "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) throw Error("Storage request failed");
        return res.json();
      });
  }
  reserve() {
    return {
      box: this.id,
      hostKey: this.hostKey,
      password: randomBytes(24).toString("hex") + "Aa1!",
      resticPassword: randomBytes(32).toString("hex"),
    };
  }
  async wait(action) {
    for (let n = 0; n < 60; n++) {
      if (action.status === "success") return;
      if (action.status !== "running" || !validId(action.id)) throw Error();
      await sleep(1000);
      ({ action } = await this.call("/storage_boxes/actions/" + action.id));
    }
    throw Error("Storage action timed out");
  }
  async lookup({ generation, backup }) {
    if (backup.box !== this.id || backup.hostKey !== this.hostKey) throw Error();
    const name = directory(generation);
    const { subaccounts, meta } = await this.call(this.path + "/subaccounts?name=" + name);
    if (meta?.pagination?.next_page || subaccounts.length > 1) throw Error();
    const [account] = subaccounts;
    if (
      account &&
      (account.name !== name ||
        account.home_directory !== name ||
        !validId(account.id) ||
        (backup.id !== undefined && account.id !== backup.id))
    )
      throw Error();
    return account;
  }
  async create(order) {
    const name = directory(order.generation);
    if (await this.lookup(order)) throw Error();
    const { action, subaccount } = await this.call(this.path + "/subaccounts", {
      name,
      home_directory: name,
      password: order.backup.password,
      access_settings: {
        ssh_enabled: true,
        reachable_externally: true,
        readonly: false,
        samba_enabled: false,
        webdav_enabled: false,
      },
    });
    await this.wait(action);
    const { id, username, server } = await this.lookup(order);
    if (
      id !== subaccount.id ||
      !/^u[0-9]+-sub[0-9]+$/.test(username) ||
      server !== username + ".your-storagebox.de"
    )
      throw Error();
    return { ...order.backup, id, username, server };
  }
  async remove(order) {
    const account = await this.lookup(order);
    const folder = directory(order.generation);
    const { storage_box: box } = await this.call(this.path);
    if (
      box.id !== this.id ||
      !/^u[0-9]+$/.test(box.username) ||
      box.server !== box.username + ".your-storagebox.de"
    )
      throw Error();
    if (account) {
      const { action } = await this.call(
        this.path + "/subaccounts/" + account.id,
        undefined,
        "DELETE",
      );
      await this.wait(action);
    }
    await this.removeDirectory(
      { username: box.username, server: box.server, hostKey: this.hostKey, keyFile: this.keyFile },
      folder,
    );
  }
}
