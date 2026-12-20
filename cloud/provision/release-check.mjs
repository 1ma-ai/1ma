import { BBSdk } from "bb-app";
import { setTimeout as sleep } from "node:timers/promises";
if (!process.getuid() || process.getgroups().some((group) => group !== process.getgid()))
  throw Error();
const url = "http://127.0.0.1:38886";
const sdk = new BBSdk({ baseUrl: url });
const rpc = (method, input = {}) =>
  sdk.plugins.callRpc({
    pluginId: "1ma-bots",
    method: "bots.v2." + method,
    input,
    outputSchema: { parse: (value) => value },
  });
const intake = async (paused) => {
  if ((await rpc("setIntake", { paused })).paused !== paused) throw Error();
};
const state = async () => {
  const polls = await rpc("telegramHealth");
  if (polls.length !== 1) throw Error();
  return polls[0].state;
};
const action = process.argv[2];
if (action === "state") {
  console.log((await state()) === "paused" ? "paused" : "running");
} else if (action === "pause") {
  await intake(true);
  for (;;) {
    const threads = await sdk.threads.list({ includeHidden: true, limit: Number.MAX_SAFE_INTEGER });
    if (
      !threads.some(
        ({ status, activity }) =>
          ["active", "starting"].includes(status) ||
          activity?.activeBackgroundAgentCount ||
          activity?.activeBackgroundCommandCount ||
          activity?.activeWorkflowCount,
      )
    )
      break;
    await sleep(1000);
  }
} else {
  const response = await fetch(url + "/health", { signal: AbortSignal.timeout(3000) });
  if (!response.ok) throw Error();
  if (action === "resume") await intake(false);
  for (;;) {
    const status = await state();
    if (status === (action === "resume" ? "polling" : "paused")) break;
    if (status !== "starting") throw Error();
    await sleep(500);
  }
}
