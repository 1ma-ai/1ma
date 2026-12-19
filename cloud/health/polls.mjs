import { BBSdk } from "bb-app";

const sdk = new BBSdk({ baseUrl: process.env.BB_SERVER_URL });
const polls = await sdk.plugins.callRpc({
  pluginId: "1ma-bots",
  method: "bots.v2.telegramHealth",
  input: {},
  outputSchema: { parse: (value) => value },
});
process.stdout.write(JSON.stringify(polls));
