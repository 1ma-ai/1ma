import config from "./config.json" with { type: "json" };

// Drop groups first, UID last. setpriv --reuid needs to reactivate
// capabilities after changing UID to be able to change groups.
process.setuid(config.serviceUser);
if (
  process.getuid() === 0 ||
  process.getgid() === 0 ||
  process.getgroups().some((gid) => gid !== process.getgid())
)
  throw Error("Unexpected reader privileges");

const { BBSdk } = await import("bb-app");

const sdk = new BBSdk({ baseUrl: process.env.BB_SERVER_URL });
const polls = await sdk.plugins.callRpc({
  pluginId: "1ma-bots",
  method: "bots.v2.telegramHealth",
  input: {},
  outputSchema: { parse: (value) => value },
});
process.stdout.write(JSON.stringify(polls));
