import { mkdirSync, existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";

const [mode, n] = process.argv.slice(2);
const home = process.env.HOME;
const mark = (name) => writeFileSync(home + "/" + name, String(Date.now()));

async function model(req, res) {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { messages, tools, stream, model } = JSON.parse(body);
  const fixture = tools?.some(t => t.function.name === "read") && /MEASURE_STREAM_(\d+)/.exec(body);
  const results = messages.filter(m => m.role === "tool" && m.tool_call_id?.startsWith("call_read"));
  const count = results.length;
  const call = fixture && count < 3;
  const prefix = { id: "chatcmpl-" + Date.now(), model, created: Math.floor(Date.now()/1000) };
  const failed = results.some((m, i) => !JSON.stringify(m).includes("SAMPLE_" + i));
  const content = fixture ? (failed ? "READ_FAILED" : "READ_THREE_OK") : "QUICK_OK";
  const usage = { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 };
  if (!stream) {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ...prefix, object: "chat.completion", usage, choices: [
      { index: 0, message: { role: "assistant", content: "Title" }, finish_reason: "stop" }
    ] }));
    return;
  }
  console.log("stream", !!fixture, count, failed);
  res.setHeader("Content-Type", "text/event-stream");
  const send = (delta, finish_reason = null) => res.write("data: " + JSON.stringify({
    ...prefix, object: "chat.completion.chunk", choices: [{index: 0, delta, finish_reason}],
    ...(finish_reason ? { usage } : {})
  }) + "\n\n");
  send({role: "assistant"});
  if (fixture) {
    for (let i=0; i<30; i++) {
      send({content: " checking"});
      await sleep(500);
    }
  }
  if (call) send({tool_calls: [{
    index: 0, id: "call_read" + count, type: "function",
    function: {name: "read", arguments: JSON.stringify({path: "/home/sample" + fixture[1] + "/project/sample" + count + ".txt"})}
  }]});
  else send({content});
  send({}, call ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
}

async function serve() {
  const { launch } = await import("./service" + n + ".mjs");
  const { sdk, done } = await launch(mode, home, "/opt/provider.json");
  if (mode === "bootstrap") return;
  let stopped = false;
  done.then(() => { stopped = true; });
  mark("ready");
  const quick = existsSync("/run/quick");
  while (!quick && !existsSync("/run/work" + n)) {
    if (stopped) return;
    await sleep(100);
  }
  const path = home + "/project";
  mkdirSync(path, {recursive: true});
  for (let i=0; i<3; i++) writeFileSync(path + "/sample" + i + ".txt", "SAMPLE_" + i + "\n");
  const hostId = (await sdk.hosts.list()).find(h => h.status === "connected").id;
  const project = (await sdk.projects.list()).find(p => p.name === "Fixture")
    ?? await sdk.projects.create({name: "Fixture", source: {type:"local_path", path, hostId}});
  const rpc = (method, input) => sdk.plugins.callRpc({
    pluginId: "1ma-bots", method, input, outputSchema: {parse: v => v}
  });
  const { id: botId } = await rpc("bots.v1.create", {
    name: quick ? "Quick" : "Measure", capabilities: ["dev"]
  });
  const { threadId } = await rpc("bots.v1.startThread", {
    botId, request: {
      projectId: project.id, providerId: "acp-opencode", model: "acp-default",
      environment: {type: "project-default"},
      input: [{type: "text", text: quick ? "MEASURE_SHORT" : "MEASURE_STREAM_" + n, mentions: []}]
    }
  });
  const events = [];
  for (;;) {
    await sleep(200);
    events.push(...await sdk.threads.events.list({threadId, limit: 100, order: "asc", afterSeq: events.at(-1)?.seq}));
    if (events.some(e => ["turn/failed", "turn/completed"].includes(e.type))) break;
  }
  if (!events.some(e => e.type === "turn/completed") ||
      !JSON.stringify(events).includes(quick ? "QUICK_OK" : "READ_THREE_OK")) {
    console.error("Bad reply", events.slice(-4).map(e => e.type).join(","),
      JSON.stringify(events).match(/READ_FAILED|QUICK_OK|timeout|permission|session\/\w+|not found|Invalid model/gi));
    mark("error");
    process.exit(1);
  }
  mark(quick ? "first" : "end");
  await done;
}
if (mode === "model") createServer(model).listen(18080, "127.0.0.1");
else await serve().catch(error => {
  mark("error");
  throw error;
});
