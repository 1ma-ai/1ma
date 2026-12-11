import { readFileSync } from "node:fs";
import { z } from "zod";

const hostName = z
  .string()
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/u);
const address = z.union([hostName, z.ipv4(), z.ipv6()]);
const pem = z
  .string()
  .max(8192)
  .regex(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n?$/u);

// Written once by vps/connect.mjs into the plugin's folder (mode 0600). Every
// value lands in a generated config file, so each is held to a strict shape.
export const gatewayConfigSchema = z.strictObject({
  domain: hostName,
  server: z.strictObject({
    address,
    port: z.number().int().min(1).max(65535),
    name: hostName,
  }),
  token: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/u),
  caPem: pem,
  /** Another ACME directory and its root, for tests against Pebble; Let's Encrypt when absent. */
  acme: z
    .strictObject({
      directory: z
        .string()
        .max(512)
        .regex(/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?(\/[A-Za-z0-9._~-]*)*$/u),
      rootPem: pem,
    })
    .optional(),
});

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

export const CONFIG_FILE = "gateway.json";

/** The configuration, null when there is none yet; throws when the file is not valid. */
export function readConfig(path: string): GatewayConfig | null {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  return gatewayConfigSchema.parse(JSON.parse(text));
}
