export type Completeness = "complete" | "partial" | "failed";

export interface ObservationResult<T> {
  readonly observedAt: number;
  readonly completeness: Completeness;
  readonly items: T;
  readonly error?: string;
}

// A server name as `serverNameSchema` accepts it.
export type ServerId = string;

export interface ThreadSummary {
  readonly threadId: string;
  readonly projectId: string;
  readonly environmentId: string | null;
  readonly title: string | null;
  readonly providerId: string;
  readonly status: string;
  readonly hidden: boolean;
  readonly parentThreadId: string | null;
  readonly originPluginId: string | null;
  readonly updatedAt: number;
  readonly queuedWork: string;
  readonly hasPendingInteraction: boolean;
}

export interface EnvironmentSummary {
  readonly environmentId: string;
  readonly projectId: string;
  readonly branch: string | null;
}

export interface ProjectSummary {
  readonly projectId: string;
  readonly gitRemoteUrl: string | null;
}

export interface ServerSnapshot {
  readonly threads: readonly ThreadSummary[];
  readonly environments: readonly EnvironmentSummary[];
  readonly projects: readonly ProjectSummary[];
}

export interface ThreadMetadataRow {
  readonly threadId: string;
  readonly metadata: unknown;
}

// `unread`: asked-for ids whose metadata this server could not give this time. An id in neither
// list has no metadata.
export interface MetadataRead {
  readonly rows: readonly ThreadMetadataRow[];
  readonly unread: readonly string[];
}

export interface SpawnedThread extends ThreadMetadataRow {
  readonly projectId: string;
  readonly createdAt: number;
  readonly status: string;
  readonly queuedWork: string;
}

const RUNNING = new Set(["pending", "starting", "active", "stopping"]);

export function isRunningStatus(status: string): boolean {
  return RUNNING.has(status);
}

export type TicketChange =
  | { readonly head: string; readonly attemptId: string }
  | { readonly removes: string };

// A thread holding superagent metadata, with what the claim check needs of it. `repo`: the pull
// request's repository, for a claimant or linked chat whose project is no longer listed.
export interface ReportedThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly remoteUrl: string | null;
  readonly providerId: string;
  readonly repo?: string;
}

export interface Executor {
  readonly serverId: ServerId;
  // A server reached only when it calls in starts nothing there.
  readonly startsTasks?: false;
  // A relayed server: the threads whose last reported metadata holds claims, also threads that no
  // snapshot lists (archived, or beyond the listing limit).
  claimingThreads?(): readonly ReportedThread[];
  // A relayed server keeps `messageId` with the message and answers "relayed": it is handed over
  // when the server next calls in.
  send?(
    threadId: string,
    text: string,
    signal: AbortSignal,
    messageId?: string,
  ): Promise<"queued" | "sent" | "relayed">;
  // A removal names the attempt whose ticket it takes away: a newer ticket stays.
  reviewTicket?(
    threadId: string,
    key: string,
    change: TicketChange,
    signal: AbortSignal,
  ): Promise<void>;
  snapshot(signal: AbortSignal): Promise<ObservationResult<ServerSnapshot>>;
  readMetadata(threadIds: readonly string[], signal: AbortSignal): Promise<MetadataRead>;
  threadModel(threadId: string, signal: AbortSignal): Promise<string | null>;
  projectRemote(projectId: string, signal: AbortSignal): Promise<string | null>;
  spawn(request: SpawnRequest, signal: AbortSignal): Promise<{ threadId: string }>;
  findSpawned(signal: AbortSignal): Promise<SpawnedThread[]>;
  clearQueueAndStop(
    threadId: string,
    admitted: () => boolean,
    signal: AbortSignal,
  ): Promise<boolean>;
  taskOutcome(threadId: string, signal: AbortSignal): Promise<TaskOutcome | null>;
  queuedWaits(threadId: string, signal: AbortSignal): Promise<QueuedWait[]>;
  threadStatus(threadId: string, signal: AbortSignal): Promise<string>;
}

export interface QueuedWait {
  readonly retry: boolean;
  readonly waitingOn: { readonly kind: string; readonly pluginId?: string } | null;
}

export type WaitingReason = "owner" | "limit" | "machine";

export function waitingReasonOf(
  thread: { hasPendingInteraction: boolean },
  waits: readonly QueuedWait[],
): WaitingReason | null {
  if (thread.hasPendingInteraction) return "owner";
  if (waits.some((wait) => wait.retry)) return "limit";
  if (
    waits.some(
      (wait) =>
        wait.waitingOn?.kind === "host-offline" ||
        (wait.waitingOn?.kind === "plugin" && wait.waitingOn.pluginId === "concurrency-limit"),
    )
  ) {
    return "machine";
  }
  return null;
}

export type TaskOutcomeKind = "done" | "question" | "failed" | "stopped";

export interface TaskOutcome {
  readonly kind: TaskOutcomeKind;
  readonly key: string;
  readonly text: string | null;
}

export const RESULT_TEXT_LIMIT = 600;

export function outcomeFromTurn(status: unknown): TaskOutcomeKind | null {
  if (status === "completed") return "done";
  if (status === "failed") return "failed";
  if (status === "interrupted") return "stopped";
  return null;
}

export interface SpawnRequest {
  readonly projectId: string;
  readonly providerId: string;
  readonly model: string;
  readonly prompt: string;
  readonly title: string;
  readonly label: { readonly nonce: string };
}

export class DefiniteSpawnFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DefiniteSpawnFailure";
  }
}
