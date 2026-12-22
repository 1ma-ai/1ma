import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { agentText } from "../../strings.js";
import { chatSchedules } from "../chat/schedules.js";
import { DAY_MS } from "../limits.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import {
  BODY_HASH_KEPT_MS,
  countsOn,
  EVENTS_PER_RUN,
  eventsOfRun,
  issueAddress,
  samplesOf,
  SAMPLES_KEPT,
  SETUP_MS,
} from "./events.js";
import { addressOf, BODY_MAX, createHookIntake, PER_MINUTE } from "./hooks.js";
import { fakeGh } from "./fake-gh.js";
import { gitHubApi, gitHubHooks } from "./github.js";
import { routineKeys } from "./keys.js";
import { eventMessage } from "./payload.js";
import type { EventFilter, EventSignature, EventTrigger } from "./schedule.js";
import type { RoutineScheduler } from "./scheduler.js";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  runsOf,
  sealRun,
  setRoutineEnabled,
  updateRoutine,
  type Routine,
} from "./store.js";
import { routineTools, type RoutineToolHost } from "./tools.js";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const SIGNED: EventSignature = { scheme: "standard-webhooks", keyOrigin: "made" };
const ROW_TABLES = [
  "routine_runs",
  "routine_events",
  "routine_event_samples",
  "routine_event_dedupe",
  "routine_event_counts",
];

type EventRoutine = Routine & { trigger: EventTrigger };

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const clock = { now: NOW };
  const store = new BotStore(
    db,
    () => clock.now,
    INSTALLATION_OWNER,
    () => {},
  );
  const keys = routineKeys(() => bb.storage.experimental_directory());
  const state = { pausedAll: false, warnings: [] as string[] };
  const intakeOf = () =>
    createHookIntake({
      store,
      now: () => clock.now,
      keys,
      pausedAll: async () => state.pausedAll,
      warn: (message) => state.warnings.push(message),
      pinged: () => {},
    });
  const intake = intakeOf();
  const bot = store.create({ name: "Ops" });

  // An event routine with its address; live when it has a filter, in setup
  // without one.
  const routine = (
    filter: EventFilter | null,
    signature: EventSignature = { scheme: "none" },
    maxPerHour = 10,
  ) => {
    const made = createRoutine(
      store,
      {
        botId: bot.id,
        name: "Leads",
        trigger: {
          type: "event",
          tokenHash: null,
          issuedAt: null,
          signature,
          filter,
          maxPerHour,
          setupUntil: null,
          fullAccessConfirmed: false,
        },
        message: "Answer the lead",
        enabled: filter !== null,
      },
      clock.now,
    );
    const key = keys.make();
    const signs =
      signature.scheme === "standard-webhooks"
        ? { ...signature, keyId: keys.write(made.id, key) }
        : signature;
    const token = issueAddress(store, made as EventRoutine, signs, clock.now);
    return { id: made.id, token, key };
  };

  // A routine in setup gets its filter and is turned on.
  const goLive = (routineId: string, filter: EventFilter) => {
    const { trigger } = getRoutine(store, routineId)! as EventRoutine;
    updateRoutine(store, routineId, { trigger: { ...trigger, filter } }, clock.now);
    setRoutineEnabled(store, routineId, true, clock.now);
  };

  const post = (
    target: { id: string; token: string },
    body: BodyInit | null,
    headers: Record<string, string> = {},
    via = intake,
  ) =>
    via(
      new Request("https://bb.test/api/v1/plugins/1ma-bots/http/hooks", {
        method: "POST",
        headers: {
          "x-1ma-routine": target.id,
          "x-1ma-token": target.token,
          "content-type": "application/json",
          ...headers,
        },
        body,
        duplex: "half",
      } as RequestInit),
    );
  const sent = async (...args: Parameters<typeof post>) => {
    const response = await post(...args);
    return { status: response.status, body: (await response.json()) as { status: string } };
  };

  const rows = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  const stored = () => Object.fromEntries(ROW_TABLES.map((table) => [table, rows(table)]));
  // Everything the plugin keeps, as text.
  const everything = () =>
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    )
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join("\n");

  return {
    bb,
    db,
    clock,
    store,
    keys,
    state,
    intakeOf,
    intake,
    bot,
    routine,
    goLive,
    post,
    sent,
    stored,
    everything,
  };
}

// A body that says whether anyone read it.
function watched(text: string) {
  const seen = { pulled: false, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        seen.pulled = true;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, seen };
}

// A body sent in chunks with no length given.
function chunked(chunks: number, size: number) {
  const seen = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (seen.pulled === chunks) {
          controller.close();
          return;
        }
        seen.pulled += 1;
        controller.enqueue(new Uint8Array(size).fill(0x61));
      },
      cancel() {
        seen.cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  return { body, seen };
}

// A body that arrives only when released.
function held(text: string) {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await gate;
        controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { body, release: () => release() };
}

function signedBy(key: string, id: string, payload: string, at = new Date(), prefix = "webhook") {
  return {
    [`${prefix}-id`]: id,
    [`${prefix}-timestamp`]: String(Math.floor(at.getTime() / 1000)),
    [`${prefix}-signature`]: new Webhook(key).sign(id, at, payload),
  };
}

describe("an event delivery", () => {
  it("for an unknown routine, with a wrong token or a wrong signature gets the same bare 404 and keeps nothing; the first two are refused unread", async () => {
    const t = setup();
    const live = t.routine({ pick: [] });
    const signed = t.routine({ pick: [] }, SIGNED);
    const unknown = { id: "rtn_00000000000000ff", token: live.token };
    const answers: Array<{ status: number; text: string; headers: string[] }> = [];
    for (const [target, headers] of [
      [unknown, {}],
      [{ ...live, token: `${live.token}x` }, {}],
      [{ ...live, token: "" }, {}],
    ] as const) {
      const { body, seen } = watched('{"type":"lead"}');
      const response = await t.post(target, body, headers);
      expect(seen.pulled).toBe(false);
      answers.push({
        status: response.status,
        text: await response.text(),
        headers: [...response.headers.keys()],
      });
    }
    const payload = '{"type":"lead"}';
    const forged = await t.post(signed, payload, signedBy(t.keys.make(), "msg_1", payload));
    answers.push({
      status: forged.status,
      text: await forged.text(),
      headers: [...forged.headers.keys()],
    });
    const unsigned = await t.post(signed, payload);
    answers.push({
      status: unsigned.status,
      text: await unsigned.text(),
      headers: [...unsigned.headers.keys()],
    });
    expect(answers).toEqual(Array(5).fill({ status: 404, text: "", headers: [] }));
    expect(t.stored()).toEqual(Object.fromEntries(ROW_TABLES.map((table) => [table, 0])));
  });

  it("over 64 KB is refused before it is read whole, with or without Content-Length", async () => {
    const t = setup();
    const setupRoutine = t.routine(null);
    const live = t.routine({ pick: ["body"] });
    for (const target of [setupRoutine, live]) {
      const declared = watched("{}");
      const refused = await t.post(target, declared.body, {
        "content-length": String(BODY_MAX + 1),
      });
      expect(refused.status).toBe(413);
      expect(declared.seen.pulled).toBe(false);
      const streamed = chunked(10, 16 * 1024);
      expect((await t.post(target, streamed.body)).status).toBe(413);
      expect(streamed.seen).toEqual({ pulled: 5, cancelled: true });
    }
    expect((await t.post(live, "a".repeat(BODY_MAX))).status).toBe(202);
    expect(t.stored()).toMatchObject({ routine_event_samples: 0, routine_events: 1 });
  });

  it("signed with the 1ma-made key passes; an old timestamp does not; a retry is a duplicate whatever its transport headers; svix headers work the same", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.type"] }, SIGNED);
    const { key } = target;
    expect(key).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/u);
    const payload = '{"type":"lead"}';
    const old = signedBy(key, "msg_old", payload, new Date(Date.now() - 10 * 60_000));
    expect((await t.post(target, payload, old)).status).toBe(404);
    const headers = signedBy(key, "msg_1", payload);
    expect(await t.sent(target, payload, { ...headers, "x-request-id": "a" })).toMatchObject({
      status: 202,
      body: { status: "queued" },
    });
    expect(
      await t.sent(target, payload, { ...headers, "x-request-id": "b", "user-agent": "retry/2" }),
    ).toMatchObject({ status: 202, body: { status: "duplicate" } });
    const svix = signedBy(key, "msg_2", payload, new Date(), "svix");
    expect(await t.sent(target, payload, svix)).toMatchObject({ body: { status: "folded" } });
    const [run] = runsOf(t.store, target.id);
    expect(eventsOfRun(t.store, run!.id)).toHaveLength(2);
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({ duplicate: 1 });
  });

  it("that repeats its own address, as GitHub's ping does, keeps the token nowhere", async () => {
    const t = setup();
    const target = t.routine(null);
    const address = addressOf(target.id, target.token);
    const ping = (escaped: boolean) => {
      const url = escaped ? address.replaceAll("/", "\\/") : address;
      return `{"zen":"Keep it simple.","hook_id":1,"hook":{"type":"Repository","config":{"url":"${url}","content_type":"json"}},"note":"token ${target.token} again"}`;
    };
    const headers = { "x-github-event": "ping", "x-original-url": address };
    expect(await t.sent(target, ping(false), headers)).toMatchObject({
      status: 202,
      body: { status: "sample" },
    });
    expect(await t.sent(target, ping(true), headers)).toMatchObject({ body: { status: "sample" } });
    const [sample] = samplesOf(t.store, target.id, t.clock.now);
    expect(JSON.parse(sample!.body)).toMatchObject({ hook: { config: { url: "[address]" } } });
    expect(sample!.headers).toMatchObject({ "x-original-url": "[address]" });
    t.goLive(target.id, { pick: ["body.hook.config.url", "body.note", "headers.x-original-url"] });
    expect(await t.sent(target, ping(true), headers)).toMatchObject({
      body: { status: "queued" },
    });
    const [run] = runsOf(t.store, target.id);
    const prompt = eventMessage("Answer", eventsOfRun(t.store, run!.id), {
      event: agentText.routines.event,
      noFields: agentText.routines.eventNoFields,
    });
    expect(prompt).toContain("[address]");
    for (const text of [t.everything(), prompt]) {
      expect(text).not.toContain(target.token);
      expect(text).not.toContain(target.token.slice(0, 16));
    }
  });

  it("that spells its token anew in JSON escapes, form encoding or its delivery id keeps the token nowhere", async () => {
    const t = setup();
    const target = t.routine(null);
    const codes = [...target.token].map((char) => char.charCodeAt(0).toString(16));
    const escaped = codes.map((code) => `\\u${code.padStart(4, "0")}`).join("");
    const encoded = codes.map((code) => `%${code.toUpperCase()}`).join("");
    const json = `{"type":"lead","note":"see ${escaped}","${escaped}":1}`;
    const form = `type=lead&note=${encoded}`;
    const asForm = { "content-type": "application/x-www-form-urlencoded" };
    const idOf = (n: number) => ({ "idempotency-key": `${target.token}-${n}` });
    expect(await t.sent(target, json, idOf(1))).toMatchObject({ body: { status: "sample" } });
    expect(await t.sent(target, form, { ...asForm, ...idOf(2) })).toMatchObject({
      body: { status: "sample" },
    });
    const samples = samplesOf(t.store, target.id, t.clock.now);
    expect(samples.map((sample) => JSON.parse(sample.body) as unknown)).toEqual([
      { type: "lead", note: "[address]" },
      { type: "lead", note: "see [address]", "[address]": 1 },
    ]);
    t.goLive(target.id, { pick: ["body.note"] });
    expect(await t.sent(target, json, idOf(3))).toMatchObject({ body: { status: "queued" } });
    expect(await t.sent(target, form, { ...asForm, ...idOf(4) })).toMatchObject({
      body: { status: "folded" },
    });
    const [run] = runsOf(t.store, target.id);
    const prompt = eventMessage("Answer", eventsOfRun(t.store, run!.id), {
      event: agentText.routines.event,
      noFields: agentText.routines.eventNoFields,
    });
    expect(prompt).toContain("see [address]");
    for (const text of [t.everything(), prompt]) {
      expect(text).not.toContain(target.token);
      expect(text).not.toContain(target.token.slice(0, 16));
    }
  });

  it("with a long delivery id is a duplicate for a day; another long id with the same body is not", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.type"] });
    const lead = '{"type":"lead"}';
    const idOf = (n: number) => ({ "idempotency-key": `${"d".repeat(400)}${n}` });
    expect(await t.sent(target, lead, idOf(1))).toMatchObject({ body: { status: "queued" } });
    t.clock.now += 2 * 60_000;
    expect(await t.sent(target, lead, idOf(1))).toMatchObject({ body: { status: "duplicate" } });
    expect(await t.sent(target, lead, idOf(2))).toMatchObject({ body: { status: "folded" } });
  });

  it("whose routine is deleted or given a new address while the body is read gets 404 and keeps nothing", async () => {
    const t = setup();
    const changes = {
      deleted: (id: string) => deleteRoutine(t.store, id),
      readdressed: (id: string) =>
        issueAddress(t.store, getRoutine(t.store, id) as EventRoutine, { scheme: "none" }, NOW),
    };
    for (const filter of [null, { pick: ["body.type"] }])
      for (const change of Object.values(changes)) {
        const target = t.routine(filter);
        const slow = held('{"type":"lead"}');
        const answer = t.post(target, slow.body, { "idempotency-key": `k-${target.id}` });
        change(target.id);
        slow.release();
        expect((await answer).status).toBe(404);
        expect(t.stored()).toEqual({
          routine_runs: 0,
          routine_events: 0,
          routine_event_samples: 0,
          routine_event_dedupe: 0,
          routine_event_counts: 0,
        });
      }
  });

  it("signed as a form or as plain text is taken as JSON is", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.type"] }, SIGNED);
    const { key } = target;
    const form = "type=lead&name=Ann";
    expect(
      await t.sent(target, form, {
        ...signedBy(key, "msg_form", form),
        "content-type": "application/x-www-form-urlencoded",
      }),
    ).toMatchObject({ status: 202, body: { status: "queued" } });
    const text = "A new lead: Ann";
    expect(
      await t.sent(target, text, {
        ...signedBy(key, "msg_text", text),
        "content-type": "text/plain",
      }),
    ).toMatchObject({ status: 202, body: { status: "folded" } });
    const [run] = runsOf(t.store, target.id);
    expect(eventsOfRun(t.store, run!.id).map(({ data }) => data)).toEqual([
      [["body.type", '"lead"']],
      [],
    ]);
  });

  it("to a routine in setup is a sample that starts nothing, the last five kept, until setup ends", async () => {
    const t = setup();
    const target = t.routine(null);
    for (let i = 0; i < SAMPLES_KEPT + 2; i += 1) {
      t.clock.now += 1_000;
      expect(await t.sent(target, `{"n":${i}}`)).toMatchObject({
        status: 202,
        body: { status: "sample" },
      });
    }
    expect(samplesOf(t.store, target.id, t.clock.now).map(({ body }) => body)).toEqual(
      [6, 5, 4, 3, 2].map((n) => `{"n":${n}}`),
    );
    expect(runsOf(t.store, target.id)).toEqual([]);
    t.clock.now = NOW + SETUP_MS;
    expect(await t.sent(target, '{"n":7}')).toMatchObject({
      status: 200,
      body: { status: "paused" },
    });
    expect(samplesOf(t.store, target.id, t.clock.now)).toHaveLength(SAMPLES_KEPT);
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({ paused: 1 });
  });

  it("shows the bot no body field without a pick, and never a field next to a picked one", async () => {
    const t = setup();
    const lead = '{"name":"Ann","card":"4111 1111 1111 1111"}';
    const none = t.routine({ pick: [] });
    const some = t.routine({ pick: ["body.name"] });
    await t.sent(none, lead);
    await t.sent(some, lead);
    const text = (id: string) =>
      eventMessage("Answer", eventsOfRun(t.store, runsOf(t.store, id)[0]!.id), {
        event: agentText.routines.event,
        noFields: agentText.routines.eventNoFields,
      });
    expect(text(none.id)).toContain(agentText.routines.eventNoFields);
    expect(text(some.id)).toContain('"Ann"');
    for (const id of [none.id, some.id]) expect(text(id)).not.toContain("4111");
    expect(t.everything()).not.toContain("4111");
  });

  it("that does not match keeps only a counter; a repeated delivery id starts nothing for a day", async () => {
    const t = setup();
    const target = t.routine({
      where: [{ path: "body.type", op: "=", values: ["lead"] }],
      pick: ["body.type"],
    });
    expect(await t.sent(target, '{"type":"spam","secret":"s1"}')).toMatchObject({
      status: 202,
      body: { status: "filtered" },
    });
    expect(t.stored()).toMatchObject({
      routine_runs: 0,
      routine_events: 0,
      routine_event_dedupe: 0,
      routine_event_counts: 1,
    });
    expect(t.everything()).not.toContain("s1");
    const lead = '{"type":"lead"}';
    const id = { "x-github-delivery": "d-1" };
    expect(await t.sent(target, lead, id)).toMatchObject({ body: { status: "queued" } });
    t.clock.now += DAY_MS - 1;
    expect(await t.sent(target, lead, id)).toMatchObject({ body: { status: "duplicate" } });
    t.clock.now += 1;
    expect(await t.sent(target, lead, id)).toMatchObject({ body: { status: "folded" } });
    expect(await t.sent(target, '{"type":"lead","n":2}')).toMatchObject({
      body: { status: "folded" },
    });
    expect(await t.sent(target, '{"type":"lead","n":2}')).toMatchObject({
      body: { status: "duplicate" },
    });
    t.clock.now += BODY_HASH_KEPT_MS;
    expect(await t.sent(target, '{"type":"lead","n":2}')).toMatchObject({
      body: { status: "folded" },
    });
    expect(runsOf(t.store, target.id)).toHaveLength(1);
    expect(countsOn(t.store, target.id, NOW)).toMatchObject({ filtered: 1, duplicate: 0 });
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({ duplicate: 2 });
  });

  it("retried at once by the sender, or again after a restart, makes one event", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.type"] });
    const id = { "idempotency-key": "k-1" };
    const answers = await Promise.all(
      [1, 2, 3].map(() => t.sent(target, '{"type":"lead"}', id).then(({ body }) => body.status)),
    );
    expect(answers.sort()).toEqual(["duplicate", "duplicate", "queued"]);
    const restarted = t.intakeOf();
    expect((await t.sent(target, '{"type":"lead"}', id, restarted)).body.status).toBe("duplicate");
    expect(t.stored()).toMatchObject({ routine_runs: 1, routine_events: 1 });
  });

  it("that fails before its outcome is stored keeps nothing, so the sender's retry is taken", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.type"] });
    const id = { "idempotency-key": "k-1" };
    t.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON routine_events
      BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    await expect(t.post(target, '{"type":"lead"}', id)).rejects.toThrow("disk full");
    expect(t.stored()).toMatchObject({
      routine_runs: 0,
      routine_events: 0,
      routine_event_dedupe: 0,
    });
    t.db.exec("DROP TRIGGER broken");
    const restarted = t.intakeOf();
    expect((await t.sent(target, '{"type":"lead"}', id, restarted)).body.status).toBe("queued");
    expect(t.stored()).toMatchObject({
      routine_runs: 1,
      routine_events: 1,
      routine_event_dedupe: 1,
    });
  });

  it("while its run is being started goes to a new run; the started run keeps exactly its batch", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body.n"] });
    await t.sent(target, '{"n":1}');
    await t.sent(target, '{"n":2}');
    const [first] = runsOf(t.store, target.id);
    expect(sealRun(t.store, first!.id, getRoutine(t.store, target.id)!, t.clock.now)).toBe(
      "sealed",
    );
    expect(await t.sent(target, '{"n":3}')).toMatchObject({ body: { status: "queued" } });
    expect(await t.sent(target, '{"n":4}')).toMatchObject({ body: { status: "folded" } });
    const second = runsOf(t.store, target.id).find(({ id }) => id !== first!.id)!;
    const values = (runId: string) =>
      eventsOfRun(t.store, runId).flatMap(({ data }) => data.map(([, value]) => value));
    expect(values(first!.id)).toEqual(["1", "2"]);
    expect(values(second.id)).toEqual(["3", "4"]);
  });

  it(`past ${EVENTS_PER_RUN} for one waiting run is dropped with a counter`, async () => {
    const t = setup();
    const target = t.routine({ pick: [] });
    const answers: string[] = [];
    for (let i = 0; i <= EVENTS_PER_RUN; i += 1)
      answers.push((await t.sent(target, `{"n":${i}}`)).body.status);
    expect(answers).toEqual(["queued", ...Array(EVENTS_PER_RUN - 1).fill("folded"), "dropped"]);
    const [run] = runsOf(t.store, target.id);
    expect(eventsOfRun(t.store, run!.id)).toHaveLength(EVENTS_PER_RUN);
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({ dropped: 1 });
  });

  it("while the routine is off or everything is paused gets 200 paused and keeps only a counter", async () => {
    const t = setup();
    const target = t.routine({ pick: ["body"] });
    const inSetup = t.routine(null);
    t.state.pausedAll = true;
    expect(await t.sent(target, "{}")).toEqual({ status: 200, body: { status: "paused" } });
    expect(await t.sent(inSetup, "{}")).toEqual({ status: 200, body: { status: "paused" } });
    expect(t.stored()).toMatchObject({ routine_event_samples: 0 });
    t.state.pausedAll = false;
    setRoutineEnabled(t.store, target.id, false, t.clock.now);
    expect(await t.sent(target, '{"a":1}')).toEqual({ status: 200, body: { status: "paused" } });
    expect(t.stored()).toMatchObject({
      routine_runs: 0,
      routine_events: 0,
      routine_event_dedupe: 0,
    });
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({ paused: 2 });
    expect(countsOn(t.store, inSetup.id, t.clock.now)).toMatchObject({ paused: 1 });
  });

  it(`past ${PER_MINUTE} a minute is told to retry later`, async () => {
    const t = setup();
    const target = t.routine({ where: [{ path: "body.go", op: "exists" }], pick: [] });
    for (let i = 0; i < PER_MINUTE; i += 1) await t.post(target, "{}");
    t.clock.now += 30_000;
    const slowed = await t.post(target, "{}");
    expect(slowed.status).toBe(429);
    expect(slowed.headers.get("retry-after")).toBe("30");
    t.clock.now += 30_000;
    expect((await t.post(target, "{}")).status).toBe(202);
    expect(countsOn(t.store, target.id, t.clock.now)).toMatchObject({
      limited: 1,
      filtered: PER_MINUTE + 1,
    });
  });

  it("other than POST gets 405", async () => {
    const t = setup();
    const target = t.routine({ pick: [] });
    const response = await t.intake(
      new Request("https://bb.test/hooks", {
        headers: { "x-1ma-routine": target.id, "x-1ma-token": target.token },
      }),
    );
    expect(response.status).toBe(405);
  });
});

describe("an event filter tried on samples", () => {
  function withTools() {
    const t = setup();
    const host: RoutineToolHost = {
      store: t.store,
      now: () => t.clock.now,
      scheduler: {} as RoutineScheduler,
      mayConfirm: async () => true,
      startSettings: () => ({
        projectId: "proj_site",
        providerId: null,
        model: "gpt",
        permissionMode: "auto",
      }),
      projectName: async (projectId) => projectId,
      pausedAll: async () => false,
      ask: () => new Promise(() => {}),
      botOfThread: () => t.bot.id,
      keys: t.keys,
      chats: chatSchedules({
        store: t.store,
        now: () => t.clock.now,
        policy: () => undefined,
        timezone: "UTC",
        chatTurn: async () => false,
        lastAnswer: async () => null,
        paused: () => false,
        warn: () => {},
      }),
      warn: () => {},
      github: gitHubHooks({
        store: t.store,
        now: () => t.clock.now,
        keys: t.keys,
        api: gitHubApi(fakeGh().run),
        warn: () => {},
        sleep: async () => {},
      }),
    };
    const tools = routineTools(host);
    const call = async (name: string, input: Record<string, unknown>) =>
      (await tools
        .find((each) => each.name === name)!
        .execute(
          input as never,
          { threadId: "thr_chat", projectId: "", signal: new AbortController().signal },
          "tool",
        )) as string;
    return { ...t, call };
  }

  it("matches as live delivery does, on a header-only condition and on a form", async () => {
    const t = withTools();
    const target = t.routine(null);
    const form = "name=Ann&tag=a&tag=b&phone=123";
    const as = (source: string) => ({
      "content-type": "application/x-www-form-urlencoded",
      "x-source": source,
    });
    await t.post(target, form, as("landing"));
    t.clock.now += 1_000;
    await t.post(target, form, as("other"));
    const filter = {
      where: [
        { path: "headers.x-source", op: "=", values: ["landing"] },
        { path: "body.tag", op: "contains", values: ["b"] },
      ],
      pick: ["body.name", "body.tag", "body.email"],
    };
    const preview = JSON.parse(
      await t.call("routine_test_filter", { routine: target.id, ...filter }),
    ) as {
      samples: Array<{ matches: boolean; picked?: string[]; missing?: string[] }>;
    };
    expect(preview.samples).toMatchObject([
      { matches: false },
      { matches: true, picked: ["body.name", "body.tag"], missing: ["body.email"] },
    ]);
    t.goLive(target.id, filter as EventFilter);
    expect((await t.sent(target, form, as("other"))).body.status).toBe("filtered");
    expect((await t.sent(target, form, as("landing"))).body.status).toBe("queued");
    const [run] = runsOf(t.store, target.id);
    expect(eventsOfRun(t.store, run!.id)[0]!.data).toEqual([
      ["body.name", '"Ann"'],
      ["body.tag", '["a","b"]'],
    ]);
  });
});
