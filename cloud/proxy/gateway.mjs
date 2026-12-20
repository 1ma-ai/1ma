import { timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";

const route = "/v1/chat/completions";
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const validKey = (value) => typeof value === "string" && /^[!-~]{12,512}$/u.test(value);

export async function bounded(source, max) {
  const chunks = [];
  for await (const chunk of source) {
    max -= chunk.length;
    if (max < 0) throw Error("Oversize");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function modelLimit({ context }) {
  // Leave room for the prompt on smaller combined windows.
  return { context, output: Math.max(1, Math.min(8192, Math.floor(context / 2))) };
}

function payload(policy, body) {
  if (
    !Array.isArray(body.messages) ||
    !body.messages.length ||
    !body.messages.every(
      (m) =>
        m &&
        ["system", "user", "assistant", "tool"].includes(m.role) &&
        (typeof m.content === "string" ||
          (m.role === "assistant" && Array.isArray(m.tool_calls) && m.content == null) ||
          (Array.isArray(m.content) &&
            m.content.every((p) => p?.type === "text" && typeof p.text === "string"))),
    )
  )
    return;
  if (
    body.tools !== undefined &&
    (!Array.isArray(body.tools) || !body.tools.every((t) => t?.type === "function"))
  )
    return;
  const cap = modelLimit(policy).output;
  const result = {
    model: policy.model,
    messages: body.messages,
    tools: body.tools,
    max_tokens:
      count(body.max_tokens) && body.max_tokens > 0 ? Math.min(body.max_tokens, cap) : cap,
  };
  for (const k of ["temperature", "top_p", "frequency_penalty", "presence_penalty"]) {
    if (Number.isFinite(body[k])) result[k] = body[k];
  }
  return result;
}

function render(choice, usage, stream, id) {
  const base = { id: "chatcmpl-" + id, model: "company", created: Math.floor(Date.now() / 1000) };
  const finish_reason = choice.finish_reason;
  const { content, tool_calls } = choice.message;
  const message = { role: "assistant", content, tool_calls };
  if (!stream)
    return {
      status: 200,
      type: "application/json",
      body: JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason }],
        usage,
      }),
    };
  const chunk = (data) =>
    "data: " + JSON.stringify({ ...base, object: "chat.completion.chunk", ...data }) + "\n\n";
  const delta = { ...message, tool_calls: tool_calls?.map((t, index) => ({ ...t, index })) };
  return {
    status: 200,
    type: "text/event-stream",
    body:
      chunk({ choices: [{ index: 0, delta, finish_reason: null }] }) +
      chunk({ choices: [{ index: 0, delta: {}, finish_reason }], usage }) +
      "data: [DONE]\n\n",
  };
}

export class Gateway {
  constructor(db, policy, worker, send = fetch, file) {
    const { endpoint, context, input, output, limit, model } = policy;
    const url = new URL(endpoint);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !url.pathname.endsWith(route.slice(3)) ||
      typeof model !== "string" ||
      !model ||
      !validKey(worker) ||
      ![context, input, output, limit, context * Math.max(input, output)].every(
        (v) => count(v) && v > 0,
      )
    )
      throw Error("Invalid policy");
    this.policy = policy;
    this.worker = Buffer.from("Bearer " + worker);
    this.send = send;
    this.file = file;
    if (file) {
      try {
        this.key = readFileSync(file, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    this.db = db;
    db.exec("PRAGMA busy_timeout = 2000");
    db.exec(`CREATE TABLE IF NOT EXISTS usage(
    time TEXT NOT NULL, model TEXT NOT NULL, purpose TEXT NOT NULL, input INTEGER, output INTEGER,
    cost INTEGER NOT NULL, outcome TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS by_time ON usage(time)`);
  }
  save(key) {
    if (!validKey(key)) throw Error("Invalid key");
    if (this.file) {
      writeFileSync(this.file + ".new", key, { mode: 0o600, flush: true });
      renameSync(this.file + ".new", this.file);
    }
    this.key = key;
  }
  async verify(key) {
    if (!validKey(key)) return false;
    return (
      (
        await this.complete(
          key,
          { model: this.policy.model, messages: [{ role: "user", content: "Hi" }], max_tokens: 1 },
          false,
          "setup",
        )
      ).status === 200
    );
  }
  async chat(url, authorization, body) {
    const auth = Buffer.from(authorization ?? "");
    if (url !== route || auth.length !== this.worker.length || !timingSafeEqual(auth, this.worker))
      return { status: 403 };
    if (body?.model !== "company") return { status: 400 };
    const data = payload(this.policy, body);
    if (!data) return { status: 400 };
    if (!this.key) return { status: 503 };
    return this.complete(this.key, data, body.stream === true, "chat");
  }
  async complete(key, data, stream, purpose) {
    const { model, context, input, output, limit, endpoint } = this.policy;
    // The trusted upstream enforces a combined context window and single completion.
    const ceiling = context * Math.max(input, output);
    const time = new Date().toISOString();
    const reserve = this.db.prepare(`INSERT INTO usage(time,model,purpose,cost,outcome)
    SELECT ?,?,?,?,'reserved' WHERE
      (SELECT coalesce(sum(cost),0) FROM usage WHERE time>=? AND time<?) <= ?`);
    const month = time.slice(0, 7);
    const { changes, lastInsertRowid: id } = reserve.run(
      time,
      model,
      purpose,
      ceiling,
      month,
      month + "Z",
      limit - ceiling,
    );
    if (!changes) return { status: 429 };
    try {
      const res = await this.send(endpoint, {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        redirect: "manual",
        signal: AbortSignal.timeout(280000),
        body: JSON.stringify(data),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (res.status === 504 || res.status === 524) throw Error("Gateway timeout");
        const outcome = res.status === 401 || res.status === 403 ? "key-refused" : "refused";
        this.db.prepare("UPDATE usage SET cost=0,outcome=? WHERE rowid=?").run(outcome, id);
        return { status: 502 };
      }
      const result = await bounded(res.body, 4 * 1024 * 1024);
      const { prompt_tokens: p, completion_tokens: c } = result.usage;
      const choice = result.choices?.[0];
      if (
        !count(p) ||
        !count(c) ||
        p + c > context ||
        (result.usage.total_tokens !== undefined && result.usage.total_tokens !== p + c) ||
        result.error ||
        result.choices?.length !== 1 ||
        !["stop", "length", "tool_calls"].includes(choice?.finish_reason) ||
        (typeof choice.message?.content !== "string" && !choice.message?.tool_calls?.length) ||
        JSON.stringify(result).includes(JSON.stringify(key).slice(1, -1))
      )
        throw Error("Invalid reply");
      const reply = render(
        choice,
        { prompt_tokens: p, completion_tokens: c, total_tokens: p + c },
        stream,
        id,
      );
      this.db
        .prepare("UPDATE usage SET input=?,output=?,cost=?,outcome='ok' WHERE rowid=?")
        .run(p, c, p * input + c * output, id);
      return reply;
    } catch {
      this.db.prepare("UPDATE usage SET outcome='unknown' WHERE rowid=?").run(id);
      return { status: 502 };
    }
  }
}
