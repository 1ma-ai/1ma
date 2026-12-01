import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { memoryHostContract } from "./contract.js";
import {
  createGate,
  freeBytes,
  hostLabel,
  isNewTurnOnHost,
  READING_GRACE_MS,
  type Answer,
  type DispatchQuestion,
  type GateSettings,
  type RunningThread,
  type Sample,
} from "./gate.js";
import { withDeadline } from "./deadline.js";
import { createSampler, READ_TIMEOUT_MS } from "./sampler.js";
import { strings } from "./strings.js";

export const SAMPLER_NAME = "memory-sampler";

const SERVER_TIMEOUT_MS = 2_000;
const MAX_STATUS_HOSTS = 50;

const DEFAULTS = { enabled: true, reserveMb: 600, pressurePercent: 10, minRunning: 1 };
const reserveMbSchema = z.number().int().min(64).max(65536);
const pressurePercentSchema = z.number().int().min(1).max(100);
const minRunningSchema = z.number().int().min(0).max(100);

const storedSettingsSchema = z.object({
  enabled: z.boolean().catch(DEFAULTS.enabled),
  reserveMb: reserveMbSchema.catch(DEFAULTS.reserveMb),
  pressurePercent: pressurePercentSchema.catch(DEFAULTS.pressurePercent),
  minRunning: minRunningSchema.catch(DEFAULTS.minRunning),
});

type StoredSettings = z.infer<typeof storedSettingsSchema>;

function gateSettings(stored: StoredSettings): GateSettings {
  return {
    enabled: stored.enabled,
    reserveBytes: stored.reserveMb * 2 ** 20,
    pressurePercent: stored.pressurePercent,
    minRunning: stored.minRunning,
  };
}

/** A queued row whose wait this plugin holds. */
interface HeldRow {
  id: string;
  threadId: string;
}

const monotonic = () => performance.now();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readingLine(sample: Sample | undefined, neededBytes: number): string {
  if (sample === undefined || sample.reading === null) return strings.statusNoReading;
  if (!sample.reading.supported) return strings.statusUnsupported;
  return strings.statusReading(
    freeBytes(sample.reading),
    neededBytes,
    sample.reading.pressureFullAvg10,
    Math.max(0, Math.round((monotonic() - sample.takenAt) / 1000)),
    sample.reading.outer,
  );
}

export default function plugin(bb: BbPluginApi): void {
  const settings = bb.settings.define({
    enabled: {
      type: "boolean",
      label: strings.enabledLabel,
      description: strings.enabledDescription,
      default: DEFAULTS.enabled,
    },
    reserveMb: {
      type: "number",
      label: strings.reserveMbLabel,
      description: strings.reserveMbDescription,
      experimental_schema: reserveMbSchema,
      default: DEFAULTS.reserveMb,
    },
    pressurePercent: {
      type: "number",
      label: strings.pressurePercentLabel,
      description: strings.pressurePercentDescription,
      experimental_schema: pressurePercentSchema,
      default: DEFAULTS.pressurePercent,
    },
    minRunning: {
      type: "number",
      label: strings.minRunningLabel,
      description: strings.minRunningDescription,
      experimental_schema: minRunningSchema,
      default: DEFAULTS.minRunning,
    },
  });
  const lifetime = new AbortController();
  bb.onDispose(() => lifetime.abort());
  const client = bb.hosts.experimental_client({ contract: memoryHostContract });
  const gate = createGate(monotonic);
  const sampler = createSampler({
    now: monotonic,
    connectedHosts: async (signal) =>
      (await bb.sdk.hosts.list({ signal }))
        .filter((host) => host.status === "connected")
        .map((host) => ({ id: host.id, name: host.name })),
    read: (hostId, signal) =>
      client.call("readMemory", null, { hostId, signal, timeoutMs: READ_TIMEOUT_MS }),
    warn: (message) => bb.log.warn(message),
    changed: () => reconsider(),
  });
  const waitHolder = `plugin:${bb.pluginId}` as const;
  // The sampler service: bb does not start a service again whose start
  // returned, and starts a crashed one again only after a pause.
  let samplerState: "not-started" | "running" | "stopped" = "not-started";
  // The machine of each thread, as the hook last saw it.
  const hostOf = new Map<string, string>();
  // The ids of the rows held in the last list read.
  let known = new Set<string>();

  async function currentSettings(): Promise<StoredSettings> {
    return storedSettingsSchema.parse(await settings.get());
  }

  async function runningThreads(): Promise<RunningThread[]> {
    const running = await withDeadline(
      (signal) => bb.sdk.threads.listRunning({ signal }),
      lifetime.signal,
      SERVER_TIMEOUT_MS,
    ).answer;
    return running.map((thread) => ({ id: thread.id, hostId: thread.hostId }));
  }

  async function heldRows(): Promise<HeldRow[]> {
    const rows = await withDeadline(
      (signal) => bb.sdk.threads.queue.list({ waitHolder, signal }),
      lifetime.signal,
      SERVER_TIMEOUT_MS,
    ).answer;
    return rows.map((row) => ({ id: row.id, threadId: row.threadId }));
  }

  function machineView(hostId: string) {
    return {
      sample: sampler.get(hostId),
      unreadableFrom: sampler.unreadableFrom(hostId),
      samplerStopped: samplerState === "stopped",
    };
  }

  function noteReadings(host: string, readings: Answer["readings"]): void {
    if (readings === "lost") bb.log.warn(strings.logReadingsLost(host, READING_GRACE_MS / 1000));
    if (readings === "back") bb.log.info(strings.logReadingsBack(host));
  }

  // Each failure is warned about once until the call works again. The hook
  // and the check of held messages ask the server the same things, so they
  // share one streak.
  let recheckFailing = false;
  let checkFailing = false;

  function checkFailed(message: string): void {
    if (!checkFailing) bb.log.warn(message);
    checkFailing = true;
  }

  async function recheck(): Promise<void> {
    if (lifetime.signal.aborted) return;
    try {
      await bb.experimental_hooks.recheck("message.dispatch");
      recheckFailing = false;
    } catch (error) {
      if (!lifetime.signal.aborted && !recheckFailing)
        bb.log.warn(strings.logRecheckFailed(errorMessage(error)));
      recheckFailing = true;
    }
  }

  /** Whether one of the held messages would go ahead now, or its machine is not known. */
  async function someDue(rows: readonly HeldRow[]): Promise<boolean> {
    const [stored, running] = await Promise.all([currentSettings(), runningThreads()]);
    const current = gateSettings(stored);
    for (const threadId of new Set(rows.map((row) => row.threadId))) {
      const hostId = hostOf.get(threadId);
      if (hostId === undefined) return true;
      const verdict = gate.preview({
        question: {
          attempt: "start-turn",
          threadId,
          threadStatus: "idle",
          host: { id: hostId, name: hostId },
          rows: [],
        },
        settings: current,
        ...machineView(hostId),
        running,
      });
      if (verdict.action === "proceed") return true;
    }
    return false;
  }

  async function reconsiderOnce(): Promise<void> {
    for (const hostId of gate.readingsBack(sampler))
      noteReadings(hostLabel({ id: hostId, name: sampler.name(hostId) ?? "" }), "back");
    let due: boolean;
    try {
      const rows = await heldRows();
      known = new Set(rows.map((row) => row.id));
      const holding = new Set(rows.map((row) => row.threadId));
      for (const threadId of hostOf.keys()) if (!holding.has(threadId)) hostOf.delete(threadId);
      due = rows.length > 0 && (await someDue(rows));
      checkFailing = false;
    } catch (error) {
      if (lifetime.signal.aborted) return;
      // The hook lets turns through when it cannot check; the held ones get the same chance.
      checkFailed(strings.logReconsiderFailed(errorMessage(error)));
      due = true;
    }
    if (due && !lifetime.signal.aborted) await recheck();
  }

  let reconsidering = false;
  let reconsiderAgain = false;

  /** Asks core to re-attempt held messages when one of them would go ahead now. */
  function reconsider(): void {
    if (lifetime.signal.aborted) return;
    if (reconsidering) {
      reconsiderAgain = true;
      return;
    }
    reconsidering = true;
    void (async () => {
      try {
        do {
          reconsiderAgain = false;
          await reconsiderOnce();
        } while (reconsiderAgain && !lifetime.signal.aborted);
      } finally {
        reconsidering = false;
      }
    })();
  }

  // Core's own drain at the end of a turn leaves held messages out, and an
  // ended turn frees memory and a chat: every thread that ends is a reason to look.
  function threadEnded(threadId: string, removed: boolean): void {
    gate.ended(threadId);
    if (removed) hostOf.delete(threadId);
    if (known.size > 0) sampler.requestRefresh();
    reconsider();
  }

  bb.background.service(SAMPLER_NAME, {
    async start(signal) {
      samplerState = "running";
      const unsubscribe = bb.sdk.subscribe({
        event: "host:changed",
        callback: (event) => {
          if (!event.changes.includes("host-connected")) return;
          if (event.id === undefined) sampler.requestRefresh();
          else sampler.reconnected(event.id);
        },
      });
      try {
        await sampler.run(signal);
      } finally {
        unsubscribe();
        if (!lifetime.signal.aborted) {
          samplerState = "stopped";
          bb.log.warn(strings.logSamplerStopped);
          reconsider();
        }
      }
    },
  });

  settings.onChange(() => reconsider());
  bb.events.on("thread.idle", ({ thread }) => threadEnded(thread.id, false));
  bb.events.on("thread.failed", ({ thread }) => threadEnded(thread.id, false));
  bb.events.on("thread.archived", ({ thread }) => threadEnded(thread.id, true));
  bb.events.on("thread.deleted", ({ thread }) => threadEnded(thread.id, true));
  bb.events.on("thread.active", ({ thread }) => gate.active(thread.id));
  bb.events.on("message.queued", ({ entry }) => {
    gate.queued(entry.threadId, entry.id);
    const wait = entry.waitingOn;
    if (wait?.kind !== "plugin" || wait.pluginId !== bb.pluginId || known.has(entry.id)) return;
    // A row newly held, perhaps stored after slow later hooks. A row already
    // known is a re-attempt put back, and must not cause the next one.
    known.add(entry.id);
    reconsider();
  });

  bb.experimental_hooks.on("message.dispatch", async (context) => {
    const threadId = context.thread.id;
    if (context.host !== null) hostOf.set(threadId, context.host.id);
    try {
      const question: DispatchQuestion = {
        attempt: context.attempt,
        threadId,
        threadStatus: context.thread.status,
        host: context.host === null ? null : { id: context.host.id, name: context.host.name },
        rows: context.queuedMessages.map((row) => row.id),
      };
      if (!isNewTurnOnHost(question)) return { action: "proceed" };
      const stored = await currentSettings();
      if (!stored.enabled) return { action: "proceed" };
      const running = await runningThreads();
      checkFailing = false;
      const answer = gate.answer({
        question,
        settings: gateSettings(stored),
        ...machineView(question.host.id),
        running,
      });
      noteReadings(hostLabel(question.host), answer.readings);
      if (answer.action === "proceed") return { action: "proceed" };
      if (answer.why === "no-reading") sampler.requestRefresh();
      return { action: "wait", reason: answer.reason };
    } catch (error) {
      if (!lifetime.signal.aborted) checkFailed(strings.logCheckFailed(errorMessage(error)));
      return { action: "proceed" };
    }
  });

  bb.cli.register(
    defineCli({
      name: "memory-gate",
      summary: strings.cliSummary,
      description: strings.cliDescription,
      commands: {
        status: cliCommand({
          summary: strings.statusSummary,
          options: { json: { type: "boolean", description: strings.jsonOption } },
          async run(input) {
            const stored = await currentSettings();
            const [hosts, listed, held] = await Promise.all([
              bb.sdk.hosts.list(),
              bb.sdk.threads.listRunning(),
              heldRows().then(
                (rows) => ({ rows }),
                (error: unknown) => ({ error: errorMessage(error) }),
              ),
            ]);
            const running = listed.map((thread) => ({ id: thread.id, hostId: thread.hostId }));
            const heldOn = (hostId: string | undefined) =>
              "rows" in held
                ? held.rows.filter((row) => hostOf.get(row.threadId) === hostId).length
                : null;
            const hiddenHosts = Math.max(0, hosts.length - MAX_STATUS_HOSTS);
            const shown = hosts.slice(0, MAX_STATUS_HOSTS).map((host) => {
              const gateHost = { id: host.id, name: hostLabel({ id: host.id, name: host.name }) };
              const view = machineView(host.id);
              const verdict = gate.preview({
                question: {
                  attempt: "start-turn",
                  threadId: "",
                  threadStatus: "idle",
                  host: gateHost,
                  rows: [],
                },
                settings: gateSettings(stored),
                ...view,
                running,
              });
              return {
                host: gateHost,
                status: host.status,
                sample: view.sample,
                neededBytes: gate.neededBytes(host.id, gateSettings(stored), running),
                heldMessages: heldOn(host.id),
                verdict,
              };
            });
            const heldElsewhere = heldOn(undefined);
            if (input.options.json)
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  settings: stored,
                  hosts: shown.map(
                    ({ host, status, sample, neededBytes, heldMessages, verdict }) => ({
                      id: host.id,
                      name: host.name,
                      status,
                      reading: sample?.reading ?? null,
                      ageMs:
                        sample === undefined || sample.reading === null
                          ? null
                          : Math.round(monotonic() - sample.takenAt),
                      neededBytes,
                      heldMessages,
                      answer:
                        verdict.action === "proceed"
                          ? { action: "start", why: verdict.why }
                          : { action: "wait", why: verdict.why, reason: verdict.reason },
                    }),
                  ),
                  hiddenHosts,
                  heldMessages: "rows" in held ? held.rows.length : null,
                  heldMessagesMachineUnknown: heldElsewhere,
                  heldMessagesError: "error" in held ? held.error : null,
                }),
              };
            const lines = shown.map(
              ({ host, status, sample, neededBytes, heldMessages, verdict }) =>
                strings.statusHostLine(
                  host.name,
                  status,
                  readingLine(sample, neededBytes),
                  verdict.action === "wait"
                    ? strings.statusWait(verdict.reason)
                    : verdict.why === "reading-unavailable"
                      ? strings.statusStartUnchecked
                      : verdict.why === "sampler-stopped"
                        ? strings.statusStartSamplerStopped
                        : strings.statusStart,
                  heldMessages === null
                    ? strings.statusHeldUnknown
                    : strings.statusHeld(heldMessages),
                ),
            );
            return {
              exitCode: 0,
              stdout: [
                strings.statusSettings(
                  stored.enabled,
                  stored.reserveMb,
                  stored.pressurePercent,
                  stored.minRunning,
                ),
                ...(lines.length === 0 ? [strings.statusNoHosts] : lines),
                ...(hiddenHosts > 0 ? [strings.statusMoreHosts(hiddenHosts)] : []),
                ...("error" in held ? [strings.statusHeldUnavailable(held.error)] : []),
                ...(heldElsewhere !== null && heldElsewhere > 0
                  ? [strings.statusHeldElsewhere(heldElsewhere)]
                  : []),
              ].join("\n"),
            };
          },
        }),
      },
    }),
  );
}
