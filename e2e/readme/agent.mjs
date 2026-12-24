#!/usr/bin/env node
// An offline ACP agent that plays the answers of scene.mjs.
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { DOCUMENT, DOCUMENT_HTML, TASKS } from "./scene.mjs";

const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const folders = new Map();
let sessions = 0;
let calls = 0;

function update(sessionId, fields) {
  send({ method: "session/update", params: { sessionId, update: fields } });
}

function step(sessionId, title) {
  const toolCallId = `step-${++calls}`;
  update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId,
    title,
    kind: "execute",
    status: "in_progress",
    rawInput: { command: title },
  });
  update(sessionId, { sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
}

async function play(id, { sessionId, prompt }) {
  const text = prompt.map((part) => part.text ?? "").join("\n");
  const scene = Object.values(TASKS).find((entry) => text.includes(entry.task));
  const done = () => send({ id, result: { stopReason: "end_turn" } });
  if (scene === undefined) return done();
  for (const title of scene.steps ?? []) {
    step(sessionId, title);
    await pause((scene.pause ?? 0) * 1000);
  }
  if (scene.reply?.includes(DOCUMENT)) {
    const file = path.join(folders.get(sessionId), DOCUMENT);
    if (!existsSync(file)) writeFileSync(file, DOCUMENT_HTML);
  }
  if (scene.reply !== undefined)
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: scene.reply },
    });
  // A held turn stays open, so the task is shown at work until the server stops.
  if (scene.hold === true) return undefined;
  if (scene.ask === undefined) return done();
  return send({
    id: `ask-${++calls}`,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: {
        toolCallId: `ask-call-${calls}`,
        title: scene.ask,
        kind: "execute",
        status: "pending",
        rawInput: { command: scene.ask },
      },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "reject", name: "Reject", kind: "reject_once" },
      ],
    },
  });
}

createInterface({ input: process.stdin, terminal: false }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false, promptCapabilities: { image: false } },
      },
    });
  } else if (method === "session/new") {
    const sessionId = `scene-${process.pid}-${++sessions}`;
    folders.set(sessionId, params.cwd);
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    play(id, params);
  } else if (method !== undefined && id !== undefined) {
    send({ id, result: {} });
  }
});
process.stdin.on("close", () => process.exit(0));
