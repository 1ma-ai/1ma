import { randomUUID } from "node:crypto";
import { type MarkedWrite, unmarked } from "../relay/caller.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { strings } from "../../strings.js";
import { readClaims, checkClaim } from "../claims.js";
import { repoFromRemoteUrl } from "../github/names.js";
import type { GitHubGate } from "../github/gate.js";
import { GitHubError, type GitHubReader, type LandingReads } from "../github/reader.js";
import type { Executor, ServerId, ThreadMetadataRow } from "../observation.js";
import { ownerLanguage } from "../owner-language.js";
import { repoPolicy } from "../repos.js";
import { type Config, workingTargets } from "../settings.js";
import { type GhMergeInput, type GhMergeResult, hostContract } from "../host-contract.js";
import { reviewContract } from "./review-contract.js";
import { INCIDENT_TOOLS } from "./agent-tools.js";
import { RELEASES_TAG, releasesRpcContract } from "./panel-contract.js";
import type { LandingHost } from "./landing.js";
import { Releases } from "./releases.js";
import type { ReleaseHost } from "./run.js";
import { ticketSchema, ticketKey, replySchema, reviewMetadata, verdictSchema } from "./contract.js";
import { Reviews, missingThread, ready, type Review, type ReviewIO } from "./reviews.js";
import {
  INCIDENT_MODELS,
  INCIDENT_RECHECK_MS,
  Incidents,
  type IncidentIO,
  type TaskView,
} from "./incidents.js";
import { ModelCatalog } from "./model-names.js";

const verdictTool = "sa_review_verdict";
const replyTool = "sa_review_reply";
const refused = { isError: true, content: [{ type: "text" as const, text: "review_not_current" }] };
const metadataSchema = z.record(z.string(), z.unknown());
const helperMetadata = z.object({
  helper: z.object({ repo: z.string(), pr: z.number(), head: z.string() }),
});
const incidentMetadata = z.object({
  incident: z.object({
    targetId: z.string(),
    stopKey: z.string(),
    token: z.string(),
  }),
});
const LONG_HOST_CALL_MS = 10 * 60000;
const TURN_PAGE = 100;
function ticketFor(metadata: unknown, repo: string, pr: number) {
  const fields = metadataSchema.safeParse(metadata);
  const ticket = ticketSchema.safeParse(fields.data?.[ticketKey(repo, pr)]);
  if (!ticket.success) return;
  const reply = ticketSchema.safeParse(fields.data?.[ticketKey(repo, pr) + ".reply"]).data;
  return reply?.attemptId === ticket.data.attemptId ? reply : ticket.data;
}
// The host lookup runs inside the GitHub slot before the landing's last check, so a target
// switched while the lookup waits sends nothing.
export function gatedMerge<At>(
  gate: Pick<GitHubGate, "merge">,
  machine: () => Promise<At>,
  send: (input: GhMergeInput, at: At) => Promise<GhMergeResult>,
): LandingHost["ghMerge"] {
  return (input, unsendable) => gate.merge(machine, (at) => send(input, at), unsendable);
}

export function registerRelease(
  bb: BbPluginApi,
  db: Database.Database,
  config: () => Config,
  executors: () => readonly Executor[],
  localName: () => ServerId,
  github: GitHubReader & LandingReads,
  gate: GitHubGate,
  signal: AbortSignal,
  // The coworker a task belongs to, from 1ma Coworkers.
  botOf: (threadId: string, signal: AbortSignal) => Promise<string | null>,
  marked: MarkedWrite = unmarked,
) {
  const control = () => config().role === "control" && config().passEnabled;
  const connected = <T extends { repo: string }>(list: readonly T[]) => {
    const repos = repoPolicy(config().repos, config().excludedRepos).connected;
    return list.filter((target) => repos.has(target.repo));
  };
  const targets = () => connected(config().releaseTargets);
  const working = () => connected(workingTargets(config()));
  const host = bb.hosts.experimental_client({ contract: reviewContract });
  const machine = async () => {
    const hostId = (await bb.sdk.system.config({ signal })).primaryHostId;
    if (!hostId) throw Error("review_host_missing");
    return { hostId, signal, timeoutMs: 120000 };
  };
  // The newest model of each family a target or an incident task names, as its provider lists it.
  const models = new ModelCatalog(
    async (providerId) => {
      const { hostId } = await machine();
      const listed = await bb.sdk.providers.models({
        hostId,
        providerId,
        preferCached: true,
        signal,
      });
      if (listed.modelLoadError) throw Error(listed.modelLoadError.code);
      return listed.models.map((model) => model.id);
    },
    (message) => bb.log.warn(message),
  );
  const executor = (id: ServerId) => {
    const result = executors().find((e) => e.serverId === id);
    if (!result) throw Error("server_offline");
    return result;
  };
  const projectFor = async (hostId: string, repoPath: string, repo: string) => {
    const projects = await bb.sdk.projects.list({ signal });
    const project =
      projects.find((p) => p.sources.some((s) => s.hostId === hostId && s.path === repoPath)) ??
      projects.find((p) => repoFromRemoteUrl(p.gitRemoteUrl) === repo) ??
      projects.find((p) =>
        p.sources.some((s) => s.hostId === hostId && repoPath.startsWith(s.path + "/")),
      );
    if (!project) throw Error("review_project_missing");
    return project;
  };
  const find = async (id: string) => {
    const rows = await executor(localName()).findSpawned(signal);
    return (
      rows.find((row) => reviewMetadata.safeParse(row.metadata).data?.review.attemptId === id)
        ?.threadId ?? null
    );
  };
  const prompt = (row: Review) =>
    strings.reviewPrompt(
      row.dispute_text === null
        ? null
        : JSON.stringify({ findings: JSON.parse(row.blockers_json), reply: row.dispute_text }),
    );
  // Every turn bb stored for the task, with what it ran on; a turn sent at once is stored too.
  const storedTurns = async (threadId: string) => {
    const turns: { model: string; reasoningLevel: string }[] = [];
    let afterSeq: string | undefined;
    for (;;) {
      const rows = await bb.sdk.threads.events.list({
        threadId,
        types: ["client/turn/requested"],
        order: "asc",
        limit: String(TURN_PAGE),
        afterSeq,
        signal,
      });
      for (const row of rows)
        if (row.type === "client/turn/requested") turns.push(row.data.execution);
      const last = rows.at(-1);
      if (rows.length < TURN_PAGE || last === undefined) break;
      afterSeq = String(last.seq);
    }
    return turns;
  };
  // The first turn the plugin queued for its spawned task, while it still waits for its time.
  const waitingFirst = async (threadId: string) => {
    const queue = await bb.sdk.threads.queuedMessages.list({
      threadId,
      signal,
    });
    return (
      queue.find(
        (message) =>
          message.originPluginId === "1ma-superagent" &&
          (message.waitingOn?.kind === "time" ||
            (message.waitingOn?.kind === "plugin" && message.waitingOn.pluginId === bb.pluginId)),
      ) ?? null
    );
  };
  const language = () => ownerLanguage(bb.sdk.threads.events, config().mainBotThreadId, signal)();
  const reviewIO: ReviewIO = {
    warn: (message) => bb.log.warn(message),
    prepare: async (row) =>
      host.call(
        "prepareReview",
        {
          repoPath: row.repo_path,
          attemptId: row.attempt_id,
          head: row.head_sha,
          pr: row.pr,
        },
        await machine(),
      ),
    spawn: async (row, _target, path, model) => {
      const { hostId } = await machine();
      const project = await projectFor(hostId, row.repo_path, row.repo);
      if (!control()) throw Error("review_disabled");
      const thread = await bb.sdk.threads.spawn({
        projectId: project.id,
        ...model,
        environment: { type: "host", hostId, workspace: { type: "unmanaged", path } },
        title: strings.reviewTitle(row.repo, row.pr, row.head_sha),
        sendAt: Date.now() + 30 * 60000,
        prompt: prompt(row),
        pluginMetadata: { review: { attemptId: row.attempt_id } },
      });
      return thread.id;
    },
    find,
    resume: async (threadId, row) => {
      const queue = await bb.sdk.threads.queuedMessages.list({ threadId, signal });
      const first = queue.find(
        (message) =>
          message.originPluginId === "1ma-superagent" &&
          message.waitingOn?.kind === "time" &&
          message.content.some((part) => part.type === "text" && part.text === prompt(row)),
      );
      // Clearing the send time, unlike sending now, lets the dispatch hooks see the first turn.
      if (first)
        await bb.sdk.threads.queuedMessages.update({
          threadId,
          queuedMessageId: first.id,
          expectedUpdatedAt: first.updatedAt,
          sendAt: null,
        });
    },
    ranAs: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId, signal });
      const turns = await storedTurns(threadId);
      return thread.providerId ? { providerId: thread.providerId, turns } : null;
    },
    clean: async (row) => {
      try {
        if (row.thread_id) {
          const thread = await bb.sdk.threads.get({ threadId: row.thread_id, signal });
          const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id, signal });
          if (
            thread.originPluginId !== "1ma-superagent" ||
            reviewMetadata.safeParse(metadata).data?.review.attemptId !== row.attempt_id
          )
            throw Error("review_identity_mismatch");
          await bb.sdk.threads.delete({ threadId: thread.id, childThreadsConfirmed: true });
        }
      } catch (error) {
        if (!missingThread(error)) throw error;
      } finally {
        await host.call(
          "removeReview",
          { repoPath: row.repo_path, attemptId: row.attempt_id },
          await machine(),
        );
      }
    },
    language,
    send: async (message, row) => {
      const client = executor(message.server_id);
      if (!client.send) throw Error("send_unavailable");
      if (message.server_id !== localName() && row && !row.dispute_text) {
        if (!client.reviewTicket) throw Error("metadata_unavailable");
        await client.reviewTicket(
          message.thread_id,
          ticketKey(row.repo, row.pr),
          { head: row.head_sha, attemptId: row.attempt_id },
          signal,
        );
      }
      return client.send(message.thread_id, message.text, signal, message.message_id);
    },
  };
  const reviews = new Reviews(db, working, reviewIO, Date.now, models);
  const releaseClient = bb.hosts.experimental_client({ contract: hostContract });
  const long = async () => ({ ...(await machine()), timeoutMs: LONG_HOST_CALL_MS });
  const releaseHost: ReleaseHost = {
    releasePrepare: async (input) => releaseClient.call("releasePrepare", input, await long()),
    releaseStartCommand: async (input) =>
      releaseClient.call("releaseStartCommand", input, await machine()),
    releaseCommandStatus: async (input) =>
      releaseClient.call("releaseCommandStatus", input, await machine()),
    releaseReadRemote: async (input) =>
      releaseClient.call("releaseReadRemote", input, await machine()),
    releasePush: async (input) => releaseClient.call("releasePush", input, await long()),
    releaseRevertCommit: async (input) =>
      releaseClient.call("releaseRevertCommit", input, await long()),
    releaseCleanup: async (input) => releaseClient.call("releaseCleanup", input, await long()),
  };
  const landingHost: LandingHost = {
    ghMerge: gatedMerge(gate, machine, (input, at) => releaseClient.call("ghMerge", input, at)),
    releaseChain: async (input) => releaseClient.call("releaseChain", input, await machine()),
    releaseRange: async (input) => releaseClient.call("releaseRange", input, await machine()),
    releaseInstalled: async (input) =>
      releaseClient.call("releaseInstalled", input, await machine()),
    releaseDeployStart: async (input) =>
      releaseClient.call("releaseDeployStart", input, await long()),
    releaseCommandStatus: async (input) =>
      releaseClient.call("releaseCommandStatus", input, await machine()),
    releaseCleanup: async (input) => releaseClient.call("releaseCleanup", input, await long()),
  };
  const releases: Releases = new Releases(
    db,
    targets,
    {
      host: releaseHost,
      readPull: (repo, pr) => github.pull(repo, pr, signal),
      language,
      spawnHelper: async (target, request) => {
        if (!control()) throw Error("release_disabled");
        const { hostId } = await machine();
        const project = await projectFor(hostId, target.repoPath, target.repo);
        const model = reviews.helperModel(target);
        if (!model) throw Error("helper_models_unavailable");
        const thread = await bb.sdk.threads.spawn({
          projectId: project.id,
          ...model,
          environment: {
            type: "host",
            hostId,
            workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
          },
          title: strings.helperTitle(request.repo, request.pr),
          prompt: strings.helperPrompt(request.repo, request.pr, request.head, request.findings),
          pluginMetadata: { helper: { repo: request.repo, pr: request.pr, head: request.head } },
        });
        return thread.id;
      },
      findHelper: async (repo, pr, head) => {
        const rows = await executor(localName()).findSpawned(signal);
        return (
          rows.find((row) => {
            const helper = helperMetadata.safeParse(row.metadata).data?.helper;
            return helper?.repo === repo && helper.pr === pr && helper.head === head;
          })?.threadId ?? null
        );
      },
      warn: (message) => bb.log.warn(message),
      changed: () => bb.rpc.experimental_invalidate([RELEASES_TAG]),
      incidents: {
        note: (target): string | null => incidents.note(target),
        live: (actor): boolean => incidents.live(actor),
        handles: (target): boolean => incidents.handles(target),
      },
    },
    reviews,
    Date.now,
    randomUUID,
    (targetId) => config().refusedTargets.get(targetId) ?? null,
    {
      io: {
        host: landingHost,
        github,
        language,
        warn: (message) => bb.log.warn(message),
      },
      signal,
    },
  );
  const incidentIO: IncidentIO = {
    spawn: async ({ target, stopKey, token, model, title, prompt }) => {
      if (!control()) throw Error("release_disabled");
      const { hostId } = await machine();
      const project = await projectFor(hostId, target.repoPath, target.repo);
      const thread = await bb.sdk.threads.spawn({
        projectId: project.id,
        ...model,
        environment: {
          type: "host",
          hostId,
          workspace: {
            type: "managed-worktree",
            baseBranch: { kind: "default" },
          },
        },
        title,
        sendAt: Date.now() + 30 * 60000,
        prompt,
        pluginMetadata: { incident: { targetId: target.id, stopKey, token } },
      });
      return thread.id;
    },
    find: async (token) =>
      (await executor(localName()).findSpawned(signal))
        .filter((row) => incidentMetadata.safeParse(row.metadata).data?.incident.token === token)
        .map((row) => row.threadId),
    firstTurn: async (threadId) => {
      const first = await waitingFirst(threadId);
      return first && { model: first.model, reasoningLevel: first.reasoningLevel };
    },
    view: async (threadId): Promise<TaskView> => {
      let thread;
      try {
        thread = await bb.sdk.threads.get({ threadId, signal });
      } catch (error) {
        if (!missingThread(error)) throw error;
        return {
          gone: "deleted",
          failed: false,
          providerId: "",
          topLevel: true,
          bot: false,
          turns: [],
        };
      }
      const [bot, turns] = await Promise.all([botOf(threadId, signal), storedTurns(threadId)]);
      return {
        gone:
          thread.deletedAt !== null ? "deleted" : thread.archivedAt !== null ? "archived" : null,
        failed: thread.status === "error",
        providerId: thread.providerId,
        topLevel: thread.parentThreadId === null && thread.lifecycleOwnerThreadId === null,
        bot: bot !== null,
        turns,
      };
    },
    // Clearing the send time, unlike sending now, lets the dispatch hooks see the first turn.
    resume: async (threadId) => {
      const first = await waitingFirst(threadId);
      if (first?.waitingOn?.kind === "time")
        await bb.sdk.threads.queuedMessages.update({
          threadId,
          queuedMessageId: first.id,
          expectedUpdatedAt: first.updatedAt,
          sendAt: null,
        });
      // A first turn already held by the dispatch hook goes once the hook is asked again.
      else if (first) await bb.experimental_hooks.recheck("message.dispatch");
    },
    archive: async (threadId) => {
      try {
        await bb.sdk.threads.archive({ threadId, signal });
      } catch (error) {
        if (!missingThread(error)) throw error;
      }
    },
    status: (target): string =>
      JSON.stringify(releases.agentStatus(target.repo) ?? { id: target.id }),
    warn: (message) => bb.log.warn(message),
  };
  const incidents = new Incidents(
    db,
    working,
    () => config().coworkerRepo,
    incidentIO,
    Date.now,
    undefined,
    models,
  );
  bb.experimental_hooks.on("message.dispatch", (context) => {
    const refusal =
      reviews.admit(context.thread.id, context.requestedExecution) ??
      incidents.admit(context.thread.id, context.requestedExecution);
    if (refusal !== null) return { action: "reject", message: refusal };
    const wait = incidents.waits(context.thread.id);
    return wait === null
      ? { action: "proceed" }
      : { action: "wait", reason: wait, sendAt: Date.now() + INCIDENT_RECHECK_MS };
  });
  bb.events.on("message.dispatched", ({ entry }) => {
    reviews.dispatched(entry.threadId, entry);
    incidents.dispatched(entry.threadId, entry);
  });
  bb.rpc.register(releasesRpcContract, {
    "releases.v1.view": () => releases.view(control()),
    "releases.v1.act": async (input) =>
      control() ? releases.act(input) : { ok: false, refusal: "not_control" as const },
  });
  // During a GitHub wait the observed link stands in, so a finished review is not lost; the queue
  // rechecks the exact head on GitHub before it merges anything.
  const reviewedHeadOpen = async (repo: string, pr: number, head: string, signal: AbortSignal) => {
    try {
      const pull = await github.pull(repo, pr, signal);
      return (
        pull.state === "open" && !pull.draft && pull.baseRef === "main" && pull.headSha === head
      );
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      return (
        db
          .prepare(`SELECT 1 FROM pr_links WHERE repo=? AND number=? AND head_sha=? AND ${ready}`)
          .get(repo, pr, head) !== undefined
      );
    }
  };
  bb.agents.registerTool({
    name: verdictTool,
    description: strings.verdictDescription,
    parameters: verdictSchema,
    async execute(input, ctx) {
      const row = reviews.running(ctx.threadId);
      if (!control() || !row) return refused;
      if (!(await reviewedHeadOpen(row.repo, row.pr, row.head_sha, ctx.signal)) || !control())
        return refused;
      return (await reviews.verdict(ctx.threadId, verdictSchema.parse(input))) ? "ok" : refused;
    },
  });
  const replying = new Set<string>();
  bb.agents.registerTool({
    name: replyTool,
    description: strings.replyDescription,
    parameters: replySchema,
    async execute(args, ctx) {
      const { repo, pr, text } = replySchema.parse(args);
      const key = ticketKey(repo, pr);
      const lock = ctx.threadId + key;
      if (replying.has(lock)) return refused;
      replying.add(lock);
      try {
        const metadata = await bb.sdk.threads.getPluginMetadata({
          threadId: ctx.threadId,
          signal: ctx.signal,
        });
        const claim = readClaims(metadata).find((c) => c.repo === repo && c.number === pr);
        if (!claim) return refused;
        const project = await bb.sdk.projects.get({ projectId: ctx.projectId, signal: ctx.signal });
        const pull = await github.pull(repo, pr, ctx.signal);
        const serverId = localName();
        if (
          pull.draft ||
          pull.baseRef !== "main" ||
          pull.state !== "open" ||
          !checkClaim(
            repoPolicy(config().repos, config().excludedRepos),
            {
              serverId,
              threadId: ctx.threadId,
              projectRepo: repoFromRemoteUrl(project.gitRemoteUrl),
            },
            claim,
            pull,
          ).ok
        )
          return refused;
        if (config().role === "control")
          return control() &&
            reviews.dispute(repo, pr, ctx.threadId, serverId, text, undefined, pull.headSha)
            ? "ok"
            : refused;
        const ticket = ticketFor(metadata, repo, pr);
        if (!ticket || ticket.text || ticket.head !== pull.headSha) return refused;
        await marked(ctx.threadId, () =>
          bb.sdk.threads.updatePluginMetadata({
            threadId: ctx.threadId,
            set: { [key + ".reply"]: { ...ticket, text } },
            signal: ctx.signal,
          }),
        );
        return "ok";
      } finally {
        replying.delete(lock);
      }
    },
  });
  return {
    reviews,
    releases,
    incidents,
    control,
    pass: async (
      now: number,
      admit: () => boolean,
      remoteMetadata: ReadonlyMap<ServerId, readonly ThreadMetadataRow[]>,
    ) => {
      for (const [server, rows] of remoteMetadata)
        for (const { threadId, metadata } of rows) {
          for (const claim of readClaims(metadata)) {
            if (!admit()) return;
            const ticket = ticketFor(metadata, claim.repo, claim.number);
            if (!ticket) continue;
            const row = reviews.openTicket(ticket.attemptId, threadId, server);
            if (
              row?.head_sha === ticket.head &&
              row.repo === claim.repo &&
              row.pr === claim.number
            ) {
              if (ticket.text)
                reviews.dispute(row.repo, row.pr, threadId, server, ticket.text, row.attempt_id);
            } else {
              await executor(server)
                .reviewTicket?.(
                  threadId,
                  ticketKey(claim.repo, claim.number),
                  { removes: ticket.attemptId },
                  signal,
                )
                .catch((error) => bb.log.warn(String(error).slice(0, 400)));
            }
          }
        }
      await models.refresh([...targets().flatMap((t) => t.reviewModels), ...INCIDENT_MODELS]);
      await reviews.pass(now, admit);
      // Incident tasks run even when the release pass failed: their stops are read from the record.
      try {
        if (control() && admit()) await releases.pass(now, admit);
      } finally {
        if (control() && admit()) await incidents.pass(admit);
      }
    },
    // `claimable`: the claim tool is offered here. The reply tool goes with it, before any
    // claim or review and whether passes run, because a task's tool list can be fixed when it is
    // created; each use is checked. An executor task that already holds a review ticket keeps it.
    tools: (thread: string, metadata: unknown, origin: string | null, claimable: boolean) => {
      const incident = incidentMetadata.safeParse(metadata).data;
      if (
        control() &&
        incident &&
        origin === "1ma-superagent" &&
        incidents.pending(incident.incident.token)
      )
        return INCIDENT_TOOLS;
      const review = reviewMetadata.safeParse(metadata).data;
      if (
        control() &&
        review &&
        origin === "1ma-superagent" &&
        reviews.matches(thread, review.review.attemptId)
      )
        return [verdictTool];
      if (config().role === "control")
        return claimable || reviews.canReply(thread, localName()) ? [replyTool] : [];
      const ticketed = readClaims(metadata).some((c) => {
        const t = ticketFor(metadata, c.repo, c.number);
        return (
          t && !t.text && repoPolicy(config().repos, config().excludedRepos).connected.has(c.repo)
        );
      });
      return claimable || ticketed ? [replyTool] : [];
    },
  };
}
