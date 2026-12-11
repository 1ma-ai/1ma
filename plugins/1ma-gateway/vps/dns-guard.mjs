/** The CAA records that let only `account` get a certificate, through TLS-ALPN, and no wildcard. */
export const pinnedCaa = (account) => [
  `0 issue "letsencrypt.org; accounturi=${account}; validationmethods=tls-alpn-01"`,
  '0 issuewild ";"',
];

/**
 * Why the name must not go further yet, or null. While an A or AAAA record
 * already points the name somewhere, its CAA has to be exactly the one for
 * this server's ACME `account` (null: none yet): otherwise another account
 * could get a certificate for it while the new CAA spreads.
 */
export function addressGuard(rrsets, account) {
  const apex = rrsets.filter((rrset) => rrset.subname === "");
  const addresses = apex.filter((rrset) => rrset.type === "A" || rrset.type === "AAAA");
  if (addresses.length === 0) return null;
  const records = apex.find((rrset) => rrset.type === "CAA")?.records ?? [];
  const expected = account === null ? null : pinnedCaa(account);
  if (
    expected !== null &&
    records.length === expected.length &&
    expected.every((record) => records.includes(record))
  )
    return null;
  const types = addresses.map((rrset) => rrset.type).join(" and ");
  return `the name has ${types} records but its CAA does not pin this server's ACME account: remove them first`;
}
