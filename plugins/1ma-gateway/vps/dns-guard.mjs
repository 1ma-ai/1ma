const ISSUE =
  /^0 issue "letsencrypt\.org; accounturi=https:\/\/acme-v02\.api\.letsencrypt\.org\/acme\/acct\/[0-9]+; validationmethods=tls-alpn-01"$/;

/**
 * Why the name must not go further yet, or null. While an A or AAAA record
 * already points the name somewhere, its CAA has to pin one ACME account and
 * forbid wildcards: otherwise any account could get a certificate for it
 * while the new CAA spreads.
 */
export function addressGuard(rrsets) {
  const apex = rrsets.filter((rrset) => rrset.subname === "");
  const addresses = apex.filter((rrset) => rrset.type === "A" || rrset.type === "AAAA");
  if (addresses.length === 0) return null;
  const records = apex.find((rrset) => rrset.type === "CAA")?.records ?? [];
  const issue = records.filter((record) => record.startsWith("0 issue "));
  const pinned =
    issue.length === 1 &&
    ISSUE.test(issue[0]) &&
    records.length === 2 &&
    records.includes('0 issuewild ";"');
  if (pinned) return null;
  const types = addresses.map((rrset) => rrset.type).join(" and ");
  return `the name has ${types} records but its CAA does not pin an ACME account: remove them first`;
}
