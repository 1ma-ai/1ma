import type Database from "better-sqlite3";
import {
  type CardLanguage,
  landingMessages as messages,
  landingStrings as text,
} from "../../strings.js";
import { type GateMergeResult, GitHubWaiting } from "../github/gate.js";
import type { GitHubReader, LandingReads } from "../github/reader.js";
import type {
  GhMergeInput,
  ReleaseChain,
  ReleaseChainInput,
  ReleaseCleanupInput,
  ReleaseCommandState,
  ReleaseCommandStatusInput,
  ReleaseDeployStart,
  ReleaseDeployStartInput,
  ReleaseInstalled,
  ReleaseInstalledInput,
  ReleaseRangeInput,
} from "../host-contract.js";
import type { BuildVerdict } from "./build-verdict.mjs";
import { type Actor, actorName, type Target } from "./contract.js";
import type { ActionRefusal } from "./panel-contract.js";
import type { Attempt, InstallRecord, LivePlugin } from "./install-record.mjs";
import {
  type Action,
  type Chain,
  type Command,
  type CommandState,
  type Decision,
  type Line,
  type LocalFacts,
  MISSING_BUILD_MS,
  NOTHING_TO_RETRY,
  type Note,
  type PrDetail,
  type Read,
  type Reads,
  type ReadyPr,
  RETRY_AFTER_NOT_RUN_MS,
  type Retryable,
  type StatusPart,
  type StopReason,
  bootstrapReported,
  decide,
  outcomeOf,
  outstanding,
  owedReports,
  reportOf,
  runCommand,
} from "./landing-core.js";
import {
  type ConditionInput,
  type DecisionRow,
  type DeployLanding,
  type IncidentInput,
  type LandingRow,
  type LandingStore,
  type Lease,
  type MergeEnd,
  type MergeLanding,
  type OutboxMessage,
  type OwedMessage,
  type HeldAttempt,
  type ReleaseStore,
  type ReportedFact,
  factKey,
  HOLD_CAUSES,
  holdGeneration,
} from "./store.js";

export const RECOGNISE_AFTER_MS = 90_000;
export const INCIDENT_AFTER_MS = 2 * 3_600_000;
export const RECORD_UNREADABLE_STOP_MS = 2 * 3_600_000;
export const BLOCKED_TELL_MS = 30 * 60_000;
export const REFUSALS_BEFORE_BACKOFF = 3;
export const BACKOFF_MS = 30 * 60_000;
export const BACKOFF_MAX_MS = 4 * 3_600_000;
const DEPLOY_STEP = "deploy";
const REMOTE = "origin";
const RECORD_FACT = "the install record";
const PLUGIN_LIST_FACT = "the plugin list";
const CHAIN_FACT = "the commits of main on this machine";

export interface LandingHost {
  // `unsendable` names why the merge may no longer go out, or is null; it runs right before the PUT.
  ghMerge(input: GhMergeInput, unsendable: () => string | null): Promise<GateMergeResult>;
  releaseChain(input: ReleaseChainInput): Promise<ReleaseChain>;
  releaseRange(input: ReleaseRangeInput): Promise<{ commits: string[] }>;
  releaseInstalled(input: ReleaseInstalledInput): Promise<ReleaseInstalled>;
  releaseDeployStart(input: ReleaseDeployStartInput): Promise<ReleaseDeployStart>;
  releaseCommandStatus(input: ReleaseCommandStatusInput): Promise<ReleaseCommandState>;
  releaseCleanup(input: ReleaseCleanupInput): Promise<unknown>;
}

export type LandingGitHub = Pick<GitHubReader, "mainHead" | "buildVerdict"> & LandingReads;

export interface LandingIO {
  readonly host: LandingHost;
  readonly github: LandingGitHub;
  language(): Promise<CardLanguage>;
  warn(message: string): void;
}

export interface QueuedPr {
  readonly pr: number;
  readonly sha: string;
}

export interface LandingDeps {
  readonly db: Database.Database;
  readonly store: LandingStore;
  readonly runs: ReleaseStore;
  readonly io: LandingIO;
  readonly signal: AbortSignal;
  usable(targetId: string): Target | null;
  now(): number;
  newId(): string;
}

type Installed =
  | { ok: true; record: InstallRecord | null; plugins: readonly LivePlugin[] | null }
  | { ok: false; fact: string };

interface Address {
  readonly server: string | null;
  readonly thread: string | null;
  readonly head: string;
}

function brief(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

async function attempt<T>(fact: string, run: () => Promise<T>): Promise<Read<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return error instanceof GitHubWaiting
      ? { ok: false, fact, limit: { until: error.until, reason: error.reason } }
      : { ok: false, fact };
  }
}

function stopText(stop: StopReason): string {
  return stop.kind === "not_restored"
    ? text.notRestored(stop.commit, stop.plugins)
    : text.endedWithoutResult(stop.commit);
}

function exitReason(status: ReleaseCommandState): string {
  switch (status.status) {
    case "finished":
      return status.exitCode === null
        ? `signal ${status.signal ?? "?"}`
        : `exit ${status.exitCode}`;
    case "absent":
      return "did not start";
    case "lost":
      return "lost";
    case "running":
      return "running";
  }
}

function clearedItems(retryable: Retryable): string[] {
  const items: string[] = [];
  if (retryable.attempt !== null) items.push(text.clearedAttempt(retryable.attempt.commit));
  for (const pr of retryable.backoffs) items.push(text.clearedBackoff(pr));
  if (retryable.retryAt) items.push(text.clearedRetryAt);
  return items;
}

function noteText(note: Note): string | null {
  switch (note.kind) {
    case "stopped_by_stop":
      return null;
    case "already_stopped":
      return text.alreadyStopped;
    case "continued":
      return text.continued;
    case "not_stopped":
      return text.notStopped;
    case "in_flight":
      return text.inFlight(note.landing);
    case "nothing_to_retry":
      return text.nothingToRetry;
    case "cleared":
      return text.cleared(clearedItems(note.retryable), note.stillHeld);
  }
}

class ReadLog {
  private readonly builds = new Map<string, BuildVerdict>();
  private chain: { main: string; value: Chain } | null = null;

  constructor(private readonly reads: Reads) {}

  first(): Reads {
    return {
      ...this.reads,
      build: async (sha) => {
        const read = await this.reads.build(sha);
        if (read.ok) this.builds.set(sha, read.value);
        return read;
      },
      chain: async (installed, main) => {
        const read = await this.reads.chain(installed, main);
        if (read.ok) this.chain = { main, value: read.value };
        return read;
      },
    };
  }

  recheck(main: string, plugins: readonly LivePlugin[] | null): Reads {
    return {
      ...this.reads,
      build: async (sha) => {
        const known = this.builds.get(sha);
        return sha === main || known === undefined
          ? this.reads.build(sha)
          : { ok: true, value: known };
      },
      chain: async (installed, head) =>
        this.chain?.main === head
          ? { ok: true, value: this.chain.value }
          : this.reads.chain(installed, head),
      plugins: async () =>
        plugins === null ? { ok: false, fact: PLUGIN_LIST_FACT } : { ok: true, value: plugins },
    };
  }
}

export class GithubLandings {
  constructor(private readonly deps: LandingDeps) {}

  async pass(
    target: Target,
    queue: () => readonly QueuedPr[],
    admitted: () => boolean,
  ): Promise<void> {
    const { store, now, newId } = this.deps;
    const lease = store.takeLease(target.id, newId(), now());
    if (lease === null) return;
    try {
      await new Pass(this.deps, target, lease, queue, admitted).run();
    } finally {
      store.releaseLease(lease);
    }
  }

  status(target: Target): string {
    return this.compose(target, runCommand(this.commandState(target), "status").status);
  }

  canRetry(target: Target): boolean {
    return runCommand(this.commandState(target), "retry").effect.kind === "grant";
  }

  // The deploy a coworker's Retry would grant now, and whether its commit's one agent retry is
  // spent; null when there is none.
  agentRetryable(target: Target): { attempt: HeldAttempt; used: boolean } | null {
    const state = this.commandState(target);
    if (state.landing !== null) return null;
    const { held, failed } = this.retryCandidates(target, state);
    const attempt = held ?? failed;
    if (attempt === null) return null;
    return { attempt, used: this.deps.runs.agentRetried(target.id, `commit:${attempt.commit}`) };
  }

  private retryCandidates(target: Target, state: CommandState) {
    const holds = this.deps.runs.holds(target.id);
    const plugin = holds.find((h) => h.cause === "plugin") ?? null;
    return {
      holds,
      plugin,
      held: plugin?.attempt ?? null,
      failed: state.decision?.retryable.attempt ?? null,
    };
  }

  act(
    target: Target,
    command: Command,
    actor: Actor,
  ): { refusal: ActionRefusal | null; reply: string } {
    const { db, store, runs, now } = this.deps;
    const outcome = db.transaction((): { refusal: ActionRefusal | null; note: string | null } => {
      const state = this.commandState(target);
      if (command === "retry" && actor.kind !== "panel")
        return this.agentRetry(target, state, actor);
      if (command === "continue" && actor.kind === "incident") {
        const generation = holdGeneration(actor.stopKey);
        if (generation !== null && runs.liftHolds(target.id, ["plugin"], generation) === 1)
          return { refusal: null, note: text.continued };
        return runs.holds(target.id).some((h) => h.cause !== "plugin")
          ? { refusal: "held_by_person", note: text.heldByPerson }
          : { refusal: "not_this_incident", note: text.notThisIncident };
      }
      const result = runCommand(state, command);
      switch (result.effect.kind) {
        case "hold":
          runs.addHold(target.id, "person", null, actorName(actor), now());
          break;
        case "clear_hold":
          runs.liftHolds(target.id, HOLD_CAUSES);
          break;
        case "grant":
          store.grantRetry(target.id, result.effect.retryable, now());
          break;
        case "none":
          break;
      }
      return { refusal: null, note: result.note === null ? null : noteText(result.note) };
    })();
    const status = this.status(target);
    return {
      refusal: outcome.refusal,
      reply: outcome.note === null ? status : `${outcome.note}. ${status}`,
    };
  }

  // An agent retries a held deploy, or else the newest decision's failed deploy, once per commit.
  // An incident task retries only the deploy or the plugin hold it answers. The plugin hold of the
  // retried deploy is lifted with the grant; a person's or a kept hold stays.
  private agentRetry(
    target: Target,
    state: CommandState,
    actor: Exclude<Actor, { kind: "panel" }>,
  ): { refusal: ActionRefusal | null; note: string | null } {
    const { store, runs, now } = this.deps;
    if (state.landing !== null) return { refusal: null, note: text.inFlight(state.landing.kind) };
    const { holds, plugin, held, failed } = this.retryCandidates(target, state);
    let attempt: HeldAttempt | null = held ?? failed;
    if (actor.kind === "incident") {
      const ownsHold =
        plugin !== null &&
        (plugin.generation === holdGeneration(actor.stopKey) ||
          (held !== null && actor.stopKey === `attempt:${held.id}`));
      const ownsFailure =
        plugin === null && failed !== null && actor.stopKey === `attempt:${failed.id}`;
      if (!ownsHold && !ownsFailure)
        return { refusal: "not_this_incident", note: text.notThisIncident };
      if (holds.some((h) => h.cause !== "plugin"))
        return { refusal: "held_by_person", note: text.heldByPerson };
      attempt = ownsHold ? held : failed;
    }
    if (attempt === null) return { refusal: "not_allowed", note: text.agentNothingToRetry };
    if (!runs.takeAgentRetry(target.id, `commit:${attempt.commit}`, actorName(actor), now()))
      return { refusal: "agent_retry_used", note: text.agentRetryUsed(attempt.commit) };
    const retryable: Retryable = { attempt, backoffs: [], retryAt: false };
    store.grantRetry(target.id, retryable, now());
    if (plugin !== null && held === attempt)
      runs.liftHolds(target.id, ["plugin"], plugin.generation);
    return {
      refusal: null,
      note: text.cleared(clearedItems(retryable), runs.isHeld(target.id)),
    };
  }

  private decision(target: Target): DecisionRow | null {
    return this.deps.store.newestDecision(target.id, ["held"]);
  }

  private commandState(target: Target): CommandState {
    const { store, runs } = this.deps;
    const landing = store.liveLanding(target.id);
    const hold = runs.hold(target.id);
    const decision = this.decision(target);
    return {
      landing:
        landing === null
          ? null
          : landing.kind === "merge"
            ? { kind: "merge", pr: landing.pr, sha: landing.head }
            : { kind: "deploy", sha: landing.commit },
      hold: hold === null ? null : { reason: hold.reason, person: hold.cause === "person" },
      decision: decision === null ? null : { line: decision.line, retryable: decision.retryable },
    };
  }

  private compose(target: Target, parts: readonly StatusPart[]): string {
    return parts.map((part) => this.part(target, part)).join(". ");
  }

  private part(target: Target, part: StatusPart): string {
    const { store, runs, now } = this.deps;
    switch (part.kind) {
      case "landing": {
        if (part.landing.kind === "merge") return text.merging(part.landing.pr, part.landing.sha);
        const live = store.liveLanding(target.id);
        const minutes =
          live?.kind === "deploy" ? Math.floor((now() - live.startedAt) / 60_000) : null;
        return text.deploying(part.landing.sha, minutes);
      }
      case "held": {
        const since = runs.hold(target.id)?.since ?? null;
        return part.reason === null ? text.stoppedByStop(since) : text.stopped(part.reason, since);
      }
      case "before_stop":
        return text.beforeStop(this.line(target, part.line));
      case "decision":
        return this.line(target, part.line);
      case "no_decision":
        return text.noDecision;
    }
  }

  private line(target: Target, line: Line): string {
    const decision = this.decision(target);
    const shadow = decision?.mode === "shadow";
    if (line.kind === "merging")
      return shadow ? text.shadowMerge(line.pr, line.sha) : text.merging(line.pr, line.sha);
    if (line.kind === "deploying")
      return shadow ? text.shadowDeploy(line.sha) : text.deploying(line.sha, null);
    const since = decision?.line.kind === line.kind ? decision.at : null;
    const plain = this.plainLine(target, line, since);
    return shadow ? text.shadow(plain) : plain;
  }

  private plainLine(target: Target, line: Line, since: number | null): string {
    const { store } = this.deps;
    const condition = (key: string) => store.condition(target.id, key);
    switch (line.kind) {
      case "landing":
      case "merging":
      case "deploying":
        return text.noDecision;
      case "held":
        return line.reason === null ? text.stoppedByStop(null) : text.stopped(line.reason, null);
      case "unreadable":
        return text.unreadable(line.fact, condition("unreadable")?.since ?? null);
      case "github_limit":
        return text.githubLimit(line.until, line.reason);
      case "record_unknown":
        return text.recordUnknown;
      case "stop_pending":
        return text.stopPending(line.commit);
      case "off_main":
        return text.offMain(line.commit);
      case "retry_at": {
        const row = condition(line.blocked ? "deploy_blocked" : "deploy_not_run");
        if (row?.kind === "deploy_blocked") return text.deployBlocked(row.plugins, line.at);
        return text.deployNotRun(row?.kind === "deploy_not_run" ? row.reason : "", line.at);
      }
      case "up_to_date":
        return text.upToDate(line.sha);
      case "build_running":
        return text.buildRunning(line.sha, since);
      case "build_missing":
        return text.buildMissing(line.sha, line.since);
      case "none_mergeable":
        return text.noneMergeable(line.skipped);
      case "not_deployable":
        switch (line.cause) {
          case "red":
            return text.red(line.sha);
          case "missing":
            return text.missing(line.sha, store.missingSince(target.id)?.since ?? null);
          case "failed":
            return text.failed(line.sha, line.reason);
          case "prepare_failed":
            return text.prepareFailed(line.sha, line.reason);
        }
    }
  }
}

class Pass {
  private language: CardLanguage | null = null;
  private reportFailure: string | null = null;

  constructor(
    private readonly deps: LandingDeps,
    private readonly target: Target,
    private readonly lease: Lease,
    private readonly queue: () => readonly QueuedPr[],
    private readonly admitted: () => boolean,
  ) {}

  private get id(): string {
    return this.target.id;
  }

  private get store(): LandingStore {
    return this.deps.store;
  }

  private now(): number {
    return this.deps.now();
  }

  private alive(): boolean {
    return this.store.renewLease(this.lease, this.now());
  }

  async run(): Promise<void> {
    const read = await this.installed(false);
    const live = this.store.liveLanding(this.id);
    if (live !== null) {
      await this.recognise(live, read);
      if (!this.alive()) return;
    }
    const record = read.ok ? read.record : null;
    if (record !== null) {
      if (!this.store.isBootstrapped(this.id))
        this.store.bootstrap(this.lease, bootstrapReported(record), this.now());
      await this.report(record);
      if (!this.alive()) return;
    }
    this.deliverOwed();
    const ready = this.ready(this.queue());
    const log = new ReadLog(this.reads());
    const decided = await decide(
      this.localFacts(record, this.store.liveLanding(this.id) !== null, ready),
      log.first(),
    );
    const decision: Decision =
      !read.ok && decided.line.kind === "record_unknown"
        ? { ...decided, line: { kind: "unreadable", fact: read.fact } }
        : decided;
    if (!this.alive()) return;
    const written = this.store.writeDecision(this.lease, this.target.mode, decision, this.now());
    if (written === "fenced") return;
    this.upkeep(decision, ready, written === "written");
    await this.tellBlocked(decision, ready);
    await this.tellBuild(decision);
    if (this.target.mode === "live" && this.alive()) {
      if (decision.action.kind === "merge") await this.merge(decision.action, log);
      if (decision.action.kind === "deploy") await this.deploy(decision.action);
    }
    this.store.prune(
      this.lease,
      record === null ? null : new Set(record.attempts.map((entry) => entry.id)),
      this.now(),
    );
  }

  private async installed(plugins: boolean): Promise<Installed> {
    const path = this.target.installRecord;
    if (path === undefined) return { ok: false, fact: RECORD_FACT };
    try {
      const read = await this.deps.io.host.releaseInstalled({ installRecord: path, plugins });
      return { ok: true, record: read.record, plugins: read.plugins ?? null };
    } catch (error) {
      this.deps.io.warn(`${this.id}: install record: ${brief(error)}`);
      return { ok: false, fact: plugins ? PLUGIN_LIST_FACT : RECORD_FACT };
    }
  }

  private ready(queued: readonly QueuedPr[]): ReadyPr[] {
    const merged = this.store.mergedHeads(this.id);
    return queued
      .filter((row) => !merged.has(`${row.pr}:${row.sha}`))
      .map((row) => {
        const condition = this.store.condition(this.id, `pr:${row.pr}`);
        const same = condition?.kind === "pr" && condition.head === row.sha ? condition : null;
        return {
          pr: row.pr,
          head: row.sha,
          backoffUntil: same?.backoffUntil ?? null,
          detail: same?.detail ?? null,
          detailAt: same?.readAt ?? null,
        };
      });
  }

  private localFacts(
    record: InstallRecord | null,
    landing: boolean,
    ready: readonly ReadyPr[],
  ): LocalFacts {
    const hold = this.deps.runs.hold(this.id);
    return {
      now: this.now(),
      landing,
      hold: hold === null ? null : { reason: hold.reason },
      record,
      permissions: new Set(this.store.permissions(this.id).map((row) => row.attemptId)),
      retryAt: this.store.retryAt(this.id),
      reported: this.store.reportedAttempts(this.id),
      previousRetryable: this.store.newestDecision(this.id)?.retryable ?? NOTHING_TO_RETRY,
      missingSince: this.store.missingSince(this.id),
      ready,
    };
  }

  private reads(): Reads {
    const { github, host } = this.deps.io;
    const { signal } = this.deps;
    const { repo, workflow, buildJobs, repoPath } = this.target;
    return {
      main: () => attempt("main", () => github.mainHead(repo, signal)),
      build: (sha) =>
        attempt(`the main build of ${sha.slice(0, 7)}`, () =>
          github.buildVerdict(
            { repo, workflow: workflow ?? "", sha, buildJobs: buildJobs ?? [] },
            signal,
          ),
        ),
      chain: async (installed, main): Promise<Read<Chain>> => {
        const first = installed[0];
        if (first === undefined) return { ok: false, fact: CHAIN_FACT };
        const read = await attempt(CHAIN_FACT, () =>
          host.releaseChain({
            repoPath,
            remote: REMOTE,
            main,
            installed: [...installed],
          }),
        );
        if (!read.ok) return read;
        const chain = read.value;
        switch (chain.status) {
          case "unknown":
            return { ok: false, fact: CHAIN_FACT };
          case "off_main":
            return { ok: true, value: { offMain: true, commit: chain.base ?? first } };
          case "ok":
            return { ok: true, value: { offMain: false, base: chain.base, commits: chain.chain } };
        }
      },
      plugins: async () => {
        const read = await this.installed(true);
        return read.ok && read.plugins !== null
          ? { ok: true, value: read.plugins }
          : { ok: false, fact: PLUGIN_LIST_FACT };
      },
      pr: (number) =>
        attempt(`#${number}`, async (): Promise<PrDetail> => {
          const pull = await github.pullDetail(repo, number, signal);
          return {
            open: pull.state === "open" && !pull.merged,
            draft: pull.draft,
            base: pull.baseRef,
            head: pull.headSha,
            mergeable: pull.mergeableState,
          };
        }),
      contains: (head, main) =>
        attempt(`whether ${head.slice(0, 7)} contains main`, async () => {
          const status = await github.compareStatus(repo, main, head, signal);
          return status === "ahead" || status === "identical";
        }),
    };
  }

  private async recognise(landing: LandingRow, read: Installed): Promise<void> {
    if (landing.kind === "merge") await this.recogniseMerge(landing);
    else await this.recogniseDeploy(landing, read);
  }

  private endMerge(landing: MergeLanding, end: MergeEnd): void {
    this.store.endMerge(this.lease, landing.attemptId, end, this.now());
  }

  private async recogniseMerge(landing: MergeLanding): Promise<void> {
    if (landing.answerStatus === null && this.now() < landing.deadline + RECOGNISE_AFTER_MS) return;
    const { github } = this.deps.io;
    const { signal } = this.deps;
    let pull;
    try {
      pull = await github.pullDetail(landing.repo, landing.pr, signal);
    } catch (error) {
      this.deps.io.warn(`${this.id}: merge of #${landing.pr}: ${brief(error)}`);
      return;
    }
    if (!pull.merged) {
      const status = landing.answerStatus;
      this.endMerge(landing, {
        state: "not_merged",
        detail: status === null ? "no answer" : `answer ${status}`,
      });
      if (
        status !== null &&
        (status < 200 || status >= 300) &&
        pull.state === "open" &&
        !pull.draft &&
        pull.headSha === landing.head
      )
        await this.refused(landing.pr, landing.head, status);
      return;
    }
    if (pull.baseRef !== "main") {
      const reason = text.mergedInto(pull.baseRef);
      this.stop(`stop:merge:${landing.attemptId}`, reason);
      this.endMerge(landing, { state: "stopped", detail: reason });
      return;
    }
    const merge = pull.mergeCommitSha;
    if (pull.headSha !== landing.head || merge === null) {
      this.endMerge(landing, { state: "merged_elsewhere" });
      return;
    }
    let parents: string[];
    try {
      parents = await github.commitParents(landing.repo, merge, signal);
    } catch (error) {
      this.deps.io.warn(`${this.id}: merge commit of #${landing.pr}: ${brief(error)}`);
      return;
    }
    const [parent, second] = parents;
    this.endMerge(
      landing,
      parents.length === 2 && parent !== undefined && second === landing.head
        ? { state: "merged", mergeSha: merge, parentSha: parent }
        : { state: "merged_elsewhere" },
    );
  }

  private async recogniseDeploy(landing: DeployLanding, read: Installed): Promise<void> {
    let status: ReleaseCommandState;
    try {
      status = await this.deps.io.host.releaseCommandStatus({
        targetId: this.id,
        attemptId: landing.attemptId,
        step: DEPLOY_STEP,
        run: 0,
      });
    } catch (error) {
      this.deps.io.warn(`${this.id}: deploy ${landing.attemptId}: ${brief(error)}`);
      return;
    }
    const now = this.now();
    if (status.status === "running") return;
    if (status.status === "absent" && now < landing.deadline + RECOGNISE_AFTER_MS) return;
    if (!read.ok || read.record === null) {
      if (now - landing.startedAt < RECORD_UNREADABLE_STOP_MS) return;
      const reason = text.recordUnreadable(landing.commit);
      this.stop(`stop:record:${landing.attemptId}`, reason, {
        id: landing.attemptId,
        commit: landing.commit,
      });
      await this.endDeploy(landing, "stopped", reason);
      return;
    }
    const entry = read.record.attempts.findLast((row) => row.id === landing.attemptId);
    const outcome = outcomeOf(entry);
    switch (outcome.state) {
      case "done":
        await this.endDeploy(landing, "done", null);
        this.clear("deploy_not_run", "deploy_blocked", "mismatch");
        return;
      case "failed":
        await this.endDeploy(landing, "failed", entry?.reason ?? entry?.cause ?? null);
        this.clear("deploy_not_run", "deploy_blocked");
        return;
      case "stopped": {
        const reason = stopText(outcome.stop);
        this.stop(`stop:${landing.attemptId}`, reason, {
          id: landing.attemptId,
          commit: landing.commit,
        });
        await this.endDeploy(landing, "stopped", reason);
        this.clear("deploy_not_run", "deploy_blocked");
        return;
      }
      case "not_run": {
        const reason =
          entry === undefined
            ? exitReason(status)
            : entry.phase === "preparing"
              ? "interrupted before any change"
              : (entry.cause ?? "not run");
        await this.endDeploy(landing, "not_run", reason);
        this.notRun(outcome.blocked ? (entry?.plugins ?? []) : null, reason, outcome.retryAfterMs);
        return;
      }
    }
  }

  private async endDeploy(
    landing: DeployLanding,
    state: "done" | "failed" | "not_run" | "stopped",
    detail: string | null,
  ): Promise<void> {
    this.store.endDeploy(this.lease, landing.attemptId, state, detail, this.now());
    try {
      await this.deps.io.host.releaseCleanup({
        targetId: this.id,
        attemptId: landing.attemptId,
        repoPath: this.target.repoPath,
      });
    } catch (error) {
      this.deps.io.warn(`${this.id}: deploy tree ${landing.attemptId}: ${brief(error)}`);
    }
  }

  private notRun(blocked: readonly string[] | null, reason: string, retryAfterMs: number): void {
    const now = this.now();
    const key = blocked === null ? "deploy_not_run" : "deploy_blocked";
    const previous = this.store.condition(this.id, key);
    const since = previous?.since ?? now;
    const count =
      previous?.kind === "deploy_not_run" || previous?.kind === "deploy_blocked"
        ? previous.count + 1
        : 1;
    const input: ConditionInput =
      blocked === null
        ? { kind: "deploy_not_run", reason, since, count, retryAt: now + retryAfterMs }
        : { kind: "deploy_blocked", plugins: blocked, since, count, retryAt: now + retryAfterMs };
    this.store.putCondition(this.lease, input, now);
    this.clear(blocked === null ? "deploy_blocked" : "deploy_not_run");
    if (blocked !== null || now - since >= INCIDENT_AFTER_MS)
      this.store.appendIncidents(
        this.lease,
        [{ key: `${key}:${since}`, kind: "condition", detail: blocked?.join(", ") ?? reason }],
        now,
      );
  }

  private clear(...keys: string[]): void {
    for (const key of keys)
      if (this.store.condition(this.id, key) !== null)
        this.store.deleteCondition(this.lease, key, this.now());
  }

  private stop(key: string, reason: string, attempt: HeldAttempt | null = null): void {
    const now = this.now();
    this.deps.db.transaction(() => {
      const appended = this.store.appendIncidents(
        this.lease,
        [{ key, kind: "hold", detail: reason }],
        now,
      );
      if (appended === 1) this.deps.runs.addHold(this.id, "plugin", reason, "plugin", now, attempt);
    })();
  }

  private async report(record: InstallRecord): Promise<void> {
    const reported = this.store.reportedAttempts(this.id);
    for (const entry of owedReports(record, reported)) {
      const stop = reportOf(entry)?.stop ?? null;
      if (stop !== null)
        this.stop(`stop:${entry.id}`, stopText(stop), { id: entry.id, commit: entry.commit });
    }
    for (const entry of outstanding(record, reported)) {
      if (!this.alive()) return;
      if (!(await this.reportAttempt(entry))) return;
    }
  }

  private async reportAttempt(entry: Attempt): Promise<boolean> {
    const report = reportOf(entry);
    if (report === null) return true;
    const outbox: OutboxMessage[] = [];
    const incidents: IncidentInput[] = [];
    const owed: OwedMessage[] = [];
    if (report.tell !== null) {
      const authors = await this.attribute(entry);
      if (authors === null) return false;
      const language = await this.lang();
      for (const author of authors) {
        const message = {
          repo: this.target.repo,
          pr: author.pr,
          kind: report.tell,
          text:
            report.tell === "on_server"
              ? messages.onServer(language, author.pr, author.commit, entry.commit)
              : messages.failed(
                  language,
                  author.pr,
                  entry.commit,
                  entry.reason ?? entry.cause ?? "",
                  entry.restoredTo ?? entry.from,
                  report.tell === "failed",
                ),
        };
        const address = this.address(author.pr);
        if (address === null || address.server === null || address.thread === null) {
          owed.push(message);
          if (address !== null)
            incidents.push({
              key: `no_address:${entry.id}:${author.pr}`,
              kind: "no_address",
              detail: `#${author.pr}`,
            });
          continue;
        }
        outbox.push({
          ...message,
          serverId: address.server,
          threadId: address.thread,
          headSha: address.head,
        });
      }
    }
    const nobody = report.tell === "failed" && outbox.length === 0;
    if (report.incident || nobody)
      incidents.push({
        key: `attempt:${entry.id}`,
        kind: "attempt",
        detail: [entry.outcome, entry.cause, entry.commit.slice(0, 7), entry.reason]
          .filter((part) => part !== null && part !== "")
          .join(" "),
      });
    return (
      this.store.report(
        this.lease,
        { fact: { kind: "attempt", id: entry.id }, messages: outbox, incidents, owed },
        this.now(),
      ) !== "fenced"
    );
  }

  private deliverOwed(): void {
    const now = this.now();
    for (const owed of this.store.owed(this.id)) {
      // A target id can later name another repository; its pull request numbers are not this one's.
      if (owed.repo !== this.target.repo) continue;
      const address = this.address(owed.pr);
      if (address === null || address.server === null || address.thread === null) continue;
      const delivered = this.store.deliverOwed(
        this.lease,
        owed,
        { serverId: address.server, threadId: address.thread, headSha: address.head },
        now,
      );
      if (!delivered && !this.alive()) return;
    }
  }

  private async attribute(entry: Attempt): Promise<{ pr: number; commit: string }[] | null> {
    let commits: string[];
    try {
      ({ commits } = await this.deps.io.host.releaseRange({
        repoPath: this.target.repoPath,
        from: entry.from,
        commit: entry.commit,
      }));
    } catch (error) {
      this.failedRead(`the commits of deploy ${entry.id}`, error);
      return null;
    }
    const authors: { pr: number; commit: string }[] = [];
    for (const commit of commits) {
      const prs = await this.pullsOf(commit);
      if (prs === null) return null;
      for (const pr of prs) authors.push({ pr, commit });
    }
    return authors;
  }

  private async pullsOf(commit: string): Promise<number[] | null> {
    const own = this.store.mergedBy(this.id, commit);
    if (own !== null) return [own];
    try {
      return await this.deps.io.github.mergedPullsOf(this.target.repo, commit, this.deps.signal);
    } catch (error) {
      this.failedRead(`the pull requests of ${commit.slice(0, 7)}`, error);
      return null;
    }
  }

  private failedRead(fact: string, error: unknown): void {
    this.deps.io.warn(`${this.id}: ${fact}: ${brief(error)}`);
    // A GitHub limit is shown by the decision's own reads; the report waits for it unblamed.
    if (!(error instanceof GitHubWaiting)) this.reportFailure ??= fact;
  }

  private address(pr: number): Address | null {
    return (
      this.deps.db
        .prepare<[string, number], Address>(
          `SELECT delivery_server_id AS server, delivery_thread_id AS thread, head_sha AS head
           FROM pr_links WHERE repo = ? AND number = ? AND link_kind IS NOT NULL`,
        )
        .get(this.target.repo, pr) ?? null
    );
  }

  private async lang(): Promise<CardLanguage> {
    this.language ??= await this.deps.io.language();
    return this.language;
  }

  private upkeep(decision: Decision, ready: readonly ReadyPr[], written: boolean): void {
    const now = this.now();
    const { observed, line } = decision;

    const unreadable = line.kind === "unreadable" ? line.fact : this.reportFailure;
    if (unreadable !== null) {
      const previous = this.store.condition(this.id, "unreadable");
      const since = previous?.since ?? now;
      this.store.putCondition(
        this.lease,
        {
          kind: "unreadable",
          fact: unreadable,
          since,
          count: previous?.kind === "unreadable" ? previous.count + 1 : 1,
        },
        now,
      );
      if (now - since >= INCIDENT_AFTER_MS)
        this.store.appendIncidents(
          this.lease,
          [{ key: `unreadable:${since}`, kind: "condition", detail: unreadable }],
          now,
        );
    } else if (observed.main !== null) this.clear("unreadable");

    const main = observed.main;
    if (main !== null) {
      const missing = this.store.missingSince(this.id);
      const verdict = observed.builds.find(([sha]) => sha === main)?.[1];
      if (verdict === "none") {
        if (missing?.sha !== main)
          this.store.putCondition(
            this.lease,
            { kind: "build_missing", sha: main, since: now },
            now,
          );
      } else if (missing !== null && (missing.sha !== main || verdict !== undefined))
        this.clear("build_missing");
    }

    if (observed.mismatch) {
      const previous = this.store.condition(this.id, "mismatch");
      const since = previous?.since ?? now;
      this.store.putCondition(
        this.lease,
        {
          kind: "mismatch",
          sha: main ?? "",
          since,
          count: previous?.kind === "mismatch" ? previous.count + 1 : 1,
        },
        now,
      );
      this.store.appendIncidents(
        this.lease,
        [{ key: `mismatch:${since}`, kind: "condition", detail: main }],
        now,
      );
    } else if (decision.action.kind === "merge" && decision.action.gate === "normal")
      this.clear("mismatch");

    const queued = new Map(ready.map((pr) => [pr.pr, pr]));
    for (const [pr, detail] of observed.details) {
      const entry = queued.get(pr);
      if (entry === undefined) continue;
      const previous = this.store.condition(this.id, `pr:${pr}`);
      const same = previous?.kind === "pr" && previous.head === entry.head ? previous : null;
      this.store.putCondition(
        this.lease,
        {
          kind: "pr",
          pr,
          head: entry.head,
          since: same?.since ?? now,
          blockedSince:
            detail.mergeable === "blocked" && detail.head === entry.head
              ? (same?.blockedSince ?? now)
              : null,
          refusals: same?.refusals ?? 0,
          backoffUntil: same?.backoffUntil ?? null,
          readAt: now,
          detail,
        },
        now,
      );
    }
    for (const row of this.store.conditions(this.id))
      if (row.kind === "pr" && !queued.has(row.pr)) this.clear(row.key);

    if (written && (line.kind === "record_unknown" || line.kind === "off_main"))
      this.store.appendIncidents(
        this.lease,
        [
          {
            key: `${line.kind}:${now}`,
            kind: "condition",
            detail: line.kind === "off_main" ? line.commit : null,
          },
        ],
        now,
      );
  }

  private async refused(pr: number, head: string, status: number): Promise<void> {
    const now = this.now();
    const previous = this.store.condition(this.id, `pr:${pr}`);
    const same = previous?.kind === "pr" && previous.head === head ? previous : null;
    const refusals = (same?.refusals ?? 0) + 1;
    const backoff = refusals >= REFUSALS_BEFORE_BACKOFF;
    this.store.putCondition(
      this.lease,
      {
        kind: "pr",
        pr,
        head,
        since: same?.since ?? now,
        blockedSince: same?.blockedSince ?? null,
        refusals,
        backoffUntil: backoff
          ? now + Math.min(BACKOFF_MS * 2 ** (refusals - REFUSALS_BEFORE_BACKOFF), BACKOFF_MAX_MS)
          : null,
        readAt: same?.readAt ?? null,
        detail: same?.detail ?? null,
      },
      now,
    );
    if (backoff) {
      const language = await this.lang();
      this.tellAuthor(pr, head, messages.refused(language, pr, head, status));
    }
  }

  private async tellBlocked(decision: Decision, ready: readonly ReadyPr[]): Promise<void> {
    const now = this.now();
    const queued = new Map(ready.map((pr) => [pr.pr, pr]));
    for (const [pr, detail] of decision.observed.details) {
      const entry = queued.get(pr);
      if (entry === undefined || detail.head !== entry.head) continue;
      const row = this.store.condition(this.id, `pr:${pr}`);
      if (row?.kind !== "pr") continue;
      let since: number | null = null;
      if (detail.mergeable === "dirty") since = row.since;
      else if (
        detail.mergeable === "blocked" &&
        row.blockedSince !== null &&
        now - row.blockedSince >= BLOCKED_TELL_MS
      )
        since = row.blockedSince;
      if (since === null) continue;
      const language = await this.lang();
      this.tellAuthor(
        pr,
        entry.head,
        messages.blocked(language, pr, entry.head, detail.mergeable, since),
      );
    }
  }

  private tellAuthor(pr: number, head: string, body: string): void {
    const fact: ReportedFact = { kind: "blocked", pr, head };
    const address = this.address(pr);
    const server = address?.server ?? null;
    const thread = address?.thread ?? null;
    this.store.report(
      this.lease,
      server === null || thread === null
        ? {
            fact,
            messages: [],
            incidents: [{ key: factKey(fact), kind: "no_address", detail: `#${pr}` }],
          }
        : {
            fact,
            messages: [
              {
                serverId: server,
                threadId: thread,
                repo: this.target.repo,
                pr,
                headSha: head,
                kind: "blocked",
                text: body,
              },
            ],
            incidents: [],
          },
      this.now(),
    );
  }

  private async tellBuild(decision: Decision): Promise<void> {
    const main = decision.observed.main;
    if (main === null) return;
    const verdict = decision.observed.builds.find(([sha]) => sha === main)?.[1];
    const missing = this.store.missingSince(this.id);
    let kind: "red" | "missing" | null = null;
    if (verdict === "red") kind = "red";
    else if (
      verdict === "none" &&
      missing?.sha === main &&
      this.now() - missing.since >= MISSING_BUILD_MS
    )
      kind = "missing";
    if (kind === null) return;
    const fact: ReportedFact = { kind: "build", sha: main, verdict: kind };
    if (this.store.isReported(this.id, fact)) return;
    const prs = await this.pullsOf(main);
    if (prs === null) return;
    const language = await this.lang();
    const outbox: OutboxMessage[] = [];
    const incidents: IncidentInput[] = [];
    for (const pr of prs) {
      const address = this.address(pr);
      if (address === null) continue;
      if (address.server === null || address.thread === null) {
        incidents.push({
          key: `no_address:${factKey(fact)}:${pr}`,
          kind: "no_address",
          detail: `#${pr}`,
        });
        continue;
      }
      outbox.push({
        serverId: address.server,
        threadId: address.thread,
        repo: this.target.repo,
        pr,
        headSha: address.head,
        kind: kind === "red" ? "build_red" : "build_missing",
        text:
          kind === "red"
            ? messages.buildRed(language, pr, main)
            : messages.buildMissing(language, pr, main, this.target.workflow ?? ""),
      });
    }
    if (outbox.length === 0) incidents.push({ key: factKey(fact), kind: "build", detail: main });
    this.store.report(this.lease, { fact, messages: outbox, incidents }, this.now());
  }

  private async merge(action: Extract<Action, { kind: "merge" }>, log: ReadLog): Promise<void> {
    const attemptId = this.deps.newId();
    if (
      !this.store.insertMerge(
        this.lease,
        { attemptId, repo: this.target.repo, pr: action.pr, head: action.head, base: action.main },
        this.now(),
      )
    )
      return;
    const drop = (why: string): void => {
      this.store.endMerge(
        this.lease,
        attemptId,
        { state: "not_merged", detail: `not sent: ${why}` },
        this.now(),
      );
    };
    const read = await this.installed(action.gate === "normal");
    if (!read.ok) return drop(read.fact);
    const ready = this.ready(this.queue())
      .filter((pr) => pr.pr === action.pr)
      .map((pr) => ({ ...pr, detail: null, detailAt: null }));
    const check = await decide(
      this.localFacts(read.record, false, ready),
      log.recheck(action.main, read.plugins),
    );
    if (JSON.stringify(check.action) !== JSON.stringify(action)) return drop(check.line.kind);
    // Asked again inside the GitHub request slot: the target may change while the merge waits there.
    const unsendable = (): string | null => {
      if (!this.admitted()) return "settings";
      const current = this.deps.usable(this.id);
      if (
        current?.mode !== "live" ||
        current.landing !== "github" ||
        JSON.stringify(current) !== JSON.stringify(this.target)
      )
        return "target";
      if (this.deps.runs.isHeld(this.id)) return "held";
      const landing = this.store.landing(this.id, attemptId);
      const now = this.now();
      if (
        landing?.kind !== "merge" ||
        landing.state !== "sending" ||
        !this.store.holdsLease(this.lease, now) ||
        now >= landing.deadline
      )
        return "lease";
      return null;
    };
    const why = unsendable();
    if (why !== null) return drop(why);
    const landing = this.store.landing(this.id, attemptId);
    if (landing?.kind !== "merge") return drop("lease");
    let answer: GateMergeResult;
    try {
      answer = await this.deps.io.host.ghMerge(
        {
          repo: this.target.repo,
          number: action.pr,
          head: action.head,
          deadline: landing.deadline,
        },
        unsendable,
      );
    } catch (error) {
      this.deps.io.warn(`${this.id}: merge of #${action.pr}: ${brief(error)}`);
      return;
    }
    if (answer.status === "refused" || answer.status === "withdrawn") return drop(answer.reason);
    if (answer.status === "no_answer") return;
    this.store.recordMergeAnswer(this.lease, attemptId, answer.httpStatus, this.now());
    const sent = this.store.landing(this.id, attemptId);
    if (sent?.kind === "merge" && sent.state === "sending") await this.recogniseMerge(sent);
  }

  private async deploy(action: Extract<Action, { kind: "deploy" }>): Promise<void> {
    const { deployScript, installRecord, workflow, buildJobs } = this.target;
    if (
      deployScript === undefined ||
      installRecord === undefined ||
      workflow === undefined ||
      buildJobs === undefined
    )
      return;
    const attemptId = this.deps.newId();
    if (
      !this.store.insertDeploy(
        this.lease,
        { attemptId, commit: action.commit, retryOf: action.retryOf, repo: this.target.repo },
        this.now(),
      )
    )
      return;
    const landing = this.store.landing(this.id, attemptId);
    if (landing?.kind !== "deploy") return;
    let started: ReleaseDeployStart;
    try {
      started = await this.deps.io.host.releaseDeployStart({
        targetId: this.id,
        attemptId,
        repoPath: this.target.repoPath,
        commit: action.commit,
        deadline: landing.deadline,
        deployScript,
        installRecord,
        workflow,
        buildJobs: [...buildJobs],
        ...(action.retryOf === null ? {} : { retryOf: action.retryOf }),
      });
    } catch (error) {
      this.deps.io.warn(`${this.id}: deploy of ${action.commit.slice(0, 7)}: ${brief(error)}`);
      return;
    }
    if (started.status === "refused") {
      const reason = `${started.reason}: ${started.message}`;
      await this.endDeploy(landing, "not_run", reason);
      this.notRun(null, reason, RETRY_AFTER_NOT_RUN_MS);
    }
  }
}
