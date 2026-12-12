import { z } from "zod";
import type Database from "better-sqlite3";
import { registerRelease } from "./src/release/plugin.js";
import { LandingStore } from "./src/release/store.js";
import { recordPath } from "./src/release/install-record.mjs";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { PluginSettings } from "./src/admission.js";
import { type BotGate, isBotChat } from "./src/bot.js";
import { READ_TOOLS, registerBotReadTools } from "./src/bot-tools.js";
import {
  BOTS_PLUGIN_ID,
  type CoworkerSource,
  isCoworkerTask,
  mayBeCoworkerTask,
} from "./src/coworker.js";
import { RELEASE_AGENT_TOOLS, registerReleaseAgentTools } from "./src/release/agent-tools.js";
import { claimSelection, registerClaimTool } from "./src/claim-tool.js";
import { createLocalExecutor } from "./src/executors/local.js";
import {
  type GhApi,
  type GitHubReader,
  type LandingReads,
  createGitHubReader,
} from "./src/github/reader.js";
import { hostContract } from "./src/host-contract.js";
import { createRemoteHttpExecutor } from "./src/executors/remote-http.js";
import {
  RelayCaller,
  type MarkedWrite,
  releaseDirtyWrites,
  unmarked,
  writeMarked,
} from "./src/relay/caller.js";
import { RELAY_METHOD, relayRpcContract } from "./src/relay/contract.js";
import { RelayControl, enrollRelayPeers } from "./src/relay/control.js";
import { createRelayedExecutor } from "./src/relay/executor.js";
import { ownerLanguage } from "./src/owner-language.js";
import type { Executor, ServerId } from "./src/observation.js";
import { settleLocalName } from "./src/local-name.js";
import { type GitHubPassState, runPass } from "./src/pass.js";
import { FULL_SCOPE, PassRunner, threadScope } from "./src/pass-runner.js";
import { randomUUID } from "node:crypto";
import {
  AMBIGUOUS_KIND,
  NOTICE_KIND,
  START_KIND,
  UNKNOWN_KIND,
  ambiguousKind,
  noticeKind,
  REVIVED_KIND,
  revivedKind,
  runActions,
  type ProposalOwner,
  retireForeignProposals,
  startKind,
  unknownKind,
} from "./src/action-runner.js";
import { ActionStore } from "./src/actions.js";
import { createBackground } from "./src/background.js";
import { QUESTIONS_TAG, questionRpcContract } from "./src/card.js";
import { QuestionDispatcher } from "./src/dispatcher.js";
import {
  BYPASS_KIND,
  bypassKind,
  JOURNAL_STATE_KEY,
  ROLLBACK_KIND,
  type JournalObservation,
  type ReadJournal,
  mainWatchRows,
  rollbackKind,
  runMainWatch,
} from "./src/main-watch.js";
import { runSteps } from "./src/pass-steps.js";
import { RESULT_KIND, runReports } from "./src/reports.js";
import { START_TOOL, registerStartTool } from "./src/start-tool.js";
import { UNLINKED_KIND, askAboutUnlinked, unlinkedKind } from "./src/kinds/unlinked-pr.js";
import { CONFLICT_KIND, askAboutConflicts, conflictKind } from "./src/kinds/pr-conflict.js";
import { PrStore } from "./src/pr-store.js";
import { type QuestionKind, QuestionStore } from "./src/questions.js";
import { GitHubGate } from "./src/github/gate.js";
import { repoFromRemoteUrl } from "./src/github/names.js";
import { isWatchedRepo, repoPolicy } from "./src/repos.js";
import { MIGRATIONS } from "./src/schema.js";
import { type Config, defineSettings, reposProblem, toConfig } from "./src/settings.js";
import { Store } from "./src/store.js";
import { strings } from "./strings.js";
import { workRpcContract, workRpcHandlers } from "./src/work-rpc.js";

export const PASS_SCHEDULE_NAME = "pass";
export const PASS_SCHEDULE_CRON = "* * * * *";
export const STARTUP_SERVICE_NAME = "startup-pass";
export const RELAY_SCHEDULE_NAME = "relay";
const RELAY_TIMEOUT_MS = 50_000;

export const GITHUB_STATE_KEY = "github-pass";

export interface SuperagentOptions {
  readonly executors?: (
    config: Config,
    bb: BbPluginApi,
    localName: ServerId,
    db: Database.Database,
  ) => readonly Executor[];
  readonly fetch?: typeof fetch;
  readonly gh?: (bb: BbPluginApi) => GhApi;
  readonly readJournal?: (bb: BbPluginApi) => ReadJournal;
}

function primaryHost(bb: BbPluginApi): (signal: AbortSignal) => Promise<string | null> {
  let hostId: string | null = null;
  return async (signal) => {
    if (hostId === null) hostId = (await bb.sdk.system.config({ signal })).primaryHostId;
    return hostId;
  };
}

type HostClient = ReturnType<typeof hostClient>;

function hostClient(bb: BbPluginApi) {
  return bb.hosts.experimental_client({ contract: hostContract });
}

export function hostJournal(bb: BbPluginApi, host: HostClient): ReadJournal {
  const hostId = primaryHost(bb);
  return async (signal) => {
    const id = await hostId(signal);
    if (id === null)
      return {
        status: "error",
        message: "this server has no primary machine to read the journal on",
      };
    return host.call("readJournal", {}, { hostId: id, signal });
  };
}

export function hostGh(bb: BbPluginApi, host: HostClient): GhApi {
  const hostId = primaryHost(bb);
  return async (request, signal) => {
    const id = await hostId(signal);
    if (id === null)
      return { status: "error", message: "this server has no primary machine to run gh on" };
    return host.call("gh", request, { hostId: id, signal });
  };
}

// The peers that may call this control in: never one under this server's own name.
export function relayPeersOf(config: Config, localName: ServerId): ReadonlyMap<string, string> {
  if (config.role !== "control" || config.peerTransport !== "relay") return new Map();
  return new Map([...config.relayPeers].filter(([name]) => name !== localName));
}

export function defaultExecutors(
  config: Config,
  bb: BbPluginApi,
  localName: ServerId,
  db: Database.Database,
): readonly Executor[] {
  const local = createLocalExecutor(bb.sdk, localName);
  if (config.peerTransport === "relay")
    return [
      local,
      ...[...relayPeersOf(config, localName).keys()].map((name) => createRelayedExecutor(db, name)),
    ];
  const peer = config.peerServerName;
  if (config.linuxServerUrl === null || peer === null || peer === localName) return [local];
  return [local, createRemoteHttpExecutor({ serverId: peer, baseUrl: config.linuxServerUrl })];
}

export function createPlugin(options: SuperagentOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = defineSettings(bb);
    const initial = await settings.get();
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    const landings = new LandingStore(db);
    const localFacts = () => ({
      usedLandings: landings.usedLandings(),
      usedRepos: landings.usedRepos(),
      recordPath: recordPath(process.env),
    });
    let config = toConfig(initial, localFacts());
    if (landings.bindDeploys(config.releaseTargets)) config = toConfig(initial, localFacts());
    let generation = 0;
    const warnRepos = (raw: string) => {
      const problem = reposProblem(raw);
      if (problem !== null) bb.log.warn(`watched repositories setting ignored: ${problem}`);
    };
    warnRepos(initial.repos);

    const store = new Store(db);
    const policy = () => repoPolicy(config.repos, config.excludedRepos);
    const prStore = new PrStore(db, policy);
    const host = hostClient(bb);
    const gh = options.gh?.(bb) ?? hostGh(bb, host);
    const gate = new GitHubGate(db, gh);
    const github: GitHubReader & LandingReads = createGitHubReader(gate.api());
    const passGitHub: GitHubReader = createGitHubReader(gate.api(true));
    const questions = new QuestionStore(db);
    const actions = new ActionStore(db);
    const claimant = `gen_${randomUUID()}`;
    const proposalOwner = (): ProposalOwner => ({
      chat: config.mainBotThreadId,
      control: config.role === "control",
    });
    const kinds = new Map<string, QuestionKind>([
      [UNLINKED_KIND, unlinkedKind(prStore, store)],
      [CONFLICT_KIND, conflictKind(prStore, store)],
      [
        START_KIND,
        startKind(
          actions,
          proposalOwner,
          (serverId) =>
            currentExecutors().find((executor) => executor.serverId === serverId)?.startsTasks !==
            false,
        ),
      ],
      [UNKNOWN_KIND, unknownKind(actions)],
      [AMBIGUOUS_KIND, ambiguousKind()],
      [NOTICE_KIND, noticeKind()],
      [REVIVED_KIND, revivedKind(actions)],
      [RESULT_KIND, noticeKind()],
      [BYPASS_KIND, bypassKind(db)],
      [ROLLBACK_KIND, rollbackKind(db)],
    ]);
    // The rename and the withdrawal of the cards it outdates commit together.
    const settleName = () =>
      settleLocalName(db, config.serverName, () => questions.withdrawOutdated(kinds));
    let local = settleName();
    const localName = () => local.name;
    const settingsProblems = () => [
      ...config.settingsProblems,
      ...(local.refused === null ? [] : [strings.relabelRefused(local.name, local.refused)]),
      ...(config.peerServerName === local.name ? [strings.peerNameClash(local.name)] : []),
      ...(config.role === "control" && config.relayPeers.has(local.name)
        ? [strings.relayPeerIgnored(local.name, "own")]
        : []),
    ];
    const warnSettings = () => {
      for (const problem of settingsProblems()) bb.log.warn(problem);
    };
    warnSettings();
    const readJournal = options.readJournal?.(bb) ?? hostJournal(bb, host);
    const handlers = workRpcHandlers(
      store,
      prStore,
      questions,
      () => mainWatchRows(db),
      async () => (await bb.storage.kv.get<GitHubPassState>(GITHUB_STATE_KEY)) ?? null,
      actions,
      async () => (await bb.storage.kv.get<JournalObservation>(JOURNAL_STATE_KEY)) ?? null,
      settingsProblems,
    );
    bb.rpc.register(workRpcContract, handlers);

    const lifecycle = new AbortController();
    // Renewed on every settings change: an exchange begun under the old settings stops.
    let relaySettings = new AbortController();
    const enrollPeers = () =>
      enrollRelayPeers(db, [...relayPeersOf(config, localName()).keys()], Date.now());
    const background = createBackground();
    const isActive = () => config.role === "control" && config.passEnabled;
    const dispatcher = new QuestionDispatcher({
      requestInput: (request, requestOptions) => bb.ui.requestInput(request, requestOptions),
      warn: (message) => bb.log.warn(message),
      background,
      store: questions,
      chat: () => (isActive() ? config.mainBotThreadId : null),
      now: Date.now,
      signal: lifecycle.signal,
      changed: () => bb.rpc.experimental_invalidate([QUESTIONS_TAG]),
    });
    let watchedFolders = new Map<string, Set<string>>();
    const folderKey = (projectId: string, hostId: string) => JSON.stringify([projectId, hostId]);
    const discovery = new PassRunner(
      async () => {
        const current = generation;
        const watched = policy();
        const found = new Map<string, Set<string>>();
        const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(30000)]);
        if (watched.connected.size > 0) {
          const projects = await bb.sdk.projects.list({ signal });
          for (const project of projects) {
            if (project.gitRemoteUrl !== null) continue;
            for (const source of project.sources) {
              const key = folderKey(project.id, source.hostId);
              let eligible = watchedFolders.get(key)?.has(source.path) === true;
              if (!signal.aborted) {
                try {
                  const origins = await host.call(
                    "checkoutOrigins",
                    { environmentPath: source.path },
                    { hostId: source.hostId, signal },
                  );
                  eligible = origins.some((origin) =>
                    isWatchedRepo(watched, repoFromRemoteUrl(origin)),
                  );
                } catch {
                  if (!signal.aborted) eligible = false;
                }
              }
              if (eligible) {
                const paths = found.get(key) ?? new Set<string>();
                paths.add(source.path);
                found.set(key, paths);
              }
            }
          }
        }
        if (generation === current && !lifecycle.signal.aborted) watchedFolders = found;
      },
      () => bb.log.warn("Could not refresh checkout discovery"),
      background,
    );
    settings.onChange((next) => {
      const pinned = config.mainBotThreadId;
      config = toConfig(next, localFacts());
      local = settleName();
      generation += 1;
      relaySettings.abort();
      relaySettings = new AbortController();
      enrollPeers();
      warnSettings();
      watchedFolders.clear();
      void discovery.request(FULL_SCOPE);
      warnRepos(next.repos);
      retireForeignProposals(actions, questions, proposalOwner(), Date.now());
      if (config.mainBotThreadId !== pinned) questions.moveOpenCards(config.mainBotThreadId);
      dispatcher.closeOutdated();
    });
    retireForeignProposals(actions, questions, proposalOwner(), Date.now());
    const executorsFor = options.executors ?? defaultExecutors;
    let built: { generation: number; executors: readonly Executor[] } | null = null;
    const currentExecutors = () => {
      if (built?.generation !== generation)
        built = { generation, executors: executorsFor(config, bb, localName(), db) };
      return built.executors;
    };
    const relayCalling = () =>
      config.role === "executor" &&
      config.peerTransport === "relay" &&
      config.controlServerUrl !== null &&
      config.controlToken !== null;
    // An executor marks every write of its own superagent metadata, whatever its transport and
    // credentials now: a claim made while it cannot call in still reaches the control later.
    const marked: MarkedWrite = (threadId, write) =>
      config.role === "executor"
        ? writeMarked(db, threadId, Date.now, write)
        : unmarked(threadId, write);
    releaseDirtyWrites(db);
    enrollPeers();
    const botOf = async (threadId: string, signal: AbortSignal) =>
      (
        await bb.sdk.plugins.callRpc({
          pluginId: BOTS_PLUGIN_ID,
          method: "bots.v1.forThread",
          input: { threadId },
          outputSchema: z.object({ botId: z.string() }).nullable(),
          signal,
        })
      )?.botId ?? null;
    const release = registerRelease(
      bb,
      db,
      () => config,
      currentExecutors,
      localName,
      github,
      gate,
      lifecycle.signal,
      botOf,
      marked,
    );
    const relayControl = new RelayControl(db, Date.now, (message) => bb.log.warn(message));
    bb.rpc.register(relayRpcContract, {
      [RELAY_METHOD]: (input) =>
        config.role === "control" && config.peerTransport === "relay"
          ? relayControl.exchange(input, relayPeersOf(config, localName()), (id, server, thread) =>
              release.reviews.relayedFate(id, server, thread),
            )
          : { ok: false as const, refusal: "not_relay" as const },
    });
    const relayCaller = new RelayCaller({
      db,
      local: createLocalExecutor(bb.sdk, localName()),
      thread: async (threadId, signal) => {
        const thread = await bb.sdk.threads.get({ threadId, signal });
        return { projectId: thread.projectId, providerId: thread.providerId };
      },
      writeTicket: async (threadId, key, ticket, signal) => {
        await bb.sdk.threads.updatePluginMetadata({
          threadId,
          ...(ticket ? { set: { [key]: ticket } } : { remove: [key, key + ".reply"] }),
          signal,
        });
      },
      fetch: options.fetch ?? fetch,
      now: Date.now,
      warn: (message) => bb.log.warn(message),
    });
    let relayRunning = false;
    const currentSettings = (): PluginSettings => ({
      generation,
      active: isActive(),
      policy: policy(),
      executors: new Map(currentExecutors().map((executor) => [executor.serverId, executor])),
      localServer: localName(),
    });
    const runner: PassRunner = new PassRunner(
      async (scope) => {
        const outcome = await runPass(
          {
            store,
            prStore,
            settings: currentSettings,
            github: () => passGitHub,
            mainBotThreadId: () => config.mainBotThreadId,
            recordGitHub: (state) => bb.storage.kv.set(GITHUB_STATE_KEY, state),
            afterFullPass: (now, read, observed, admit, remoteMetadata) => {
              const readLanguage = ownerLanguage(
                bb.sdk.threads.events,
                config.mainBotThreadId,
                lifecycle.signal,
              );
              return runSteps(
                [
                  [
                    "unlinked PR questions",
                    () =>
                      askAboutUnlinked(prStore, questions, read.policy, now, readLanguage, admit),
                  ],
                  [
                    "PR claim conflicts",
                    () => askAboutConflicts(prStore, questions, now, readLanguage, admit),
                  ],
                  [
                    "bot actions",
                    () =>
                      runActions({
                        actions,
                        questions,
                        readLanguage,
                        read,
                        settings: currentSettings,
                        observed,
                        claimant,
                        now: Date.now,
                        signal: lifecycle.signal,
                        warn: (message) => bb.log.warn(message),
                      }),
                  ],
                  [
                    "check of main",
                    async () => {
                      const problems = await runMainWatch({
                        db,
                        github,
                        readJournal,
                        enabled: () => config.mainCheckEnabled && admit(),
                        policy,
                        questions,
                        readLanguage,
                        now,
                        signal: lifecycle.signal,
                        recordJournal: (observation) =>
                          bb.storage.kv.set(JOURNAL_STATE_KEY, observation),
                      });
                      for (const problem of problems) bb.log.warn(problem);
                    },
                  ],
                  [
                    "task results",
                    () =>
                      runReports({
                        db,
                        store,
                        actions,
                        questions,
                        readLanguage,
                        executors: read.executors,
                        observed,
                        now: Date.now(),
                        signal: lifecycle.signal,
                        warn: (message) => bb.log.warn(message),
                        admitted: admit,
                      }),
                  ],
                  ["release reviews", () => release.pass(now, admit, remoteMetadata)],
                  ["questions", () => dispatcher.dispatch()],
                ],
                (message) => bb.log.warn(message),
                admit,
              );
            },
            now: Date.now,
            signal: lifecycle.signal,
          },
          scope,
        );
        if (outcome === "superseded" && isActive()) void runner.request(scope);
      },
      (error) =>
        bb.log.error(`pass failed: ${error instanceof Error ? error.message : String(error)}`),
      background,
    );
    bb.onDispose(async () => {
      lifecycle.abort();
      await Promise.all([runner.dispose(), discovery.dispose()]);
    });

    const isControl = () => config.role === "control";
    const afterAnswer = () => {
      if (isActive()) void runner.request(FULL_SCOPE);
    };
    bb.rpc.register(questionRpcContract, {
      "questions.v1.decide": ({ questionId, token, optionId }) => {
        const outcome = questions.answer(questionId, token, optionId, kinds, Date.now());
        if (outcome === "applied") afterAnswer();
        dispatcher.dispatch();
        return { outcome };
      },
      "questions.v1.state": ({ questionId, token }) => questions.cardState(questionId, token),
    });

    bb.background.schedule(PASS_SCHEDULE_NAME, PASS_SCHEDULE_CRON, async () => {
      await Promise.all([discovery.request(FULL_SCOPE), isActive() && runner.request(FULL_SCOPE)]);
    });

    // Runs every minute but calls only while this server is a relay caller.
    bb.background.schedule(RELAY_SCHEDULE_NAME, PASS_SCHEDULE_CRON, async () => {
      if (relayRunning || !relayCalling()) return;
      const url = config.controlServerUrl;
      const token = config.controlToken;
      if (url === null || token === null) return;
      relayRunning = true;
      const changed = relaySettings.signal;
      try {
        await relayCaller.exchange(
          { server: localName(), url, token },
          AbortSignal.any([lifecycle.signal, changed, AbortSignal.timeout(RELAY_TIMEOUT_MS)]),
        );
      } catch (error) {
        if (!lifecycle.signal.aborted && !changed.aborted)
          bb.log.warn(
            `relay exchange stopped: ${error instanceof Error ? error.message : String(error)}`,
          );
      } finally {
        relayRunning = false;
      }
    });

    bb.background.service(STARTUP_SERVICE_NAME, {
      async start(signal) {
        await Promise.all([
          discovery.request(FULL_SCOPE),
          isActive() && runner.request(FULL_SCOPE),
        ]);
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });

    const onLocalThread = ({ thread }: { thread: { id: string } }) => {
      if (!isActive()) return;
      void runner.request(threadScope(localName(), thread.id));
    };
    bb.events.on("thread.created", onLocalThread);
    bb.events.on("thread.idle", onLocalThread);
    bb.events.on("thread.failed", (event) => {
      if (isActive()) {
        release.reviews.failed(event.thread.id, event.error ?? "thread_failed");
        release.incidents.failed(event.thread.id, event.error ?? "thread_failed");
      }
      onLocalThread(event);
    });
    bb.events.on("turn.failed", (event) => {
      if (isActive()) {
        release.reviews.failed(event.threadId, JSON.stringify(event.errorInfo));
        release.incidents.failed(event.threadId, JSON.stringify(event.errorInfo));
      }
    });
    bb.events.on("thread.archived", onLocalThread);
    bb.events.on("thread.unarchived", onLocalThread);
    bb.events.on("thread.deleted", onLocalThread);
    bb.events.on("interaction.pending", onLocalThread);

    registerClaimTool(
      bb,
      policy,
      (threadId) => {
        if (isActive()) void runner.request(threadScope(localName(), threadId));
      },
      (hostId, environmentPath, checkout, signal) =>
        host.call("inspectCheckout", { environmentPath, checkout }, { hostId, signal }),
      Date.now,
      marked,
    );
    const coworkerSource: CoworkerSource = {
      ownPluginId: bb.pluginId,
      control: isControl,
      coworkerId: () => config.coworkerId,
      policy,
      botOf,
      thread: (threadId, signal) => bb.sdk.threads.get({ threadId, signal }),
      projectRemote: async (projectId, signal) =>
        (await bb.sdk.projects.get({ projectId, signal })).gitRemoteUrl,
    };
    const pinnedAllowed: BotGate = async ({ threadId, projectId, signal }) => {
      if (!isControl() || threadId !== config.mainBotThreadId) return false;
      try {
        const project = await bb.sdk.projects.get({ projectId, signal });
        return isBotChat(
          { threadId, gitRemoteUrl: project.gitRemoteUrl },
          config.mainBotThreadId,
          policy(),
        );
      } catch {
        return false;
      }
    };
    const readAllowed: BotGate = async (call) =>
      (await pinnedAllowed(call)) || (await isCoworkerTask(coworkerSource, call));
    registerReleaseAgentTools(bb, {
      control: release.control,
      releases: release.releases,
      incidents: release.incidents,
      // An incident task is never the coworker's: this plugin started it.
      actor: async (call) => {
        if (release.incidents.running(call.threadId) !== undefined)
          return release.control() ? release.incidents.actor(call.threadId) : null;
        if (!(await isCoworkerTask(coworkerSource, call))) return null;
        const repo = config.coworkerRepo;
        return repo === null ? null : { kind: "coworker", thread: call.threadId, repo };
      },
    });
    registerBotReadTools(
      bb,
      {
        list: () => handlers["work.v1.list"]({ limit: 200 }),
        waiting: async () => handlers["work.v1.waiting"](),
        pullRequests: () => handlers["work.v1.pullRequests"]({}),
        botTasks: () =>
          actions.recent(20).map((action) => ({
            id: action.id,
            server: action.serverId,
            state: action.state,
            chat: action.threadId === null ? null : `${action.serverId}:${action.threadId}`,
            updatedAt: action.updatedAt,
          })),
      },
      readAllowed,
    );
    registerStartTool({
      bb,
      actions,
      questions,
      executor: (serverId) =>
        currentExecutors().find((candidate) => candidate.serverId === serverId) ?? null,
      policy,
      settings: currentSettings,
      allowed: pinnedAllowed,
      afterProposal: () => dispatcher.dispatch(),
      now: Date.now,
    });
    bb.agents.configure((context) => {
      const claim = claimSelection(
        policy(),
        context.project.gitRemoteUrl,
        watchedFolders.has(folderKey(context.project.id, context.host.id)),
      );
      const bot =
        isControl() &&
        isBotChat(
          { threadId: context.thread.id, gitRemoteUrl: context.project.gitRemoteUrl },
          config.mainBotThreadId,
          policy(),
        );
      const releaseTools = release.tools(
        context.thread.id,
        context.pluginMetadata,
        context.origin.pluginId,
        claim.tools.length > 0,
      );
      const coworker = mayBeCoworkerTask(coworkerSource, context, bb.pluginId);
      const tools = [
        ...releaseTools,
        ...claim.tools,
        ...(bot || coworker ? READ_TOOLS : []),
        ...(bot ? [START_TOOL] : []),
        ...(coworker ? RELEASE_AGENT_TOOLS : []),
      ];
      const instructions = [claim.instructions, bot ? strings.botInstruction : undefined].filter(
        (value): value is string => value !== undefined,
      );
      return {
        tools,
        skills: [],
        ...(instructions.length === 0 ? {} : { instructions: instructions.join("\n") }),
      };
    });
  };
}

export default createPlugin();
