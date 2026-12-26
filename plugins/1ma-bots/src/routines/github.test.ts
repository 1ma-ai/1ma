import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createHmac } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { agentText } from "../../strings.js";
import { DAY_MS } from "../limits.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { countsOn, issueAddress, samplesOf, signingKeyFiles } from "./events.js";
import { fakeGh, ghRefusal, type FakeHook } from "./fake-gh.js";
import { gitHubApi, gitHubHooks, gitHubMessage, gitHubSignatureOf, isConnected } from "./github.js";
import { createHookIntake, HOOKS_ADDRESS } from "./hooks.js";
import { routineKeys } from "./keys.js";
import type { EventFilter, EventTrigger } from "./schedule.js";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  runsOf,
  updateRoutine,
  type Routine,
} from "./store.js";

const NOW = Date.parse("2026-12-12T10:00:00Z");
const REPO = "acme/site";
const ISSUE = JSON.stringify({ action: "opened", issue: { title: "Broken form" } });
const LIVE: EventFilter = {
  where: [{ path: "body.action", op: "=", values: ["opened"] }],
  pick: ["body.issue.title"],
};

type EventRoutine = Routine & { trigger: EventTrigger };

function setup(sleep: (ms: number, signal?: AbortSignal) => Promise<void> = async () => {}) {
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
  const warnings: string[] = [];
  const intake = createHookIntake({
    store,
    now: () => clock.now,
    keys,
    pausedAll: async () => false,
    warn: (message) => warnings.push(message),
    pinged: (routineId) => github.pinged(routineId),
  });
  const gh = fakeGh();
  gh.repo(REPO);
  const github = gitHubHooks({
    store,
    now: () => clock.now,
    keys,
    api: gitHubApi(gh.run),
    warn: (message) => warnings.push(message),
    sleep,
  });
  const bot = store.create({ name: "Ops" });

  // A GitHub routine not yet connected; in setup without a filter.
  const routine = (filter: EventFilter | null = null) =>
    createRoutine(
      store,
      {
        botId: bot.id,
        name: "Issues",
        trigger: {
          type: "event",
          tokenHash: null,
          issuedAt: null,
          signature: { scheme: "github", repo: REPO, events: ["issues"], hook: null },
          filter,
          maxPerHour: 10,
          setupUntil: null,
          fullAccessConfirmed: false,
        },
        message: "Triage the issue",
        enabled: filter !== null,
      },
      clock.now,
    ).id;

  const addressOfHook = (hook: FakeHook) => {
    const [routineId, token] = hook.config.url.slice(HOOKS_ADDRESS.length + 1).split("/");
    return { routineId: routineId!, token: token! };
  };

  // Sends what GitHub sends to the hook's address, through the gateway's headers.
  const send = (
    hook: FakeHook,
    event: string,
    body: string,
    {
      delivery = crypto.randomUUID(),
      signature = `sha256=${createHmac("sha256", hook.config.secret!).update(body).digest("hex")}`,
      to = addressOfHook(hook),
    }: {
      delivery?: string;
      signature?: string | null;
      to?: { routineId: string; token: string };
    } = {},
  ) =>
    intake(
      new Request("https://bb.test/hooks", {
        method: "POST",
        headers: {
          "x-1ma-routine": to.routineId,
          "x-1ma-token": to.token,
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": delivery,
          ...(signature === null ? {} : { "x-hub-signature-256": signature }),
        },
        body,
      }),
    );
  const status = async (response: Promise<Response>) => {
    const answer = await response;
    return answer.status === 404 ? 404 : ((await answer.json()) as { status: string }).status;
  };
  const signatureOf = (routineId: string) => gitHubSignatureOf(getRoutine(store, routineId))!;
  // GitHub pings each hook it creates or changes, as it does for real.
  const pinging = () =>
    gh.onChange(async (hook) => {
      await send(hook, "ping", JSON.stringify({ zen: "Keep it simple.", hook_id: hook.id }));
    });

  const keyFiles = () => {
    const folder = join(bb.storage.experimental_directory(), "routine-keys");
    return existsSync(folder) ? readdirSync(folder) : [];
  };

  return {
    bb,
    keyFiles,
    db,
    clock,
    store,
    keys,
    warnings,
    gh,
    github,
    routine,
    send,
    status,
    signatureOf,
    addressOfHook,
    pinging,
  };
}

describe("a GitHub routine connected to a repository", () => {
  it("returns on a signed ping without waiting for a poll, and times out only the other routine", async () => {
    vi.useFakeTimers();
    try {
      const t = setup(
        (ms, signal) =>
          new Promise((resolve) => {
            const timer = setTimeout(resolve, ms);
            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true },
            );
          }),
      );
      const a = t.routine();
      const b = t.routine();
      const done = vi.fn();
      const first = t.github.connect(a, {}).then(done);
      const second = t.github.connect(b, {}).then(done);
      await vi.advanceTimersByTimeAsync(10);
      const hook = t.gh.hooks(REPO).find((hook) => t.addressOfHook(hook).routineId === a)!;
      await t.send(hook, "ping", "{}");
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pinged: true }));
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(4989);
      expect(done).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([first, second]);
      expect(done).toHaveBeenLastCalledWith(expect.objectContaining({ pinged: false }));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gets a hook whose secret and address GitHub alone sees; its ping is a sample", async () => {
    const t = setup();
    t.pinging();
    const id = t.routine();
    const connected = await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    expect(t.gh.hooks(REPO)).toHaveLength(1);
    expect(hook).toMatchObject({ active: true, events: ["issues"] });
    expect(connected).toMatchObject({ repo: REPO, events: ["issues"], pinged: true, left: [] });
    expect(t.signatureOf(id)).toMatchObject({ hook: { repo: REPO, id: hook!.id } });
    const { token } = t.addressOfHook(hook!);
    for (const call of t.gh.calls) {
      expect(call.args.join(" ")).not.toContain(token);
      expect(call.args.join(" ")).not.toContain(hook!.config.secret);
    }
    expect(t.keys.read(id, t.signatureOf(id).keyId)).toBe(hook!.config.secret);
    expect(
      samplesOf(t.store, id, t.clock.now).map((each) => each.headers["x-github-event"]),
    ).toEqual(["ping"]);
    expect(JSON.stringify(connected)).not.toContain(token);
  });

  it("takes only deliveries signed with its secret over the exact body", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    const sha1 = `sha1=${createHmac("sha1", hook!.config.secret!).update(ISSUE).digest("hex")}`;
    const wrong = `sha256=${createHmac("sha256", "not the secret").update(ISSUE).digest("hex")}`;
    const short = `sha256=${createHmac("sha256", hook!.config.secret!).update(ISSUE).digest("hex").slice(0, 40)}`;
    for (const signature of [null, sha1, wrong, short, "sha256=", "garbage"])
      expect(await t.status(t.send(hook!, "issues", ISSUE, { signature }))).toBe(404);
    const signed = `sha256=${createHmac("sha256", hook!.config.secret!).update(ISSUE).digest("hex")}`;
    expect(await t.status(t.send(hook!, "issues", `${ISSUE} `, { signature: signed }))).toBe(404);
    expect(samplesOf(t.store, id, t.clock.now)).toHaveLength(0);
    expect(await t.status(t.send(hook!, "issues", ISSUE))).toBe("sample");
  });

  it("without a secret takes nothing, whatever the signature", async () => {
    const t = setup();
    const id = t.routine();
    const routine = getRoutine(t.store, id) as EventRoutine;
    const token = issueAddress(t.store, routine, routine.trigger.signature, t.clock.now);
    const hook: FakeHook = {
      id: 1,
      events: ["issues"],
      active: true,
      config: { url: `${HOOKS_ADDRESS}/${id}/${token}`, secret: "" },
    };
    expect(await t.status(t.send(hook, "issues", ISSUE))).toBe(404);
    expect(samplesOf(t.store, id, t.clock.now)).toHaveLength(0);
  });

  it("never starts a run for a ping once live, even when its conditions match every event", async () => {
    const t = setup();
    const id = t.routine({ pick: [] });
    await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    expect(await t.status(t.send(hook!, "ping", '{"zen":"Hi"}'))).toBe("filtered");
    expect(runsOf(t.store, id)).toHaveLength(0);
    expect(await t.status(t.send(hook!, "issues", ISSUE))).toBe("queued");
  });

  it("treats a delivery GitHub sends again within 4 days as the same one", async () => {
    const t = setup();
    const id = t.routine(LIVE);
    await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    const delivery = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
    expect(await t.status(t.send(hook!, "issues", ISSUE, { delivery }))).toBe("queued");
    t.clock.now += 36 * 60 * 60 * 1000;
    expect(await t.status(t.send(hook!, "issues", ISSUE, { delivery }))).toBe("duplicate");
    expect(runsOf(t.store, id)).toHaveLength(1);
    t.clock.now += 3.5 * DAY_MS;
    expect(await t.status(t.send(hook!, "issues", ISSUE, { delivery }))).not.toBe("duplicate");
  });

  it("is refused before anything changes when the login cannot manage the repository's hooks", async () => {
    const t = setup();
    t.gh.repo("other/repo", false);
    const id = t.routine();
    const before = getRoutine(t.store, id);
    await expect(t.github.connect(id, { repo: "other/repo" })).rejects.toThrow(
      agentText.github.noAdmin("other/repo"),
    );
    await expect(t.github.connect(id, { repo: "missing/repo" })).rejects.toThrow("Not Found");
    expect(getRoutine(t.store, id)).toEqual(before);
    expect(t.keyFiles()).toEqual([]);
    expect(t.gh.calls.map((call) => call.method)).toEqual(["GET", "GET"]);
  });

  it("refuses a malformed repository or event list before asking GitHub", async () => {
    const t = setup();
    const id = t.routine();
    await expect(t.github.connect(id, { repo: "acme/site; rm -rf" })).rejects.toThrow(
      agentText.github.badRepo("acme/site; rm -rf"),
    );
    await expect(t.github.connect(id, { events: ["Issues!"] })).rejects.toThrow();
    await expect(t.github.connect(id, { events: [] })).rejects.toThrow();
    expect(t.gh.calls).toHaveLength(0);
  });

  it("connected again gets a new address and secret in the same hook; the old address stops", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    const [first] = t.gh.hooks(REPO).map((hook) => structuredClone(hook));
    await t.github.connect(id, { events: ["issues", "issue_comment"] });
    await t.github.connect(id, {});
    const hooks = t.gh.hooks(REPO);
    expect(hooks).toHaveLength(1);
    expect(hooks[0]).toMatchObject({ id: first!.id, events: ["issues", "issue_comment"] });
    expect(hooks[0]!.config.secret).not.toBe(first!.config.secret);
    expect(t.gh.calls.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(await t.status(t.send(first!, "issues", ISSUE))).toBe(404);
    expect(await t.status(t.send(hooks[0]!, "issues", ISSUE))).toBe("sample");
    expect(t.keyFiles()).toEqual([...signingKeyFiles(t.store)]);
    expect(t.keyFiles()).toHaveLength(1);
  });

  it("moved to another repository creates a hook there, then removes the old one", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    const moved = await t.github.connect(id, { repo: "acme/app" });
    expect(t.gh.hooks(REPO)).toHaveLength(0);
    expect(t.gh.hooks("acme/app")).toHaveLength(1);
    expect(moved.left).toEqual([]);
    expect(t.signatureOf(id)).toMatchObject({
      repo: "acme/app",
      hook: { repo: "acme/app", id: t.gh.hooks("acme/app")[0]!.id },
    });
  });

  it("moved while the old repository refuses removal says which hook stayed", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    t.gh.intercept((call) =>
      call.method === "DELETE" ? ghRefusal(403, "Resource not accessible") : undefined,
    );
    const moved = await t.github.connect(id, { repo: "acme/app" });
    expect(moved.left).toEqual([{ repo: REPO, reason: "Resource not accessible" }]);
  });

  it("keeps the hook it had when GitHub refuses the change, and changes that hook on the next try", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    const { keyId } = t.signatureOf(id);
    const stop = t.gh.intercept((call) =>
      call.method === "PATCH" ? ghRefusal(500, "Server Error") : undefined,
    );
    await expect(t.github.connect(id, {})).rejects.toThrow(
      agentText.github.refused("Server Error"),
    );
    expect(t.signatureOf(id).hook).toEqual({ repo: REPO, id: hook!.id, keyId });
    stop();
    await t.github.connect(id, {});
    expect(t.gh.hooks(REPO).map((each) => each.id)).toEqual([hook!.id]);
    expect(await t.github.release(id, t.signatureOf(id))).toEqual([]);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("finds the hook GitHub made for a call whose answer was lost, and does not make a second", async () => {
    const t = setup();
    const id = t.routine();
    const stop = t.gh.intercept((call) => {
      if (call.method !== "POST") return undefined;
      const body = JSON.parse(call.input!) as Omit<FakeHook, "id">;
      t.gh.addHook(REPO, body);
      return { code: null, stdout: "", stderr: "", timedOut: true };
    });
    await expect(t.github.connect(id, {})).rejects.toThrow(
      agentText.github.refused(agentText.github.noAnswer),
    );
    expect(t.signatureOf(id).hook).toBeNull();
    stop();
    await t.github.connect(id, {});
    const hooks = t.gh.hooks(REPO);
    expect(hooks).toHaveLength(1);
    expect(t.signatureOf(id).hook).toEqual({
      repo: REPO,
      id: hooks[0]!.id,
      keyId: t.signatureOf(id).keyId,
    });
    expect(await t.status(t.send(hooks[0]!, "issues", ISSUE))).toBe("sample");
  });

  it("leaves other hooks of the repository alone and removes extra hooks of its own", async () => {
    const t = setup();
    const id = t.routine();
    const foreign = t.gh.addHook(REPO, {
      events: ["push"],
      active: true,
      config: { url: "https://ci.example.com/hook" },
    });
    const stray = t.gh.addHook(REPO, {
      events: ["issues"],
      active: true,
      config: { url: `${HOOKS_ADDRESS}/${id}/old-token` },
    });
    t.gh.addHook(REPO, {
      events: ["issues"],
      active: true,
      config: { url: `${HOOKS_ADDRESS}/${id}/older-token` },
    });
    await t.github.connect(id, {});
    expect(t.gh.hooks(REPO).map((hook) => hook.id)).toEqual([foreign.id, stray.id]);
    expect(t.gh.hooks(REPO)[0]!.config.url).toBe("https://ci.example.com/hook");
  });

  it("run twice at once, or renamed while GitHub answers, ends with one hook carrying the current address", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    let resume!: () => void;
    const held = new Promise<void>((done) => (resume = done));
    let first = true;
    const stop = t.gh.intercept(async (call) => {
      if (call.method !== "PATCH" || !first) return undefined;
      first = false;
      await held;
      return undefined;
    });
    const slow = t.github.connect(id, {});
    const quick = t.github.connect(id, {});
    await new Promise((done) => setTimeout(done, 0));
    updateRoutine(t.store, id, { name: "Renamed" }, t.clock.now);
    resume();
    await Promise.all([slow, quick]);
    stop();
    const hooks = t.gh.hooks(REPO);
    expect(hooks).toHaveLength(1);
    expect(t.signatureOf(id).hook).toMatchObject({ repo: REPO, id: hooks[0]!.id });
    expect(isConnected(t.signatureOf(id))).toBe(true);
    expect(t.keys.read(id, t.signatureOf(id).keyId)).toBe(hooks[0]!.config.secret);
    expect(await t.status(t.send(hooks[0]!, "issues", ISSUE))).toBe("sample");
  });

  it("deleted while GitHub answers removes the hook it just made", async () => {
    const t = setup();
    const id = t.routine();
    t.gh.intercept((call) => {
      if (call.method === "POST") deleteRoutine(t.store, id);
      return undefined;
    });
    await expect(t.github.connect(id, {})).rejects.toThrow(agentText.github.changedMeanwhile);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("left removes the hook after the change; a hook GitHub no longer has counts as removed", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    const signature = t.signatureOf(id);
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([]);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
    expect(await t.github.release(id, signature)).toEqual([]);
  });

  it("removal GitHub refuses is reported with the repository", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    t.gh.intercept((call) =>
      call.method === "DELETE" ? ghRefusal(403, "Must have admin rights") : undefined,
    );
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([{ repo: REPO, reason: "Must have admin rights" }]);
    expect(t.warnings.join("\n")).toContain(REPO);
  });

  it("removal from a repository the login can no longer see is reported, not taken for done", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    t.gh.intercept((call) =>
      call.path.startsWith(`/repos/${REPO}/hooks`) ? ghRefusal(404, "Not Found") : undefined,
    );
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([{ repo: REPO, reason: "Not Found" }]);
  });

  it("a removal GitHub answers with 404 counts only once the repository's list lacks the hook", async () => {
    const t = setup();
    const id = t.routine();
    await t.github.connect(id, {});
    const refuseDelete = t.gh.intercept((call) =>
      call.method === "DELETE" ? ghRefusal(404, "Not Found") : undefined,
    );
    expect(await t.github.release(id, t.signatureOf(id))).toEqual([
      { repo: REPO, reason: "Not Found" },
    ]);
    expect(t.gh.hooks(REPO)).toHaveLength(1);

    let lists = 0;
    const refuseSecondList = t.gh.intercept((call) =>
      call.method === "GET" && call.path.startsWith(`/repos/${REPO}/hooks`) && ++lists > 1
        ? ghRefusal(404, "Not Found")
        : undefined,
    );
    expect(await t.github.release(id, t.signatureOf(id))).toEqual([
      { repo: REPO, reason: "Not Found" },
    ]);
    refuseSecondList();
    refuseDelete();

    t.gh.intercept((call) => {
      if (call.method !== "DELETE") return undefined;
      for (const hook of t.gh.hooks(REPO)) t.gh.removeHook(REPO, hook.id);
      return ghRefusal(404, "Not Found");
    });
    expect(await t.github.release(id, t.signatureOf(id))).toEqual([]);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("a second failed move keeps the repository the first one left, and deletion clears both", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    const lose = t.gh.intercept((call) => {
      if (call.method !== "POST") return undefined;
      t.gh.addHook("acme/app", JSON.parse(call.input!) as Omit<FakeHook, "id">);
      return { code: null, stdout: "", stderr: "", timedOut: true };
    });
    await expect(t.github.connect(id, { repo: "acme/app" })).rejects.toThrow(
      agentText.github.refused(agentText.github.noAnswer),
    );
    lose();
    const refusePatch = t.gh.intercept((call) =>
      call.method === "PATCH" ? ghRefusal(422, "Validation Failed") : undefined,
    );
    await expect(t.github.connect(id, { repo: REPO })).rejects.toThrow("Validation Failed");
    refusePatch();
    expect(t.gh.hooks("acme/app")).toHaveLength(1);
    expect(t.gh.hooks(REPO)).toHaveLength(1);
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([]);
    expect(t.gh.hooks("acme/app")).toHaveLength(0);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("an old hook a move could not remove is tried again when the routine is deleted", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    const refuse = t.gh.intercept((call) =>
      call.method === "DELETE" && call.path.startsWith(`/repos/${REPO}/`)
        ? ghRefusal(403, "Must have admin rights")
        : undefined,
    );
    const moved = await t.github.connect(id, { repo: "acme/app" });
    expect(moved.left).toEqual([{ repo: REPO, reason: "Must have admin rights" }]);
    expect(t.signatureOf(id)).toMatchObject({ repo: "acme/app", leaving: [REPO] });
    refuse();
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([]);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
    expect(t.gh.hooks("acme/app")).toHaveLength(0);
  });

  it("a move that cleared the old repository forgets it", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    await t.github.connect(id, { repo: "acme/app" });
    expect(t.signatureOf(id)).toMatchObject({ repo: "acme/app", leaving: [] });
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("deleted after a call whose answer was lost removes the hook GitHub made, also when moving", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine();
    await t.github.connect(id, {});
    const lose = t.gh.intercept((call) => {
      if (call.method !== "POST") return undefined;
      t.gh.addHook("acme/app", JSON.parse(call.input!) as Omit<FakeHook, "id">);
      return { code: null, stdout: "", stderr: "", timedOut: true };
    });
    await expect(t.github.connect(id, { repo: "acme/app" })).rejects.toThrow(
      agentText.github.refused(agentText.github.noAnswer),
    );
    lose();
    expect(t.gh.hooks("acme/app")).toHaveLength(1);
    expect(t.gh.hooks(REPO)).toHaveLength(1);
    const left = await t.github.leave(id, () => deleteRoutine(t.store, id));
    expect(left.left).toEqual([]);
    expect(t.gh.hooks("acme/app")).toHaveLength(0);
    expect(t.gh.hooks(REPO)).toHaveLength(0);
  });

  it("is not connected while GitHub holds an older key, and redelivers only once connected again", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine(LIVE);
    await t.github.connect(id, {});
    expect(isConnected(t.signatureOf(id))).toBe(true);
    const stop = t.gh.intercept((call) =>
      call.method === "POST" ? ghRefusal(422, "Hook limit reached") : undefined,
    );
    await expect(t.github.connect(id, { repo: "acme/app" })).rejects.toThrow("Hook limit reached");
    expect(t.signatureOf(id)).toMatchObject({ repo: "acme/app", hook: { repo: REPO } });
    expect(isConnected(t.signatureOf(id))).toBe(false);
    await expect(t.github.redeliver(id)).rejects.toThrow(agentText.github.notConnected);
    expect(t.gh.calls.some((call) => call.path.includes("/deliveries"))).toBe(false);
    stop();
    await t.github.connect(id, {});
    expect(isConnected(t.signatureOf(id))).toBe(true);
    expect(await t.github.redeliver(id)).toEqual({ asked: 0, notAccepted: 0, left: 0 });
    expect(t.gh.calls.find((call) => call.path.includes("/deliveries"))!.path).toContain(
      "/repos/acme/app/",
    );
  });

  it("knows GitHub's test event arrived when the routine is live, without a sample or a run", async () => {
    const t = setup();
    t.pinging();
    const id = t.routine(LIVE);
    const connected = await t.github.connect(id, {});
    expect(connected.pinged).toBe(true);
    expect(countsOn(t.store, id, t.clock.now)).toMatchObject({ filtered: 1 });
    expect(samplesOf(t.store, id, t.clock.now)).toEqual([]);
    expect(runsOf(t.store, id)).toEqual([]);
  });

  it("does not take an earlier connection's test event for this one", async () => {
    const t = setup();
    const id = t.routine(LIVE);
    await t.github.connect(id, {});
    const [hook] = t.gh.hooks(REPO);
    expect(await t.status(t.send(hook!, "ping", '{"zen":"Hi"}'))).toBe("filtered");
    t.clock.now += 1000;
    expect((await t.github.connect(id, {})).pinged).toBe(false);
  });
});

describe("deliveries sent again", () => {
  const at = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();

  it("asks once per delivery that never got through and still could, after reading every page", async () => {
    const t = setup();
    const id = t.routine(LIVE);
    await t.github.connect(id, {});
    const hook = t.signatureOf(id).hook!;
    t.gh.deliveries(hook.id, [
      [
        { id: 1, guid: "a", delivered_at: at(5), status_code: 502 },
        { id: 2, guid: "b", delivered_at: at(4), status_code: 200 },
        { id: 3, guid: "c", delivered_at: at(3), status_code: 404 },
        { id: 4, guid: "d", delivered_at: at(2), status_code: 413 },
      ],
      [
        { id: 5, guid: "a", delivered_at: at(1), status_code: 0 },
        { id: 6, guid: "b", delivered_at: at(6), status_code: 500 },
        { id: 7, guid: "e", delivered_at: at(80), status_code: 500 },
        { id: 8, guid: "f", delivered_at: at(2), status_code: 429 },
      ],
    ]);
    t.gh.intercept((call) =>
      call.path.endsWith("/8/attempts") ? ghRefusal(422, "Too late") : undefined,
    );
    expect(await t.github.redeliver(id)).toEqual({ asked: 1, notAccepted: 1, left: 2 });
    expect(t.gh.redelivered).toEqual([5]);
    const read = t.gh.calls.findIndex((call) => call.path.includes("/deliveries?"));
    const posted = t.gh.calls.findIndex((call) => call.path.endsWith("/attempts"));
    expect(t.gh.calls[read]!.args).toContain("--paginate");
    expect(read).toBeLessThan(posted);
  });

  it("waits for a connection or deletion of the routine running meanwhile, and the other way round", async () => {
    const t = setup();
    t.gh.repo("acme/app");
    const id = t.routine(LIVE);
    await t.github.connect(id, {});
    const old = t.signatureOf(id).hook!;
    t.gh.deliveries(old.id, [[{ id: 9, guid: "x", delivered_at: at(1), status_code: 502 }]]);
    let resume!: () => void;
    const held = new Promise<void>((done) => (resume = done));
    const stop = t.gh.intercept(async (call) => {
      if (call.path.includes("/deliveries?")) await held;
      return undefined;
    });
    const redelivery = t.github.redeliver(id);
    const move = t.github.connect(id, { repo: "acme/app" });
    await new Promise((done) => setTimeout(done, 0));
    expect(t.gh.calls.some((call) => call.path.startsWith("/repos/acme/app"))).toBe(false);
    resume();
    expect(await redelivery).toEqual({ asked: 1, notAccepted: 0, left: 0 });
    await move;
    stop();
    const posted = t.gh.calls.findIndex((call) => call.path.endsWith("/attempts"));
    const moved = t.gh.calls.findIndex((call) => call.path.startsWith("/repos/acme/app"));
    expect(t.gh.calls[posted]!.path).toBe(`/repos/${REPO}/hooks/${old.id}/deliveries/9/attempts`);
    expect(posted).toBeLessThan(moved);
  });

  it("is refused for a routine with no hook", async () => {
    const t = setup();
    const id = t.routine(LIVE);
    await expect(t.github.redeliver(id)).rejects.toThrow(agentText.github.notConnected);
  });
});

describe("the gh runner's answers", () => {
  it("read GitHub's status and message, without our address", async () => {
    const api = gitHubApi(async () => ({
      code: 1,
      stdout: JSON.stringify({
        message: `Validation failed: ${HOOKS_ADDRESS}/rtn_0123456789abcdef/secret-token exists`,
        status: "422",
      }),
      stderr: "",
    }));
    const error = await api("POST", "/repos/acme/site/hooks", {}).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ status: 422, message: "Validation failed: [address] exists" });
  });

  it("say so when gh is not installed or does not answer", async () => {
    await expect(
      gitHubApi(async () => ({ code: null, stdout: "", stderr: "", missing: true }))("GET", "/x"),
    ).rejects.toThrow(agentText.github.noGh);
    await expect(
      gitHubApi(async () => ({ code: null, stdout: "", stderr: "", timedOut: true }))("GET", "/x"),
    ).rejects.toThrow(agentText.github.noAnswer);
  });

  it("are cut short", () => {
    expect(gitHubMessage("x".repeat(500))).toHaveLength(201);
  });
});
