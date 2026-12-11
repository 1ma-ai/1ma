import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { readConfig } from "./config.js";

const VALID = {
  domain: "hooks.example.com",
  server: { address: "203.0.113.7", port: 7000, name: "frps.test" },
  token: "t".repeat(43),
  caPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
};

const write = (value: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), "gateway-")), "gateway.json");
  writeFileSync(path, JSON.stringify(value));
  return path;
};

it("reads a valid file and has nothing for a missing one", () => {
  expect(readConfig(write(VALID))).toEqual(VALID);
  expect(readConfig("/nonexistent/gateway.json")).toBeNull();
});

it("takes another ACME directory for tests", () => {
  const withAcme = {
    ...VALID,
    acme: { directory: "https://localhost:14000/dir", rootPem: VALID.caPem },
  };
  expect(readConfig(write(withAcme))).toEqual(withAcme);
});

it("refuses values that could break out of a generated config file", () => {
  for (const bad of [
    { ...VALID, domain: 'hooks.example.com"\n[[proxies]]' },
    { ...VALID, domain: "hooks.example.com {\n" },
    { ...VALID, token: `${"t".repeat(40)}"x` },
    { ...VALID, server: { ...VALID.server, name: "frps test" } },
    { ...VALID, caPem: `${VALID.caPem}extra` },
    { ...VALID, extra: true },
    { ...VALID, acme: { directory: "https://ca.test/dir\n}\nimport x", rootPem: VALID.caPem } },
    { ...VALID, acme: { directory: "http://ca.test/dir", rootPem: VALID.caPem } },
  ])
    expect(() => readConfig(write(bad))).toThrow();
});
