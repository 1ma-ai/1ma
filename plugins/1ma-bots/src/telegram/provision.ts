import { createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { packageText as text, outwardAgentText } from "../../strings.js";
import { BotsError } from "../errors.js";

export const PHONE_NAME = "TELEGRAM_OWNER_PHONE";
const target = z.strictObject({ botId: z.string().regex(/^bot_[0-9a-f]{16}$/u) });
const ticket = z.string().regex(/^[0-9a-f]{32}$/u);
export const provisionRpc = {
  "bots.v2.telegramHealth": {
    input: z.strictObject({}),
    output: z.array(
      z.strictObject({
        botId: target.shape.botId,
        state: z.enum(["starting", "polling", "stopped", "paused", "network"]),
        ageSeconds: z.number().int().nonnegative(),
      }),
    ),
  },
  "bots.v2.setIntake": {
    input: z.strictObject({ paused: z.boolean() }),
    output: z.strictObject({ paused: z.boolean() }),
  },
  "bots.v2.telegramReenroll": {
    input: target.extend({ ticket }),
    output: z.strictObject({ pairCode: z.string() }),
  },
  "bots.v2.telegramPrepare": { input: target, output: z.object({ file: z.string(), ticket }) },
  "bots.v2.telegramProvision": {
    input: target.extend({ ticket }),
    output: z.object({ username: z.string(), pairCode: z.string() }),
  },
  "bots.v2.telegramOwner": {
    input: target,
    output: z
      .strictObject({
        user: z.int().positive(),
        name: z.string(),
        language: z.enum(["en", "ru"]),
      })
      .nullable(),
  },
  "bots.v2.telegramCode": { input: target, output: z.object({ pairCode: z.string() }) },
} satisfies Record<string, PluginRpcMethodContract>;

// Telegram may omit the international '+' in a contact.
export function phoneHash(token: string, number: string) {
  const digits = number.trim().replace(/^\+/u, "");
  if (!/^[1-9]\d{6,14}$/u.test(digits)) return null;
  return createHmac("sha256", token).update(digits).digest("hex");
}

// Only the service can read the secure form. The controller supplies a ticket,
// never a caller-selected path or a credential in an RPC or command argument.
export function provisioningForms(
  directory: () => string,
  purpose: "telegram" | "connector" = "telegram",
) {
  const invalid = purpose === "telegram" ? text.invalidForm : outwardAgentText.invalidForm;
  const path = (botId: string, id: string) => {
    if (!target.safeParse({ botId }).success || !ticket.safeParse(id).success)
      throw new BotsError("invalid", invalid);
    const folder = join(directory(), `${purpose}-forms`);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return join(folder, `${botId}.${id}.env`);
  };
  return {
    prepare(botId: string) {
      const id = randomBytes(16).toString("hex");
      return { file: path(botId, id), ticket: id };
    },
    take(botId: string, id: string) {
      const file = path(botId, id);
      try {
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          unlinkSync(file);
          const info = fstatSync(fd);
          if (!info.isFile() || info.size > (purpose === "telegram" ? 1024 : 4096))
            throw new BotsError("invalid", invalid);
          return readFileSync(fd, "utf8");
        } finally {
          closeSync(fd);
        }
      } catch {
        throw new BotsError("invalid", invalid);
      }
    },
  };
}
