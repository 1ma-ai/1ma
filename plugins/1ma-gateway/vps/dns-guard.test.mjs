import { describe, expect, it } from "vitest";
import { addressGuard } from "./dns-guard.mjs";

const pinned = {
  subname: "",
  type: "CAA",
  records: [
    '0 issue "letsencrypt.org; accounturi=https://acme-v02.api.letsencrypt.org/acme/acct/123; validationmethods=tls-alpn-01"',
    '0 issuewild ";"',
  ],
};
const a = { subname: "", type: "A", records: ["192.0.2.1"] };
const aaaa = { subname: "", type: "AAAA", records: ["2001:db8::1"] };

describe("addressGuard", () => {
  it("lets a name without addresses go on, whatever its CAA", () => {
    expect(addressGuard([])).toBeNull();
    expect(addressGuard([{ subname: "www", type: "A", records: ["192.0.2.9"] }])).toBeNull();
  });

  it("lets a rerun go on when the address is already behind a pinned CAA", () => {
    expect(addressGuard([a, pinned])).toBeNull();
    expect(addressGuard([aaaa, pinned])).toBeNull();
  });

  it("stops while an A or AAAA record exists without a pinned CAA", () => {
    expect(addressGuard([a])).toMatch(/A records/);
    expect(addressGuard([aaaa])).toMatch(/AAAA records/);
    expect(addressGuard([a, aaaa])).toMatch(/A and AAAA records/);
  });

  it("stops when the CAA allows more than the one account", () => {
    const loose = (records) => [a, { subname: "", type: "CAA", records }];
    expect(addressGuard(loose(['0 issue "letsencrypt.org"', '0 issuewild ";"']))).not.toBeNull();
    expect(addressGuard(loose([pinned.records[0]]))).not.toBeNull();
    expect(addressGuard(loose([...pinned.records, '0 issue "pki.goog"']))).not.toBeNull();
    expect(
      addressGuard(loose([pinned.records[0].replace("tls-alpn-01", "http-01"), '0 issuewild ";"'])),
    ).not.toBeNull();
  });
});
