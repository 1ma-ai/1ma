import { randomUUID } from "node:crypto";
import type {
  ReleaseCleanupInput,
  ReleaseCommandState,
  ReleaseCommandStatusInput,
  ReleasePrepareInput,
  ReleasePrepareOutput,
  ReleasePushInput,
  ReleasePushOutput,
  ReleaseReadRemoteInput,
  ReleaseRevertInput,
  ReleaseStartCommandInput,
} from "../host-contract.js";
import type {
  Intent,
  ReleaseMode,
  ReleaseStore,
  RunHead,
  RunOutcome,
  RunPatch,
  RunRow,
  RunStep,
} from "./store.js";

export const DEFAULT_TIMEOUTS = {
  preparing: 30 * 60_000,
  pushing: 30 * 60_000,
  reverting: 30 * 60_000,
  verify: 60 * 60_000,
  deploy: 30 * 60_000,
  deployed: 30 * 60_000,
} as const;
const STEP_GRACE_MS = 2 * 60_000;
const CLAIM_LEASE_MS = 15 * 60_000;
const DEPLOY_FAILED_EXIT = 2;

export interface ReleaseHost {
  releasePrepare(input: ReleasePrepareInput): Promise<ReleasePrepareOutput>;
  releaseStartCommand(input: ReleaseStartCommandInput): Promise<ReleaseCommandState>;
  releaseCommandStatus(input: ReleaseCommandStatusInput): Promise<ReleaseCommandState>;
  releaseReadRemote(input: ReleaseReadRemoteInput): Promise<{ sha: string | null }>;
  releasePush(input: ReleasePushInput): Promise<ReleasePushOutput>;
  releaseRevertCommit(input: ReleaseRevertInput): Promise<{ revertSha: string }>;
  releaseCleanup(input: ReleaseCleanupInput): Promise<unknown>;
}

export interface ReleaseTargetConfig {
  repo: string;
  repoPath: string;
  remote: string;
  branch: string;
  verify: string[];
  deploy: string[];
  deployed: string[];
  timeouts: Record<keyof typeof DEFAULT_TIMEOUTS, number>;
  mode: ReleaseMode;
}

export interface PullState {
  open: boolean;
  draft: boolean;
  headSha: string;
  base: string;
}

export interface QueuedHead {
  pr: number;
  sha: string;
  // The review attempt that released the head; a later one makes the head a new input.
  review?: string;
}

export interface ReleaseDeps {
  store: ReleaseStore;
  host: ReleaseHost;
  config: ReleaseTargetConfig;
  queue(): Promise<QueuedHead[]>;
  readPulls(heads: readonly QueuedHead[]): Promise<(PullState | null)[]>;
  // Whether the head's reviews still release it: a later pass may learn that a reviewer shares a
  // family with an author.
  reviewed(head: QueuedHead): boolean;
  newAttemptId(): string;
  now(): number;
}

export type AdvanceAction =
  | "idle"
  | "unchanged"
  | "held"
  | "busy"
  | "started"
  | "prepared"
  | "waiting"
  | "verify_retry"
  | "verified"
  | "pushed"
  | "deploy_finished"
  | "deploy_failed"
  | "finished";

export interface AdvanceResult {
  action: AdvanceAction;
  attemptId: string | null;
  step: RunStep | null;
  outcome: RunOutcome | null;
  needsOwner: boolean;
  detail: string | null;
  tail: string | null;
}

interface Turn {
  deps: ReleaseDeps;
  run: RunRow;
  token: string;
}

function result(
  action: AdvanceAction,
  run: RunRow | null,
  extra: Partial<Omit<AdvanceResult, "action" | "attemptId">> = {},
): AdvanceResult {
  return {
    action,
    attemptId: run?.attemptId ?? null,
    step: run?.step ?? null,
    outcome: null,
    needsOwner: false,
    detail: null,
    tail: null,
    ...extra,
  };
}

function move(turn: Turn, action: AdvanceAction, patch: RunPatch, tail: string | null = null) {
  const now = turn.deps.now();
  turn.deps.store.update(turn.run, turn.token, patch, now);
  return result(action, turn.run, {
    step: patch.step ?? turn.run.step,
    outcome: patch.outcome ?? null,
    detail: patch.detail ?? null,
    tail,
  });
}

function next(turn: Turn, step: RunStep, action: AdvanceAction): AdvanceResult {
  return move(turn, action, { step, intent: null, stepStartedAt: turn.deps.now() });
}

function finish(
  turn: Turn,
  step: "done" | "failed",
  outcome: RunOutcome,
  detail: string | null,
  tail: string | null = null,
): AdvanceResult {
  return move(turn, "finished", { step, outcome, detail, intent: null, tail }, tail);
}

function stopForOwner(turn: Turn, detail: string, tail: string | null = null): AdvanceResult {
  turn.deps.store.stopForOwner(turn.run, turn.token, detail, tail, turn.deps.now());
  return result("finished", turn.run, {
    step: "failed",
    outcome: "stopped_unknown",
    needsOwner: true,
    detail,
    tail,
  });
}

function waiting(turn: Turn, detail: string | null = null, tail: string | null = null) {
  return result("waiting", turn.run, { detail, tail });
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function candidateOf(run: RunRow): string {
  if (run.candidateSha === null) throw new Error("release run has no candidate");
  return run.candidateSha;
}

function mergedHeads(run: RunRow): QueuedHead[] {
  return run.heads
    .filter((head) => head.merge === "merged")
    .map(({ pr, sha, review }) => ({ pr, sha, review }));
}

function command(turn: Turn, step: "verify" | "deploy" | "deployed", run = 0) {
  const { config } = turn.deps;
  const worktree = turn.run.worktree;
  if (worktree === null) throw new Error("release run has no worktree");
  return turn.deps.host.releaseStartCommand({
    targetId: turn.run.targetId,
    attemptId: turn.run.attemptId,
    step,
    run,
    cwd: worktree,
    argv: config[step],
    env: {},
    timeoutMs: config.timeouts[step],
  });
}

async function start(deps: ReleaseDeps, targetId: string): Promise<AdvanceResult> {
  if (deps.store.isHeld(targetId)) return result("held", null);
  const queue = await deps.queue();
  if (queue.length === 0) return result("idle", null);
  const { repoPath, remote, branch } = deps.config;
  const { sha } = await deps.host.releaseReadRemote({ repoPath, remote, branch });
  if (sha === null) return result("waiting", null, { detail: `${branch} was not found` });
  const { mode } = deps.config;
  const split = deps.store.splitHeads(targetId, mode);
  const single = queue.find(
    (head) =>
      split.some((one) => one.pr === head.pr && one.sha === head.sha) &&
      !deps.store.unchanged(targetId, mode, sha, [head]),
  );
  if (!single && deps.store.unchanged(targetId, mode, sha, queue)) {
    return result("unchanged", null);
  }
  const attemptId = deps.newAttemptId();
  const heads: RunHead[] = (single ? [single] : queue).map(({ pr, sha: head, review }) => ({
    pr,
    sha: head,
    ...(review === undefined ? {} : { review }),
    merge: "pending",
  }));
  const run = { targetId, attemptId, baseSha: sha, heads, mode, repo: deps.config.repo };
  if (!deps.store.insertRun(run, deps.now())) {
    return result(deps.store.isHeld(targetId) ? "held" : "busy", null);
  }
  return result("started", deps.store.getRun(targetId, attemptId));
}

async function prepare(turn: Turn): Promise<AdvanceResult> {
  const { run, deps } = turn;
  const prepared = await deps.host.releasePrepare({
    targetId: run.targetId,
    attemptId: run.attemptId,
    repoPath: deps.config.repoPath,
    remote: deps.config.remote,
    baseSha: run.baseSha,
    heads: run.heads.map(({ pr, sha }) => ({ pr, sha })),
  });
  const heads = run.heads.map((head) => ({
    ...head,
    merge: prepared.merged.includes(head.pr)
      ? ("merged" as const)
      : prepared.conflicts.includes(head.pr)
        ? ("conflict" as const)
        : ("pending" as const),
  }));
  if (prepared.merged.length === 0) {
    return move(turn, "finished", {
      heads,
      step: "failed",
      outcome: "conflict_only",
      detail: conflictDetail(prepared.conflicts),
    });
  }
  if (prepared.candidateSha === run.baseSha) {
    return move(turn, "finished", {
      heads,
      step: "failed",
      outcome: "nothing",
      detail: "nothing to release: the heads are already in main",
    });
  }
  return move(turn, "prepared", {
    heads,
    candidateSha: prepared.candidateSha,
    worktree: prepared.worktree,
    step: "verifying",
    stepStartedAt: deps.now(),
    detail: prepared.conflicts.length > 0 ? conflictDetail(prepared.conflicts) : null,
  });
}

function conflictDetail(conflicts: number[]): string {
  return `conflict: ${conflicts.map((pr) => `#${pr}`).join(", ")}`;
}

function retryVerify(turn: Turn, detail: string, tail: string | null): AdvanceResult {
  return turn.run.verifyRetries < 1
    ? move(turn, "verify_retry", { verifyRetries: 1, stepStartedAt: turn.deps.now(), detail }, tail)
    : finish(turn, "failed", "unverified", `${detail} twice`, tail);
}

async function verify(turn: Turn): Promise<AdvanceResult> {
  const state = await command(turn, "verify", turn.run.verifyRetries);
  switch (state.status) {
    case "absent":
    case "running":
      return waiting(turn, null, state.tail);
    case "lost":
      return retryVerify(turn, "verification process was lost", state.tail);
    case "finished":
      if (state.signal === "timeout")
        return retryVerify(turn, "verification timed out", state.tail);
      if (state.signal !== null || state.exitCode === null) {
        return retryVerify(
          turn,
          `verification interrupted (${state.signal ?? "no exit code"})`,
          state.tail,
        );
      }
      if (state.exitCode === 0) {
        return turn.run.mode === "shadow"
          ? finish(turn, "done", "shadow", null, state.tail)
          : next(turn, "pushing", "verified");
      }
      return finish(
        turn,
        "failed",
        "red",
        `verification failed (exit ${state.exitCode})`,
        state.tail,
      );
  }
}

function pullMismatch(head: QueuedHead, pull: PullState, branch: string): string | null {
  if (!pull.open) return `#${head.pr} is closed`;
  if (pull.draft) return `#${head.pr} is a draft`;
  if (pull.headSha !== head.sha) return `#${head.pr} has a new head`;
  if (pull.base !== branch) return `#${head.pr} targets ${pull.base}`;
  return null;
}

interface PushPlan {
  intent: Extract<Intent, { action: "push" | "revert" }>;
  // Run again before a push is sent again; a result stops the run instead.
  recheck?: () => Promise<AdvanceResult | null>;
  landed: () => AdvanceResult;
  rejected: (message: string) => Promise<AdvanceResult> | AdvanceResult;
}

async function push(turn: Turn, plan: PushPlan): Promise<AdvanceResult> {
  const { repoPath, remote, branch } = turn.deps.config;
  const outcome = await turn.deps.host.releasePush({
    repoPath,
    remote,
    branch,
    expectedOldSha: plan.intent.old,
    newSha: plan.intent.new,
  });
  if (outcome.status === "pushed") return plan.landed();
  if (outcome.status === "rejected") return plan.rejected(outcome.message);
  return waiting(turn, outcome.message);
}

async function reconcile(turn: Turn, plan: PushPlan): Promise<AdvanceResult> {
  const { repoPath, remote, branch } = turn.deps.config;
  const { sha } = await turn.deps.host.releaseReadRemote({ repoPath, remote, branch });
  if (sha === plan.intent.new) return plan.landed();
  if (sha === plan.intent.old) return (await plan.recheck?.()) ?? push(turn, plan);
  return stopForOwner(
    turn,
    `${branch} is at ${sha ?? "nothing"}, expected ${plan.intent.old} or ${plan.intent.new}`,
  );
}

async function advancePush(turn: Turn): Promise<AdvanceResult> {
  const { run, deps } = turn;
  const candidate = candidateOf(run);
  const plan: PushPlan = {
    intent: { action: "push", old: run.baseSha, new: candidate },
    recheck: () => stillReleased(turn),
    landed: () => next(turn, "deploying", "pushed"),
    rejected: async (message) => {
      const { repoPath, remote, branch } = deps.config;
      const { sha } = await deps.host.releaseReadRemote({ repoPath, remote, branch });
      if (sha === candidate) return plan.landed();
      if (sha === run.baseSha) return stopForOwner(turn, `push rejected: ${message}`);
      return finish(turn, "failed", "nothing", `${branch} moved: ${message}`);
    },
  };
  if (run.intent?.action === "push") return reconcile(turn, plan);
  const stop = await stillReleased(turn);
  if (stop !== null) return stop;
  deps.store.update(run, turn.token, { intent: plan.intent }, deps.now());
  return push(turn, plan);
}

// Every merged head is still open at its head and still released by its reviews; otherwise the run
// ends with nothing published.
async function stillReleased(turn: Turn): Promise<AdvanceResult | null> {
  const { run, deps } = turn;
  const heads = mergedHeads(run);
  const pulls = await deps.readPulls(heads);
  const problems: string[] = [];
  for (const [index, head] of heads.entries()) {
    const pull = pulls[index];
    if (!pull) return waiting(turn, "pull requests were not read completely");
    const problem = pullMismatch(head, pull, deps.config.branch);
    if (problem !== null) problems.push(problem);
    else if (!deps.reviewed(head)) problems.push(`#${head.pr} review no longer counts`);
  }
  return problems.length > 0 ? finish(turn, "failed", "nothing", problems.join("; ")) : null;
}

async function deploy(turn: Turn): Promise<AdvanceResult> {
  const { run, deps } = turn;
  if (run.intent === null) {
    deps.store.update(
      run,
      turn.token,
      { intent: { action: "deploy", sha: candidateOf(run) } },
      deps.now(),
    );
  }
  const state = await command(turn, "deploy");
  if (state.status === "running" || state.status === "absent") {
    return waiting(turn, null, state.tail);
  }
  if (state.status === "lost") return stopForOwner(turn, "deploy process was lost", state.tail);
  if (state.signal === "timeout") return stopForOwner(turn, "deploy timed out", state.tail);
  return move(
    turn,
    "deploy_finished",
    {
      step: "checking_deploy",
      intent: { action: "deployed", sha: candidateOf(run) },
      stepStartedAt: deps.now(),
      detail: state.exitCode === 0 ? null : `deploy exited ${state.exitCode ?? state.signal}`,
    },
    state.tail,
  );
}

async function checkDeploy(turn: Turn): Promise<AdvanceResult> {
  const state = await command(turn, "deployed");
  if (state.status === "running" || state.status === "absent") {
    return waiting(turn, null, state.tail);
  }
  if (state.status === "lost") {
    return stopForOwner(turn, "deploy outcome check was lost", state.tail);
  }
  if (state.exitCode === 0 && state.signal === null) {
    return finish(turn, "done", "released", null, state.tail);
  }
  if (state.exitCode === DEPLOY_FAILED_EXIT && state.signal === null) {
    return move(
      turn,
      "deploy_failed",
      { step: "reverting", intent: null, stepStartedAt: turn.deps.now(), detail: "deploy failed" },
      state.tail,
    );
  }
  return stopForOwner(
    turn,
    `deploy outcome unknown (${state.signal ?? `exit ${state.exitCode}`})`,
    state.tail,
  );
}

async function revert(turn: Turn): Promise<AdvanceResult> {
  const { run, deps } = turn;
  const candidate = candidateOf(run);
  const plan = (intent: PushPlan["intent"]): PushPlan => ({
    intent,
    landed: () => finish(turn, "done", "reverted", run.detail),
    rejected: (message) => stopForOwner(turn, `revert push rejected: ${message}`),
  });
  if (run.intent?.action === "revert") return reconcile(turn, plan(run.intent));
  const { revertSha } = await deps.host.releaseRevertCommit({
    targetId: run.targetId,
    attemptId: run.attemptId,
    repoPath: deps.config.repoPath,
    remote: deps.config.remote,
    currentSha: candidate,
    publishedSha: run.publishedShaBefore,
  });
  const intent = { action: "revert" as const, old: candidate, new: revertSha };
  deps.store.update(run, turn.token, { intent }, deps.now());
  return push(turn, plan(intent));
}

const STEPS = {
  preparing: [prepare, "preparing"],
  verifying: [verify, "verify"],
  pushing: [advancePush, "pushing"],
  deploying: [deploy, "deploy"],
  checking_deploy: [checkDeploy, "deployed"],
  reverting: [revert, "reverting"],
} as const;

export async function advanceRun(deps: ReleaseDeps, targetId: string): Promise<AdvanceResult> {
  const run = deps.store.liveRun(targetId);
  if (run === null) {
    try {
      return await start(deps, targetId);
    } catch (error) {
      return result("waiting", null, { detail: messageOf(error) });
    }
  }
  if (run.step === "done" || run.step === "failed" || run.step === "stopped")
    return result("idle", run);
  const token = randomUUID();
  if (!deps.store.claim(run, token, deps.now(), CLAIM_LEASE_MS)) return result("busy", run);
  const turn: Turn = { deps, run, token };
  try {
    const [advance, timeout] = STEPS[run.step];
    const progress = await advance(turn).catch((error: unknown) => waiting(turn, messageOf(error)));
    if (progress.action !== "waiting") return progress;
    const grace =
      timeout === "verify" || timeout === "deploy" || timeout === "deployed" ? STEP_GRACE_MS : 0;
    if (deps.now() - run.stepStartedAt <= deps.config.timeouts[timeout] + grace) return progress;
    const detail = progress.detail ?? `${timeout} did not finish in time`;
    return run.step === "verifying"
      ? retryVerify(turn, detail, progress.tail)
      : stopForOwner(turn, detail, progress.tail);
  } finally {
    deps.store.release(run, token);
  }
}
