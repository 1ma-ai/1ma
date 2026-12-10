import { z } from "zod";

const SERVER_NAME = /^[a-z][a-z0-9-]{0,30}$/;

export const serverNameSchema = z.string().regex(SERVER_NAME);

export function isServerName(value: unknown): value is string {
  return typeof value === "string" && SERVER_NAME.test(value);
}
