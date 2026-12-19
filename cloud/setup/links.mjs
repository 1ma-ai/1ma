import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const lifetime = 1800;
export class Links {
  constructor(token, clock = () => Math.floor(Date.now() / 1000)) {
    this.secret = createHmac("sha256", "WebAppData").update(token).digest();
    this.clock = clock;
  }
  issue(user, language) {
    if (
      !Number.isSafeInteger(user) ||
      user < 1 ||
      !["en", "ru"].includes(language) ||
      this.active(this.link?.path)
    )
      throw Error("Cannot issue");
    const path = "/setup/" + randomBytes(32).toString("hex");
    this.link = { user, language, path, start: this.clock() };
    return path;
  }
  active(path) {
    const link = this.link;
    return (
      !!link &&
      path === link.path &&
      this.clock() >= link.start &&
      this.clock() < link.start + lifetime
    );
  }
  authorized(path, data) {
    if (!this.active(path) || typeof data !== "string") return false;
    const fields = new URLSearchParams(data);
    const hash = fields.get("hash");
    if (!/^[a-f0-9]{64}$/u.test(hash) || new Set(fields.keys()).size !== fields.size) return false;
    fields.delete("hash");
    fields.sort();
    const signed = Array.from(fields, ([k, v]) => k + "=" + v).join("\n");
    const expected = createHmac("sha256", this.secret).update(signed).digest();
    if (!timingSafeEqual(expected, Buffer.from(hash, "hex"))) return false;
    const at = Number(fields.get("auth_date"));
    if (!Number.isSafeInteger(at) || at < this.link.start || at > this.clock()) return false;
    try {
      return JSON.parse(fields.get("user")).id === this.link.user;
    } catch {
      return false;
    }
  }
  async submit(path, data, key, gateway) {
    if (!this.authorized(path, data) || this.link.busy) return "denied";
    const link = this.link;
    link.busy = true;
    try {
      if (!(await gateway.verify(key))) return "failed";
      if (!this.active(path)) return "denied";
      gateway.save(key);
      this.link = undefined;
      return "saved";
    } finally {
      link.busy = false;
    }
  }
}
