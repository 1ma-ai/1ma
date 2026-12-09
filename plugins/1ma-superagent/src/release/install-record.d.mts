export type Phase = "preparing" | "installing" | "ended";
export type Outcome = "done" | "failed" | "not_restored" | "not_run" | "interrupted";
export type FailedCause = "check" | "install" | "prepare";

export interface Attempt {
  readonly id: string;
  readonly commit: string;
  readonly from: string | null;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly phase: Phase;
  readonly outcome: Outcome | null;
  readonly cause: string | null;
  readonly plugins: readonly string[];
  readonly reason: string | null;
  readonly restoredTo: string | null;
}

export interface InstallRecord {
  readonly plugins: Readonly<Record<string, { commit: string | null; rootDir: string | null }>>;
  readonly baseline: string | null;
  readonly verified: {
    commit: string;
    plugins: Readonly<Record<string, string>>;
    repository: readonly string[];
    at: string;
    attempt: string;
  } | null;
  readonly attempts: readonly Attempt[];
}

export interface LivePlugin {
  readonly id: string;
  readonly rootDir: string | null;
  readonly source: "path" | "builtin" | "managed";
  readonly state: "running" | "disabled" | "needs-configuration" | "other";
  readonly reloadFailed: boolean;
}

export function livePlugins(json: string): LivePlugin[] | null;

export const PHASES: readonly Phase[];
export const OUTCOMES: readonly Outcome[];
export const FAILED_CAUSES: readonly FailedCause[];
export const NOT_RUN_CAUSES: readonly string[];
export function parseRecord(json: string): InstallRecord | null;
export function installedCommits(record: InstallRecord): string[];
export function lastChange(record: InstallRecord): Attempt | null;
export function isMixed(record: InstallRecord): boolean;
export function recordVerified(record: InstallRecord, commit: string): boolean;
export function blockingFailure(record: InstallRecord, commit: string): Attempt | null;
export function isAccepted(plugin: LivePlugin): boolean;
export interface Expected {
  readonly plugins: Readonly<Record<string, string>>;
  readonly repository: readonly string[];
}
export function matchesServer(expected: Expected, live: readonly LivePlugin[]): boolean;
export function trusted(
  record: InstallRecord,
  commit: string,
  live: readonly LivePlugin[] | null,
): boolean;
export function serverAt(input: {
  repository: readonly string[];
  live: readonly LivePlugin[];
  atTarget: (plugin: LivePlugin) => boolean;
  installed?: readonly string[];
}): Record<string, string> | null;
export function pluginsToInstall(input: {
  record: InstallRecord | null;
  live: readonly LivePlugin[];
  repository: readonly string[];
  changed: readonly string[];
  add: readonly string[];
  target: string;
  atTarget: (plugin: LivePlugin) => boolean;
}): string[];
export interface Retention {
  readonly days: number;
  readonly newest: number;
  readonly notRun: number;
}
export const RETENTION: Retention;
export function retainedAttempts(
  record: InstallRecord,
  options: {
    now: number;
    contains: (descendant: string, ancestor: string) => boolean;
    limits?: Retention;
  },
): Attempt[];

export function recordPath(env: Readonly<Record<string, string | undefined>>): string | null;
