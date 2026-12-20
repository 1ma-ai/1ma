import { DatabaseSync } from "node:sqlite";
import { bounded, Gateway } from "../proxy/gateway.mjs";
import { provision } from "../proxy/provision.mjs";

export const tokenFormat = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;

export function validateProfile({ zone, policy }) {
  if (
    typeof zone !== "string" ||
    zone.length > 220 ||
    !/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(zone) ||
    !policy ||
    typeof policy.endpoint !== "string" ||
    Object.keys(policy).length !== 7
  )
    throw Error("Invalid setup profile");
  const { worker } = provision({
    company: "profile",
    host: "0".repeat(32) + "." + zone,
    bot: "0:profile",
    policy,
  });
  const db = new DatabaseSync(":memory:");
  try {
    new Gateway(db, policy, worker.key);
  } finally {
    db.close();
  }
}

export async function addToken(db, token, send) {
  try {
    const response = await send("https://api.telegram.org/bot" + token + "/getMe", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error();
    const { ok, result } = await bounded(response.body, 32768);
    if (
      ok !== true ||
      result.is_bot !== true ||
      !Number.isSafeInteger(result.id) ||
      result.id !== Number(token.split(":")[0])
    )
      throw Error();
    db.prepare("INSERT INTO tokens(bot,token) VALUES(?,?)").run(result.id, token);
  } catch {
    throw Error("Cannot add Telegram bot");
  }
}
