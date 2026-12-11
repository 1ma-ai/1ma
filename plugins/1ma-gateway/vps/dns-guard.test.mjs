import { describe, expect, it } from "vitest";
import { addressGuard, pinnedCaa } from "./dns-guard.mjs";

const ACCOUNT = "https://acme-v02.api.letsencrypt.org/acme/acct/123";
const OTHER = "https://acme-v02.api.letsencrypt.org/acme/acct/456";
const caa = (records) => ({ subname: "", type: "CAA", records });
const a = { subname: "", type: "A", records: ["192.0.2.1"] };
const aaaa = { subname: "", type: "AAAA", records: ["2001:db8::1"] };

describe("addressGuard", () => {
  it("lets a name without addresses go on, whatever its CAA, also before the account exists", () => {
    expect(addressGuard([], ACCOUNT)).toBeNull();
    expect(addressGuard([caa(pinnedCaa(OTHER))], null)).toBeNull();
    expect(
      addressGuard([{ subname: "www", type: "A", records: ["192.0.2.9"] }], ACCOUNT),
    ).toBeNull();
  });

  it("lets a rerun go on when the address is already behind this account's CAA", () => {
    expect(addressGuard([a, caa(pinnedCaa(ACCOUNT))], ACCOUNT)).toBeNull();
    expect(addressGuard([aaaa, caa(pinnedCaa(ACCOUNT).toReversed())], ACCOUNT)).toBeNull();
  });

  it("stops while an A or AAAA record exists without a CAA", () => {
    expect(addressGuard([a], ACCOUNT)).toMatch(/A records/);
    expect(addressGuard([aaaa], ACCOUNT)).toMatch(/AAAA records/);
    expect(addressGuard([a, aaaa], ACCOUNT)).toMatch(/A and AAAA records/);
  });

  it("stops when the CAA pins another account, or this server has none yet", () => {
    expect(addressGuard([a, caa(pinnedCaa(OTHER))], ACCOUNT)).not.toBeNull();
    expect(addressGuard([a, caa(pinnedCaa(ACCOUNT))], null)).not.toBeNull();
  });

  it("stops when the CAA allows more than the one account", () => {
    const [issue, wild] = pinnedCaa(ACCOUNT);
    for (const records of [
      ['0 issue "letsencrypt.org"', wild],
      [issue],
      [issue, wild, '0 issue "pki.goog"'],
      [issue.replace("tls-alpn-01", "http-01"), wild],
    ])
      expect(addressGuard([a, caa(records)], ACCOUNT)).not.toBeNull();
  });
});
