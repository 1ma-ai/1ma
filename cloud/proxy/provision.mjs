import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { modelLimit } from "./gateway.mjs";

export function provision({ host, company, bot, policy }) {
  if (
    typeof host !== "string" ||
    !/^([a-f0-9]{32,64})\.([a-z0-9-]{1,63}\.)+[a-z]{2,63}$/u.test(host) ||
    typeof policy?.provider !== "string" ||
    !policy.provider.trim() ||
    policy.provider.length > 120 ||
    typeof company !== "string" ||
    !company.trim() ||
    company.length > 120 ||
    typeof bot !== "string" ||
    !/^\d+:[\w-]+$/u.test(bot)
  )
    throw Error("Invalid setup");
  const worker = {
    port: 18443,
    key: randomBytes(32).toString("hex"),
    model: "company",
    limit: modelLimit(policy),
  };
  return { worker, config: { host, company, bot, policy, worker } };
}

if (import.meta.main) {
  try {
    const { worker, config } = provision(JSON.parse(readFileSync(0, "utf8")));
    writeFileSync("/etc/1ma-proxy.json", JSON.stringify(config), { flag: "wx", mode: 0o600 });
    writeFileSync("/etc/1ma-setup", "SETUP_HOST=" + config.host + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    writeFileSync("/opt/1ma-worker/proxy.json", JSON.stringify(worker));
  } catch {
    console.error("Model provisioning failed");
    process.exitCode = 1;
  }
}
