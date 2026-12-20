import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export function prepare(directory: string) {
  const ticket = randomBytes(16).toString("hex");
  const dir = join(directory, "token-forms");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, ticket);
  writeFileSync(path, "", { mode: 0o600, flag: "wx" });
  return { ticket, file: path + ".env" };
}

export function take(directory: string, ticket: string) {
  if (!/^[a-f0-9]{32}$/.test(ticket)) throw Error();
  const path = join(directory, "token-forms", ticket);
  const file = path + ".env";
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    unlinkSync(file);
    unlinkSync(path);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > 1024 || info.nlink !== 0) throw Error();
    const match = /^TELEGRAM_BOT_TOKEN=(['"])(\d{5,15}:[A-Za-z0-9_-]{30,64})\1(?:\r?\n)?$/u.exec(
      readFileSync(fd, "utf8"),
    );
    if (!match) throw Error();
    return match[2]!;
  } finally {
    closeSync(fd);
  }
}
