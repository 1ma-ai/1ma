import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { notices } from "./strings.js";
import { query } from "./controller.js";

const addressPattern = /^https:\/\/hooks\.1ma\.ai\/h\/(rtn_[a-f0-9]{16})\/[\w-]{43}$/;
const check = z
  .string()
  .regex(
    /^(?:(?:server|proxy|telegram|disk|memory|backup|key|budget|health)\.unavailable|(?:server|proxy)\.(?:down|restart-loop|restart-failed)|telegram\.(?:stopped|network|stale)|disk\.low|memory\.oom-kill|backup\.stale|key\.key-refused|budget\.exhausted|health\.(?:red|stale)|server\.(?:deleting|removing)|provision\.(?:failed|unconfirmed)|setup\.unavailable)$/,
  );
const count = z.int().nonnegative();
const feed = z.object({
  alerts: z
    .array(
      z.object({
        id: z.int().positive(),
        company: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
        checks: z.array(check).min(1).max(8),
        since: count.max(8640000000000 - 604800),
        state: z.enum(["open", "closed"]),
      }),
    )
    .max(20),
});
const checkpoint = z.object({ after: count, misses: count.max(3) });
const key = "cloud.alerts";

async function language(bb: BbPluginApi, routineId: string | undefined, signal: AbortSignal) {
  if (routineId) {
    try {
      const { name, message } = await bb.sdk.plugins.callRpc({
        pluginId: "1ma-bots",
        method: "bots.v2.routine",
        input: { routineId },
        signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        outputSchema: z.object({ name: z.string(), message: z.string() }),
      });
      const text = name + "\n" + message;
      if (
        (text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0) * 2 >
        (text.match(/\p{L}/gu)?.length ?? 0)
      )
        return notices.ru;
    } catch {
      // A routine lookup must not silence an outage.
    }
  }
  return notices.en;
}

export async function pollAlerts(
  bb: BbPluginApi,
  settings: { url: string; token: string; address: string },
  signal: AbortSignal,
  send = fetch,
) {
  if (!settings.url || !settings.token) return;
  const { address } = settings;
  const routineId = addressPattern.exec(address)?.[1];
  const state = checkpoint.parse((await bb.storage.kv.get(key)) ?? { after: 0, misses: 0 });
  const notify = async (input: { title: string; body: string }) => {
    await bb.sdk.plugins.callRpc({
      pluginId: "push-notifications",
      method: "notifications.send",
      input,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      outputSchema: z.object({ ok: z.literal(true), channels: z.array(z.string()) }),
    });
  };
  let batch;
  try {
    batch = feed.parse(
      await query(
        settings,
        { op: "alerts", after: state.after },
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        send,
      ),
    );
  } catch {
    if (signal.aborted || state.misses === 3) return;
    state.misses++;
    if (state.misses === 3) await notify((await language(bb, routineId, signal)).down);
    await bb.storage.kv.set(key, state);
    return;
  }
  if (state.misses) {
    state.misses = 0;
    await bb.storage.kv.set(key, state);
  }
  if (!batch.alerts.length) return;
  const text = await language(bb, routineId, signal);
  for (const { id, ...event } of batch.alerts) {
    if (signal.aborted) return;
    if (id <= state.after) continue;
    if (routineId) {
      try {
        const response = await send(address, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          headers: { "content-type": "application/json", "idempotency-key": "cloud-" + id },
          body: JSON.stringify(event),
        });
        await response.body?.cancel();
      } catch {
        if (signal.aborted) return;
      }
    }
    await notify({
      title: text.title(event.company),
      body:
        event.state === "closed"
          ? text.closed
          : (text.event(event.checks[0]!, event.since) ??
            text.open(event.checks.join(", "), Boolean(routineId))),
    });
    state.after = id;
    await bb.storage.kv.set(key, state);
  }
}
