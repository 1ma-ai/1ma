import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, expect, it, vi } from "vitest";
import plugin from "./server.js";

const address = "https://hooks.1ma.ai/h/rtn_1234567890abcdef/" + "a".repeat(43);
const settings = { url: "http://127.0.0.1:18442", token: "scope", address };
const alert = {
  id: 1,
  state: "open",
  company: "lipa",
  checks: ["proxy.down", "disk.low"],
  since: 123,
  phone: "SENTINEL",
  name: "SENTINEL",
  message: "SENTINEL",
  pairCode: "pair 123456",
};
const closed = { ...alert, state: "closed", id: 2 };
const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of dispose.splice(0)) await stop();
  vi.unstubAllGlobals();
});

function fixture(config = settings) {
  const pushes: unknown[] = [];
  const hooks: unknown[] = [];
  const routine = { name: "On call", message: "Проверь компанию и устрани неисправность" };
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-cloud",
    settings: config,
    sdk: {
      plugins: {
        async callRpc({ pluginId, method, input, outputSchema }) {
          if (pluginId === "1ma-bots") {
            expect(method).toBe("bots.v2.routine");
            expect(input).toEqual({ routineId: "rtn_1234567890abcdef" });
            return outputSchema.parse(routine);
          }
          expect(pluginId).toBe("push-notifications");
          expect(method).toBe("notifications.send");
          pushes.push(input);
          return outputSchema.parse({ ok: true, channels: ["desktop"] });
        },
      },
    },
  });
  plugin(bb);
  dispose.push(() => harness.lifecycle.dispose());
  const feed = [alert];
  const ids: string[] = [];
  const f = {
    pushes,
    hooks,
    bb,
    feed,
    ids,
    routine,
    down: false,
    async poll() {
      const run = harness.behavior.runService("cloud-alerts");
      try {
        await vi.waitFor(() => expect(fetcher).toHaveBeenCalled());
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        run.controller.abort();
        await run.done;
        fetcher.mockClear();
      }
    },
  };
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    if (url === address) {
      expect(headers.has("authorization")).toBe(false);
      ids.push(headers.get("idempotency-key")!);
      hooks.push(JSON.parse(String(init.body)));
      return Response.json({ status: "accepted" }, { status: 202 });
    }
    expect(url).toBe(settings.url + "/v1");
    expect(headers.get("authorization")).toBe("Bearer scope");
    if (f.down) throw Error("SENTINEL");
    const { op, after } = JSON.parse(String(init.body));
    expect(op).toBe("alerts");
    return Response.json({ alerts: feed.filter((e) => e.id > after) });
  });
  vi.stubGlobal("fetch", fetcher);
  return f;
}

it("delivers open and closed once across service restarts with only approved fields", async () => {
  const f = fixture();
  await f.poll();
  await f.poll();
  f.feed.push(closed);
  await f.poll();
  await f.poll();
  expect(f.pushes).toEqual([
    {
      title: "1ma Cloud: lipa",
      body: "Сервер требует внимания: proxy.down, disk.low. Дежурный агент уже разбирается.",
    },
    { title: "1ma Cloud: lipa", body: "Починено: все проверки снова в норме." },
  ]);
  expect(f.hooks).toEqual(
    ["open", "closed"].map((state) => ({
      company: "lipa",
      since: 123,
      state,
      checks: alert.checks,
    })),
  );
  expect(new Set(f.ids).size).toBe(2);
  expect(f.ids.every(Boolean)).toBe(true);
});

it("notifies once after three failed controller polls across restarts without a routine event", async () => {
  const f = fixture();
  f.down = true;
  await f.poll();
  await f.poll();
  expect(f.pushes).toEqual([]);
  await f.poll();
  await f.poll();
  expect(f.hooks).toEqual([]);
  expect(f.pushes).toEqual([
    { title: "1ma Cloud", body: "Управление серверами компаний недоступно." },
  ]);
  f.down = false;
  f.routine.message = "Check the company";
  await f.poll();
  expect(f.pushes[1]).toEqual({
    title: "1ma Cloud: lipa",
    body: "Server needs attention: proxy.down, disk.low. The on-call agent is on it.",
  });
});

it.each(["", address.replace("hooks.1ma.ai", "other.example")])(
  "keeps notifications in English without a valid routine (%s)",
  async (setting) => {
    const f = fixture({ ...settings, address: setting });
    await f.poll();
    expect(f.hooks).toEqual([]);
    expect(f.pushes).toEqual([
      { title: "1ma Cloud: lipa", body: "Server needs attention: proxy.down, disk.low." },
    ]);
  },
);

it("rejects unrecognized check codes before forwarding", async () => {
  const f = fixture();
  f.feed[0] = { ...alert, checks: ["telegram.SENTINEL"] };
  await f.poll();
  expect(f.pushes).toEqual([]);
  expect(f.hooks).toEqual([]);
});

it.each(["en", "ru"])(
  "delivers deletion deadlines, final removal and onboarding alerts once (%s)",
  async (lang) => {
    const f = fixture();
    if (lang === "en") f.routine.message = "Check health";
    const codes = [
      "server.deleting",
      "server.removing",
      "provision.failed",
      "provision.unconfirmed",
      "setup.unavailable",
    ];
    f.feed.splice(
      0,
      1,
      ...codes.map((code, i) => ({ ...alert, since: 1767225600, id: i + 1, checks: [code] })),
      { ...alert, id: 6 },
    );
    await f.poll();
    await f.poll();
    expect(f.pushes).toHaveLength(6);
    expect(f.pushes[0]).toMatchObject({
      body: expect.stringMatching(
        lang === "en" ? /restored until 2026-01-08/ : /восстановить до 2026-01-08/,
      ),
    });
    expect(JSON.stringify(f.pushes)).not.toMatch(/provision\.|setup\.|server\./);
    expect(f.hooks).toHaveLength(6);
  },
);
