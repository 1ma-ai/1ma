import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type Database from "better-sqlite3";
import { z } from "zod";
import { strings } from "../../strings.js";
import { readClaims, checkClaim } from "../claims.js";
import { repoFromRemoteUrl } from "../github/names.js";
import type { GitHubReader } from "../github/reader.js";
import type { Executor, ServerId, ThreadMetadataRow } from "../observation.js";
import { ownerLanguage } from "../owner-language.js";
import { repoPolicy } from "../repos.js";
import type { Config } from "../settings.js";
import { reviewContract } from "./review-contract.js";
import { ticketSchema, ticketKey, replySchema, reviewMetadata, verdictSchema } from "./contract.js";
import { Reviews, missingThread, type Review } from "./reviews.js";

const verdictTool = "sa_review_verdict";
const replyTool = "sa_review_reply";
const refused = { isError: true, content: [{ type: "text" as const, text: "review_not_current" }] };
const metadataSchema = z.record(z.string(), z.unknown());
function ticketFor(metadata: unknown, repo: string, pr: number) {
  const fields = metadataSchema.safeParse(metadata);
  const ticket = ticketSchema.safeParse(fields.data?.[ticketKey(repo, pr)]);
  if (!ticket.success) return;
  const reply = ticketSchema.safeParse(fields.data?.[ticketKey(repo, pr) + ".reply"]).data;
  return reply?.attemptId === ticket.data.attemptId ? reply : ticket.data;
}
export function registerRelease(
  bb: BbPluginApi,
  db: Database.Database,
  config: () => Config,
  executors: () => readonly Executor[],
  github: GitHubReader,
  signal: AbortSignal,
) {
  const control = () => config().role === "control" && config().passEnabled;
  const targets = () =>
    config().releaseTargets.filter((target) =>
      repoPolicy(config().repos, config().excludedRepos).connected.has(target.repo),
    );
  const host = bb.hosts.experimental_client({ contract: reviewContract });
  const machine = async () => {
    const hostId = (await bb.sdk.system.config({ signal })).primaryHostId;
    if (!hostId) throw Error("review_host_missing");
    return { hostId, signal, timeoutMs: 120000 };
  };
  const executor = (id: ServerId) => {
    const result = executors().find((e) => e.serverId === id);
    if (!result) throw Error("server_offline");
    return result;
  };
  const find = async (id: string) => {
    const rows = await executor("mac").findSpawned(signal);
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
  const reviews = new Reviews(db, targets, {
    warn: (message) => bb.log.warn(message),
    prepare: async (row, target) =>
      host.call(
        "prepareReview",
        {
          repoPath: row.repo_path,
          attemptId: row.attempt_id,
          head: row.head_sha,
          pr: row.pr,
          ownerPaths: target.ownerPaths,
        },
        await machine(),
      ),
    spawn: async (row, target, path) => {
      const { hostId } = await machine();
      const projects = await bb.sdk.projects.list({ signal });
      const project =
        projects.find((p) =>
          p.sources.some((s) => s.hostId === hostId && s.path === row.repo_path),
        ) ??
        projects.find((p) => repoFromRemoteUrl(p.gitRemoteUrl) === row.repo) ??
        projects.find((p) =>
          p.sources.some((s) => s.hostId === hostId && row.repo_path.startsWith(s.path + "/")),
        );
      if (!project) throw Error("review_project_missing");
      const model = target.reviewModels[row.model_index];
      if (!model) throw Error("review_model_missing");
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
      if (first)
        await bb.sdk.threads.queuedMessages.send({
          threadId,
          queuedMessageId: first.id,
          mode: "auto",
        });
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
    language: () => ownerLanguage(bb.sdk.threads.events, config().mainBotThreadId, signal)(),
    send: async (message, row) => {
      const client = executor(message.server_id);
      if (!client.send) throw Error("send_unavailable");
      if (message.server_id === "linux" && !row.dispute_text) {
        if (!client.reviewTicket) throw Error("metadata_unavailable");
        await client.reviewTicket(
          message.thread_id,
          ticketKey(row.repo, row.pr),
          { head: row.head_sha, attemptId: row.attempt_id },
          signal,
        );
      }
      return client.send(message.thread_id, message.text, signal);
    },
  });
  bb.agents.registerTool({
    name: verdictTool,
    description: strings.verdictDescription,
    parameters: verdictSchema,
    async execute(input, ctx) {
      const row = reviews.running(ctx.threadId);
      if (!control() || !row) return refused;
      const pull = await github.pull(row.repo, row.pr, ctx.signal);
      if (
        pull.state !== "open" ||
        pull.draft ||
        pull.baseRef !== "main" ||
        pull.headSha !== row.head_sha ||
        !control()
      )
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
        const serverId = config().role === "control" ? "mac" : "linux";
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
        if (serverId === "mac")
          return control() &&
            reviews.dispute(repo, pr, ctx.threadId, "mac", text, undefined, pull.headSha)
            ? "ok"
            : refused;
        const ticket = ticketFor(metadata, repo, pr);
        if (!ticket || ticket.text || ticket.head !== pull.headSha) return refused;
        await bb.sdk.threads.updatePluginMetadata({
          threadId: ctx.threadId,
          set: { [key + ".reply"]: { ...ticket, text } },
          signal: ctx.signal,
        });
        return "ok";
      } finally {
        replying.delete(lock);
      }
    },
  });
  return {
    reviews,
    pass: async (now: number, admit: () => boolean, linuxMetadata: ThreadMetadataRow[]) => {
      for (const { threadId, metadata } of linuxMetadata) {
        for (const claim of readClaims(metadata)) {
          if (!admit()) return;
          const ticket = ticketFor(metadata, claim.repo, claim.number);
          if (!ticket) continue;
          const row = reviews.openTicket(ticket.attemptId, threadId);
          if (row?.head_sha === ticket.head && row.repo === claim.repo && row.pr === claim.number) {
            if (ticket.text)
              reviews.dispute(row.repo, row.pr, threadId, "linux", ticket.text, row.attempt_id);
          } else {
            await executor("linux")
              .reviewTicket?.(threadId, ticketKey(claim.repo, claim.number), null, signal)
              .catch((error) => bb.log.warn(String(error).slice(0, 400)));
          }
        }
      }
      await reviews.pass(now, admit);
    },
    tools: (thread: string, metadata: unknown, origin: string | null) => {
      const review = reviewMetadata.safeParse(metadata).data;
      if (
        control() &&
        review &&
        origin === "1ma-superagent" &&
        reviews.matches(thread, review.review.attemptId)
      )
        return [verdictTool];
      if (config().role === "control")
        return control() && reviews.canReply(thread) ? [replyTool] : [];
      const offered = readClaims(metadata).some((c) => {
        const t = ticketFor(metadata, c.repo, c.number);
        return (
          t && !t.text && repoPolicy(config().repos, config().excludedRepos).connected.has(c.repo)
        );
      });
      return offered ? [replyTool] : [];
    },
  };
}
