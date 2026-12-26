import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { agentText } from "../../strings.js";
import { BotsError } from "../errors.js";
import { DAY_MS } from "../limits.js";
import type { BotStore } from "../store.js";
import { issueAddress } from "./events.js";
import { addressOf, HOOKS_ADDRESS } from "./hooks.js";
import type { RoutineKeys } from "./keys.js";
import type { EventSignature, EventTrigger, GitHubHook, GitHubLeft } from "./schedule.js";
import { getRoutine, updateRoutine, type Routine } from "./store.js";

export const GITHUB_HOST = "github.com";
export const REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u;
export const GITHUB_EVENT = /^[a-z_]{1,64}$/u;
export const GITHUB_EVENTS_MAX = 20;
export const REDELIVERY_WINDOW_MS = 3 * DAY_MS;
const TIMEOUT_MS = 15_000;
const OUTPUT_MAX = 4 * 1024 * 1024;
const ERROR_MAX = 4 * 1024;
const MESSAGE_MAX = 200;
const PING_WAIT_MS = 5_000;
const ADDRESS = /https?:\/\/hooks\.1ma\.ai\/h\/\S*/giu;

export interface GhResult {
  code: number | null;
  stdout: string;
  stderr: string;
  // gh is not installed.
  missing?: boolean;
  timedOut?: boolean;
}

// Runs `gh` with these arguments, the body on stdin.
export type GhRunner = (args: string[], input: string | null) => Promise<GhResult>;

export function spawnGh(command = "gh"): GhRunner {
  return (args, input) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let size = 0;
      let errSize = 0;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > OUTPUT_MAX) child.kill("SIGKILL");
        else out.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        errSize += chunk.length;
        if (errSize <= ERROR_MAX) err.push(chunk);
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        resolve({ code: null, stdout: "", stderr: "", missing: error.code === "ENOENT" });
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({
          code: size > OUTPUT_MAX ? null : code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
          timedOut,
        });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input ?? "");
    });
}

// What GitHub said, short and without any address of ours.
export function gitHubMessage(text: string): string {
  const clean = text.replace(ADDRESS, "[address]").replace(/\s+/gu, " ").trim();
  return clean.length > MESSAGE_MAX ? `${clean.slice(0, MESSAGE_MAX)}…` : clean;
}

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function gitHubApi(run: GhRunner) {
  return async (method: string, path: string, body?: object, pages = false): Promise<unknown> => {
    const args = [
      "api",
      "--hostname",
      GITHUB_HOST,
      "--method",
      method,
      "-H",
      "Accept: application/vnd.github+json",
      "-H",
      "X-GitHub-Api-Version: 2022-11-28",
    ];
    if (pages) args.push("--paginate", "--slurp");
    if (body !== undefined) args.push("--input", "-");
    args.push(path);
    const result = await run(args, body === undefined ? null : JSON.stringify(body));
    if (result.missing === true) throw new GitHubError(agentText.github.noGh, null);
    let parsed: unknown = null;
    try {
      parsed = result.stdout.trim() === "" ? null : JSON.parse(result.stdout);
    } catch {
      parsed = null;
    }
    if (result.code === 0) return parsed;
    if (result.timedOut === true) throw new GitHubError(agentText.github.noAnswer, null);
    const answer = record(parsed);
    const status = Number(answer?.status);
    const said =
      typeof answer?.message === "string"
        ? answer.message
        : (result.stderr.split("\n").find((line) => line.trim() !== "") ?? "");
    throw new GitHubError(
      gitHubMessage(said) || agentText.github.noAnswer,
      Number.isInteger(status) ? status : null,
    );
  };
}

export type GitHubApi = ReturnType<typeof gitHubApi>;

export interface GitHubHost {
  store: BotStore;
  now(): number;
  keys: RoutineKeys;
  api: GitHubApi;
  warn(message: string): void;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export type GitHubSignature = Extract<EventSignature, { scheme: "github" }>;
type EventRoutine = Routine & { trigger: EventTrigger };

export const gitHubSignatureOf = (routine: Routine | null): GitHubSignature | null =>
  routine?.trigger.type === "event" && routine.trigger.signature.scheme === "github"
    ? routine.trigger.signature
    : null;

export function validRepo(repo: string): string {
  if (!REPO.test(repo)) throw new BotsError("invalid", agentText.github.badRepo(repo));
  return repo;
}

export function validEvents(events: readonly string[]): string[] {
  const unique = [...new Set(events)];
  const all = unique.length === 1 && unique[0] === "*";
  if (
    unique.length === 0 ||
    unique.length > GITHUB_EVENTS_MAX ||
    (!all && !unique.every((event) => GITHUB_EVENT.test(event)))
  )
    throw new BotsError("invalid", agentText.github.badEvents(GITHUB_EVENTS_MAX));
  return unique;
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const idOf = (value: unknown): number | null => {
  const id = record(value)?.id;
  return typeof id === "number" && Number.isInteger(id) ? id : null;
};

// Pages from `--paginate --slurp`, flattened.
const listed = (value: unknown): Record<string, unknown>[] =>
  (Array.isArray(value) ? value : [])
    .flatMap((page: unknown) => (Array.isArray(page) ? page : [page]))
    .map(record)
    .filter((item): item is Record<string, unknown> => item !== null);

// GitHub said no; the reason is what GitHub said.
export class GitHubRefused extends BotsError {
  constructor(readonly reason: string) {
    super("conflict", agentText.github.refused(reason));
  }
}

const refused = (error: unknown) =>
  new GitHubRefused(
    error instanceof GitHubError || error instanceof BotsError
      ? error.message
      : gitHubMessage(String(error)),
  );

export interface Connected {
  routine: Routine;
  repo: string;
  events: string[];
  // GitHub's test event reached the routine.
  pinged: boolean;
  // The routine's webhooks 1ma could not remove.
  left: GitHubLeft[];
}

// Connected: the webhook in GitHub carries the routine's current key.
export const isConnected = (signature: GitHubSignature | null): boolean =>
  signature !== null && signature.hook !== null && signature.hook.keyId === signature.keyId;

// Repositories that may hold the routine's webhooks: the installed one, the
// one a connection was started for once the server's login was let in, and
// those it moved away from that were not cleared yet.
const reposOf = (signature: GitHubSignature): string[] => [
  ...(signature.hook === null ? [] : [signature.hook.repo]),
  ...(signature.keyId === undefined ? [] : [signature.repo]),
  ...(signature.leaving ?? []),
];

const unique = (repos: readonly string[]) =>
  repos.filter((repo, at) => repos.findIndex((each) => sameRepo(each, repo)) === at);

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Repository webhooks 1ma installs for event routines, through the GitHub
// login of the server. A routine's operations run one at a time.
export function gitHubHooks(host: GitHubHost) {
  const { store, api } = host;
  const queues = new Map<string, Promise<unknown>>();
  const heard = new Map<string, number>();
  const waiting = new Map<string, AbortController>();

  const locked = <T>(routineId: string, work: () => Promise<T>): Promise<T> => {
    const before = queues.get(routineId) ?? Promise.resolve();
    const next = before.then(work);
    const tail = next.catch(() => {});
    queues.set(routineId, tail);
    void tail.then(() => {
      if (queues.get(routineId) === tail) queues.delete(routineId);
    });
    return next;
  };

  const eventOf = (routineId: string): EventRoutine => {
    const routine = getRoutine(store, routineId);
    if (routine === null || routine.trigger.type !== "event")
      throw new BotsError("not_found", agentText.routines.noRoutine(routineId));
    return routine as EventRoutine;
  };

  const leftOf = (repo: string, error: unknown): GitHubLeft => {
    const reason = reasonOf(error);
    host.warn(`GitHub webhook in ${repo} not removed: ${reason}`);
    return { repo, reason };
  };

  // The routine's webhooks in a repository, known by their address.
  const oursIn = async (routineId: string, repo: string): Promise<number[]> => {
    const prefix = `${HOOKS_ADDRESS}/${routineId}/`;
    return listed(await api("GET", `/repos/${repo}/hooks?per_page=100`, undefined, true))
      .filter((hook) => {
        const url = record(hook.config)?.url;
        return typeof url === "string" && url.startsWith(prefix);
      })
      .map(idOf)
      .filter((id): id is number => id !== null);
  };

  // Removes the routine's webhooks from these repositories, all but keep.
  // The repository's own list decides: a hook whose creation answer was lost
  // goes too, and one the login can no longer see is reported, not taken
  // for removed.
  const clear = async (
    routineId: string,
    repos: readonly string[],
    keep: GitHubHook | null = null,
  ): Promise<GitHubLeft[]> => {
    const left: GitHubLeft[] = [];
    const seen: string[] = [];
    for (const repo of repos) {
      if (seen.some((each) => sameRepo(each, repo))) continue;
      seen.push(repo);
      let ids: number[];
      try {
        ids = await oursIn(routineId, repo);
      } catch (error) {
        left.push(leftOf(repo, error));
        continue;
      }
      const kept = (id: number) => keep !== null && sameRepo(keep.repo, repo) && keep.id === id;
      // GitHub answers 404 both for a hook already gone and for a repository
      // the login lost: only a new list without the hook tells them apart.
      let missing: unknown = null;
      let refusedHere = false;
      for (const id of ids) {
        if (kept(id)) continue;
        try {
          await api("DELETE", `/repos/${repo}/hooks/${id}`);
        } catch (error) {
          if (error instanceof GitHubError && error.status === 404) {
            missing = error;
            continue;
          }
          left.push(leftOf(repo, error));
          refusedHere = true;
          break;
        }
      }
      if (missing === null || refusedHere) continue;
      try {
        if ((await oursIn(routineId, repo)).some((id) => !kept(id)))
          left.push(leftOf(repo, missing));
      } catch (error) {
        left.push(leftOf(repo, error));
      }
    }
    return left;
  };

  // Makes a new address and secret and puts them into a webhook of the
  // repository: the routine's own hook there, or one GitHub created for an
  // earlier call whose answer was lost, or a new one.
  const connect = (routineId: string, wanted: { repo?: string; events?: string[] }) =>
    locked(routineId, async (): Promise<Connected> => {
      const own = gitHubSignatureOf(eventOf(routineId));
      const repoGiven = wanted.repo ?? own?.repo;
      const eventsGiven = wanted.events ?? own?.events;
      if (repoGiven === undefined || eventsGiven === undefined)
        throw new BotsError("invalid", agentText.github.repoAndEvents);
      const repo = validRepo(repoGiven);
      const events = validEvents(eventsGiven);
      let admin = false;
      try {
        admin = record(record(await api("GET", `/repos/${repo}`))?.permissions)?.admin === true;
      } catch (error) {
        throw refused(error);
      }
      if (!admin) throw new BotsError("forbidden", agentText.github.noAdmin(repo));

      const started = host.now();
      const secret = randomBytes(32).toString("hex");
      const keyId = host.keys.write(routineId, secret);
      let token: string;
      let before: EventSignature;
      try {
        ({ token, before } = store.transaction(() => {
          const routine = eventOf(routineId);
          const previous = routine.trigger.signature;
          const signature: GitHubSignature = {
            scheme: "github",
            keyId,
            repo,
            events,
            hook: previous.scheme === "github" ? previous.hook : null,
            leaving:
              previous.scheme === "github"
                ? unique(reposOf(previous).filter((each) => !sameRepo(each, repo)))
                : [],
          };
          return { token: issueAddress(store, routine, signature, started), before: previous };
        }));
      } catch (error) {
        host.keys.remove(routineId, keyId);
        throw error;
      }
      if (before.scheme !== "none" && before.keyId !== undefined)
        host.keys.remove(routineId, before.keyId);
      const earlier = before.scheme === "github" ? reposOf(before) : [];
      const installed = before.scheme === "github" ? before.hook : null;

      const config = {
        url: addressOf(routineId, token),
        content_type: "json",
        insecure_ssl: "0",
        secret,
      };
      let hookId: number;
      try {
        const ours = await oursIn(routineId, repo);
        const target =
          installed !== null && sameRepo(installed.repo, repo) && ours.includes(installed.id)
            ? installed.id
            : (ours[0] ?? null);
        if (target !== null) {
          await api("PATCH", `/repos/${repo}/hooks/${target}`, { active: true, events, config });
          hookId = target;
        } else {
          const made = idOf(
            await api("POST", `/repos/${repo}/hooks`, {
              name: "web",
              active: true,
              events,
              config,
            }),
          );
          if (made === null) throw new GitHubError(agentText.github.noAnswer, null);
          hookId = made;
        }
      } catch (error) {
        throw refused(error);
      }

      const hook: GitHubHook = { repo, id: hookId, keyId };
      const kept = store.transaction(() => {
        const routine = getRoutine(store, routineId);
        const signature = gitHubSignatureOf(routine);
        if (routine === null || signature?.keyId !== keyId) return null;
        return updateRoutine(
          store,
          routineId,
          { trigger: { ...(routine.trigger as EventTrigger), signature: { ...signature, hook } } },
          host.now(),
        );
      });
      if (kept === null) {
        if (getRoutine(store, routineId) === null) await clear(routineId, [repo]);
        throw new BotsError("conflict", agentText.github.changedMeanwhile);
      }

      // Copies of the hook in this repository and those in the repositories
      // the routine leaves.
      const left = await clear(routineId, [repo, ...earlier], hook);
      const stillLeaving = unique(
        left.map((each) => each.repo).filter((each) => !sameRepo(each, repo)),
      );
      const settled =
        store.transaction(() => {
          const routine = getRoutine(store, routineId);
          const signature = gitHubSignatureOf(routine);
          if (routine === null || signature?.keyId !== keyId) return null;
          return updateRoutine(
            store,
            routineId,
            {
              trigger: {
                ...(routine.trigger as EventTrigger),
                signature: { ...signature, leaving: stillLeaving },
              },
            },
            host.now(),
          );
        }) ?? kept;

      const received = () => (heard.get(routineId) ?? -1) >= started;
      if (!received()) {
        const wake = new AbortController();
        waiting.set(routineId, wake);
        try {
          await host.sleep(PING_WAIT_MS, wake.signal);
        } finally {
          waiting.delete(routineId);
        }
      }
      return { routine: settled, repo, events, pinged: received(), left };
    });

  // After a routine was deleted or stopped taking GitHub's events: removes
  // the webhooks it had.
  const release = (routineId: string, signature: GitHubSignature | null) =>
    signature === null
      ? Promise.resolve<GitHubLeft[]>([])
      : locked(routineId, () => clear(routineId, reposOf(signature)));

  // Leaves GitHub: commits the change that ends the routine's GitHub
  // signature, then removes its webhooks.
  const leave = <T>(routineId: string, commit: () => T) =>
    locked(routineId, async () => {
      const signature = gitHubSignatureOf(getRoutine(store, routineId));
      const result = commit();
      return { result, left: signature === null ? [] : await clear(routineId, reposOf(signature)) };
    });

  // Asks GitHub to send again each delivery of the last 3 days that never
  // got through and could: no answer, 429 or 5xx.
  const redeliver = (routineId: string) =>
    locked(routineId, async () => {
      const signature = gitHubSignatureOf(eventOf(routineId));
      if (signature === null || signature.hook === null || !isConnected(signature))
        throw new BotsError("conflict", agentText.github.notConnected);
      const { hook } = signature;
      const path = `/repos/${hook.repo}/hooks/${hook.id}/deliveries`;
      let deliveries: Record<string, unknown>[];
      try {
        deliveries = listed(await api("GET", `${path}?per_page=100`, undefined, true));
      } catch (error) {
        throw refused(error);
      }
      const since = host.now() - REDELIVERY_WINDOW_MS;
      const byGuid = new Map<string, Record<string, unknown>[]>();
      for (const delivery of deliveries) {
        const at = Date.parse(String(delivery.delivered_at));
        if (typeof delivery.guid !== "string" || !Number.isFinite(at) || at < since) continue;
        byGuid.set(delivery.guid, [...(byGuid.get(delivery.guid) ?? []), delivery]);
      }
      const codeOf = (delivery: Record<string, unknown>) =>
        typeof delivery.status_code === "number" ? delivery.status_code : 0;
      let asked = 0;
      let notAccepted = 0;
      let left = 0;
      for (const attempts of byGuid.values()) {
        if (attempts.some((attempt) => codeOf(attempt) >= 200 && codeOf(attempt) < 300)) continue;
        const latest = attempts.reduce((a, b) =>
          Date.parse(String(b.delivered_at)) > Date.parse(String(a.delivered_at)) ? b : a,
        );
        const code = codeOf(latest);
        const passing = code < 200 || code === 429 || code >= 500;
        const id = idOf(latest);
        if (!passing || id === null) {
          left += 1;
          continue;
        }
        try {
          await api("POST", `${path}/${id}/attempts`);
          asked += 1;
        } catch {
          notAccepted += 1;
        }
      }
      return { asked, notAccepted, left };
    });

  // A signed ping reached the routine: GitHub reaches it with its current key.
  const pinged = (routineId: string) => {
    heard.set(routineId, host.now());
    waiting.get(routineId)?.abort();
  };

  return { connect, release, leave, redeliver, pinged };
}

export type GitHubHooks = ReturnType<typeof gitHubHooks>;
