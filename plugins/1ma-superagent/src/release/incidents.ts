import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { incidentStrings as text } from "../../strings.js";
import { actorName, type Actor, type Target } from "./contract.js";
import { usageLimit } from "./reviews.js";
import { exactModels, nameFor, type ModelResolver } from "./model-names.js";
import { LandingStore, ReleaseStore } from "./store.js";

// The models an incident task runs on, in the order they are tried: families, each started on its
// newest listed model, never a provider default, so a Fable default anywhere changes nothing. A try
// counts for the family, so a newer model of a family already tried is not tried again.
export const INCIDENT_MODELS = [
  { providerId: "claude-code", model: "opus", reasoningLevel: "high" },
  { providerId: "codex", model: "astra", reasoningLevel: "high" },
] as const;
export interface IncidentModel {
  readonly providerId: string;
  readonly model: string;
  readonly reasoningLevel: "high";
}
export const INCIDENT_TRIES = 2;
export const INCIDENT_LIMIT_MS = 3 * 3_600_000;
export const INCIDENT_LOOKUP_MS = 10 * 60_000;
// How often a first turn held for its read-back is asked again.
export const INCIDENT_RECHECK_MS = 60_000;
const LIMIT_PAUSE_MS = 60 * 60_000;
const EARLIER = 5;
const CONDITIONS = ["deploy_not_run", "deploy_blocked", "unreadable", "mismatch"] as const;
export const INCIDENT_OUTCOMES = ["repaired", "retried", "kept_stopped"] as const;
export type IncidentOutcome = (typeof INCIDENT_OUTCOMES)[number];

// A stop of a live target that a task answers: a plugin hold, a failed deploy nobody was told of, or
// a condition past its threshold. `cause` is what makes two stops the same kind of trouble.
export interface Stop {
  readonly key: string;
  readonly cause: string;
  readonly detail: string;
}

export interface IncidentTaskRow {
  target_id: string;
  repo: string;
  stop_key: string;
  cause: string;
  detail: string;
  state: "queued" | "reserving" | "running" | "closed";
  token: string | null;
  thread_id: string | null;
  model_key: string | null;
  resumed: number;
  tries: number;
  tried_json: string;
  last_failure: string | null;
  outcome: string | null;
  summary: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
}

export interface SpawnRequest {
  readonly target: Target;
  readonly stopKey: string;
  readonly token: string;
  readonly model: IncidentModel;
  readonly title: string;
  readonly prompt: string;
}

// What the task looks like now. `turns` are the turns bb stored for it; `bot` is true while 1ma
// Coworkers lists it under a coworker.
export interface TaskView {
  readonly gone: "deleted" | "archived" | null;
  readonly failed: boolean;
  readonly providerId: string;
  readonly topLevel: boolean;
  readonly bot: boolean;
  readonly turns: readonly { model: string; reasoningLevel: string }[];
}

export interface IncidentIO {
  spawn(request: SpawnRequest): Promise<string>;
  // The tasks this plugin started for `token`; throws when the list could not be read whole.
  find(token: string): Promise<string[]>;
  // The first turn the task waits with: the model it will run on, or null once it was sent.
  firstTurn(thread: string): Promise<{ model: string; reasoningLevel: string } | null>;
  view(thread: string): Promise<TaskView>;
  resume(thread: string): Promise<void>;
  archive(thread: string): Promise<void>;
  status(target: Target): string;
  warn(message: string): void;
}

const keyOf = (model: { providerId: string; model: string }) =>
  JSON.stringify([model.providerId, model.model]);

// The families tried. A try stored with an exact id, before families were tried, counts for its
// family.
function triedKeys(json: string) {
  return (JSON.parse(json) as string[]).map((key) => {
    const [providerId, model] = JSON.parse(key) as [string, string];
    const family = nameFor(INCIDENT_MODELS, providerId, model);
    return family === undefined ? key : keyOf(family);
  });
}

function networkError(message: string) {
  return /timeout|timed out|abort|network|fetch failed|connection (lost|reset)|response lost|ECONNRESET|socket hang up/i.test(
    message,
  );
}

export class Incidents {
  private readonly runs: ReleaseStore;
  private readonly landings: LandingStore;

  constructor(
    private readonly db: Database.Database,
    private readonly targets: () => Target[],
    // The repository of the superagent coworker: incident tasks act only on its target.
    private readonly repo: () => string | null,
    private readonly io: IncidentIO,
    private readonly now: () => number = Date.now,
    private readonly newToken: () => string = () => randomBytes(16).toString("hex"),
    private readonly models: ModelResolver = exactModels,
  ) {
    this.runs = new ReleaseStore(db);
    this.landings = new LandingStore(db);
  }

  private bound(target: Target) {
    return target.mode === "live" && target.repo === this.repo();
  }

  // The target a task acts on: still the coworker's live target, in the repository it was started for.
  private targetOf(row: IncidentTaskRow) {
    const target = this.targets().find((t) => t.id === row.target_id);
    return target !== undefined && this.bound(target) && target.repo === row.repo
      ? target
      : undefined;
  }

  // Whether a task answers a stop of this target now; otherwise a person decides it.
  handles(target: Target) {
    return this.bound(target) && !this.decided(target);
  }

  // Recomputed from state on every call, so a crash or a handover loses no stop.
  stops(target: Target): Stop[] {
    const stops: Stop[] = [];
    const holds = this.runs.holds(target.id);
    for (const hold of holds)
      if (hold.cause === "plugin")
        stops.push({
          key: `hold:${hold.generation}`,
          cause: "hold",
          detail: hold.reason ?? "",
        });
    if (target.landing !== "github") return stops;
    const attempt = this.landings.newestDecision(target.id, ["held"])?.retryable.attempt ?? null;
    if (
      attempt !== null &&
      !holds.some((hold) => hold.attempt?.id === attempt.id) &&
      !this.db
        .prepare("SELECT 1 FROM release_retries WHERE target_id = ? AND attempt_id = ?")
        .get(target.id, attempt.id)
    ) {
      const told = this.journaled(target.id, `attempt:${attempt.id}`);
      if (told !== null)
        stops.push({
          key: `attempt:${attempt.id}`,
          cause: "attempt",
          detail: told,
        });
    }
    for (const condition of this.landings.conditions(target.id)) {
      if (!(CONDITIONS as readonly string[]).includes(condition.kind)) continue;
      const told = this.journaled(target.id, `${condition.kind}:${condition.since}`);
      if (told !== null)
        stops.push({
          key: `condition:${condition.kind}:${condition.since}`,
          cause: `condition:${condition.kind}`,
          detail: told,
        });
    }
    return stops;
  }

  private journaled(targetId: string, key: string): string | null {
    const row = this.db
      .prepare<[string, string], { detail: string | null }>(
        "SELECT detail FROM release_incidents WHERE target_id = ? AND key = ? ORDER BY id DESC LIMIT 1",
      )
      .get(targetId, key);
    return row === undefined ? null : (row.detail ?? "");
  }

  private row(targetId: string, stopKey: string) {
    return this.db
      .prepare<[string, string], IncidentTaskRow>(
        "SELECT * FROM release_incident_tasks WHERE target_id = ? AND stop_key = ?",
      )
      .get(targetId, stopKey);
  }

  running(thread: string) {
    return this.db
      .prepare<[string], IncidentTaskRow>(
        "SELECT * FROM release_incident_tasks WHERE thread_id = ? AND state = 'running'",
      )
      .get(thread);
  }

  // Whether a task started with `token` may still become this incident's task; its tools are
  // offered on that, and each use is checked.
  pending(token: string) {
    return (
      this.db
        .prepare(
          "SELECT 1 FROM release_incident_tasks WHERE token = ? AND state IN ('reserving', 'running')",
        )
        .get(token) !== undefined
    );
  }

  async pass(admitted: () => boolean): Promise<void> {
    for (const target of this.targets()) {
      if (!admitted()) return;
      await this.settle(target, admitted);
      // While a person's or a kept hold stands, someone decided; no task starts and none is
      // dropped until it is lifted.
      if (!this.bound(target) || this.decided(target) || !admitted()) continue;
      const stops = this.stops(target);
      this.enqueue(target, stops);
      await this.startNext(target, stops);
    }
  }

  private decided(target: Target) {
    return this.runs.holds(target.id).some((hold) => hold.cause !== "plugin");
  }

  private enqueue(target: Target, stops: readonly Stop[]) {
    const now = this.now();
    const keys = new Set(stops.map((stop) => stop.key));
    this.db.transaction(() => {
      for (const stop of stops)
        this.db
          .prepare(
            `INSERT INTO release_incident_tasks
               (target_id, repo, stop_key, cause, detail, state, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
             ON CONFLICT (target_id, stop_key) DO UPDATE SET repo = excluded.repo
               WHERE state = 'queued' AND repo <> excluded.repo`,
          )
          .run(target.id, target.repo, stop.key, stop.cause, stop.detail.slice(0, 1000), now, now);
      for (const row of this.db
        .prepare<[string], IncidentTaskRow>(
          "SELECT * FROM release_incident_tasks WHERE target_id = ? AND state = 'queued'",
        )
        .all(target.id))
        if (!keys.has(row.stop_key)) this.close(target, row, "cleared", null, now);
    })();
  }

  // A running task is watched each pass; a task being started is found again by its token.
  private async settle(target: Target, admitted: () => boolean) {
    for (const row of this.db
      .prepare<[string], IncidentTaskRow>(
        "SELECT * FROM release_incident_tasks WHERE target_id = ? AND state IN ('reserving', 'running')",
      )
      .all(target.id)) {
      if (!admitted()) return;
      if (row.state === "reserving") await this.recover(target, row);
      else await this.watch(target, row);
    }
  }

  private async recover(target: Target, row: IncidentTaskRow) {
    if (row.token === null) return;
    let found: string[];
    try {
      found = await this.io.find(row.token);
    } catch (error) {
      this.io.warn(`incident lookup ${row.stop_key}: ${String(error).slice(0, 300)}`);
      return;
    }
    if (found.length > 1) {
      this.fail(target, row, text.twoTasks(found), { final: true });
      return;
    }
    const [thread] = found;
    if (thread !== undefined) {
      if (this.bind(row, thread)) await this.check(target, { ...row, thread_id: thread });
      return;
    }
    if ((row.started_at ?? 0) <= this.now() - INCIDENT_LOOKUP_MS)
      this.fail(target, row, text.notFound);
  }

  private bind(row: IncidentTaskRow, thread: string) {
    return (
      this.db
        .prepare(
          `UPDATE release_incident_tasks SET state = 'running', thread_id = ?, updated_at = ?
           WHERE target_id = ? AND stop_key = ? AND state = 'reserving' AND token = ?`,
        )
        .run(thread, this.now(), row.target_id, row.stop_key, row.token).changes === 1
    );
  }

  private async watch(target: Target, row: IncidentTaskRow) {
    if (row.thread_id === null) return;
    if (target.repo !== row.repo) {
      this.fail(target, row, text.moved);
      return;
    }
    if ((row.started_at ?? 0) <= this.now() - INCIDENT_LIMIT_MS) {
      this.fail(target, row, text.timedOut);
      return;
    }
    let view: TaskView;
    try {
      view = await this.io.view(row.thread_id);
    } catch (error) {
      this.io.warn(`incident task ${row.thread_id}: ${String(error).slice(0, 300)}`);
      return;
    }
    if (view.gone !== null) {
      this.fail(target, row, text.gone(view.gone));
      return;
    }
    if (view.failed) {
      this.fail(target, row, text.taskFailed);
      return;
    }
    const refusal = this.mismatch(row, view);
    if (refusal !== null) {
      this.fail(target, row, refusal);
      return;
    }
    if (row.resumed === 0) await this.check(target, row);
  }

  // Before its first turn the task is read back: started on the asked model, top level, nobody's
  // coworker task. Then its first turn is let go.
  private async check(target: Target, row: IncidentTaskRow) {
    const thread = row.thread_id;
    if (thread === null) return;
    try {
      const [view, first] = await Promise.all([this.io.view(thread), this.io.firstTurn(thread)]);
      const refusal =
        this.mismatch(row, view) ??
        (first !== null && (first.reasoningLevel !== "high" || !this.asked(row, view, first.model))
          ? text.offModel(first.model, first.reasoningLevel)
          : null);
      if (refusal !== null) {
        this.fail(target, row, refusal);
        return;
      }
      // Marked before the turn is let go: until then the dispatch hook holds it, and its tools act
      // for nobody. A failed resume leaves the turn to its own send time.
      const marked = this.db
        .prepare(
          `UPDATE release_incident_tasks SET resumed = 1, updated_at = ?
           WHERE target_id = ? AND stop_key = ? AND state = 'running' AND thread_id = ?`,
        )
        .run(this.now(), row.target_id, row.stop_key, thread).changes;
      if (marked === 1) await this.io.resume(thread);
    } catch (error) {
      const message = String(error);
      if (usageLimit(message)) this.fail(target, row, message);
      else this.io.warn(`incident start ${row.stop_key}: ${message.slice(0, 300)}`);
    }
  }

  private asked(row: IncidentTaskRow, view: Pick<TaskView, "providerId">, model: string) {
    return JSON.stringify([view.providerId, model]) === row.model_key;
  }

  // Why the task may not act as this incident's task, or null when it may.
  private mismatch(row: IncidentTaskRow, view: TaskView): string | null {
    if (!view.topLevel) return text.notTopLevel;
    if (view.bot) return text.assigned;
    const [providerId] = JSON.parse(row.model_key ?? "[]") as string[];
    if (view.providerId !== providerId) return text.offModel(view.providerId, "");
    const off = view.turns.find(
      (turn) => turn.reasoningLevel !== "high" || !this.asked(row, view, turn.model),
    );
    return off === undefined ? null : text.offModel(off.model, off.reasoningLevel);
  }

  private async startNext(target: Target, stops: readonly Stop[]) {
    const busy = this.db
      .prepare(
        "SELECT 1 FROM release_incident_tasks WHERE target_id = ? AND state IN ('reserving', 'running')",
      )
      .get(target.id);
    if (busy) return;
    const keys = new Set(stops.map((stop) => stop.key));
    const row = this.db
      .prepare<[string], IncidentTaskRow>(
        "SELECT * FROM release_incident_tasks WHERE target_id = ? AND state = 'queued' ORDER BY created_at, stop_key",
      )
      .all(target.id)
      .find((candidate) => keys.has(candidate.stop_key));
    if (row === undefined) return;
    const tried = triedKeys(row.tried_json);
    const untried = INCIDENT_MODELS.filter((model) => !tried.includes(keyOf(model)));
    if (row.tries >= INCIDENT_TRIES || untried.length === 0) {
      this.db.transaction(() =>
        this.close(target, row, "unresolved", row.last_failure ?? text.noModel, this.now()),
      )();
      return;
    }
    const listed = untried.flatMap((candidate) => {
      const id = this.models.resolve(candidate);
      return id === null ? [] : [{ family: keyOf(candidate), model: { ...candidate, model: id } }];
    });
    const chosen = listed.find((candidate) => !this.limited(candidate.model));
    if (chosen === undefined) {
      this.db
        .prepare(
          "UPDATE release_incident_tasks SET last_failure = ?, updated_at = ? WHERE target_id = ? AND stop_key = ?",
        )
        .run(
          listed.length === 0
            ? text.waitsForModelList
            : text.waitsForModel(this.limitEnds(listed.map((candidate) => candidate.model))),
          this.now(),
          target.id,
          row.stop_key,
        );
      return;
    }
    const { model } = chosen;
    const token = this.newToken();
    const now = this.now();
    const reserved = this.db
      .prepare(
        `UPDATE release_incident_tasks SET state = 'reserving', token = ?, thread_id = NULL,
           model_key = ?, resumed = 0, tries = tries + 1, tried_json = ?, started_at = ?,
           updated_at = ?
         WHERE target_id = ? AND stop_key = ? AND state = 'queued'`,
      )
      .run(
        token,
        keyOf(model),
        JSON.stringify([...tried, chosen.family]),
        now,
        now,
        target.id,
        row.stop_key,
      ).changes;
    if (reserved !== 1) return;
    const reservedRow: IncidentTaskRow = {
      ...row,
      state: "reserving",
      token,
      model_key: keyOf(model),
      resumed: 0,
      tries: row.tries + 1,
      started_at: now,
    };
    let thread: string;
    try {
      thread = await this.io.spawn({
        target,
        stopKey: row.stop_key,
        token,
        model,
        title: text.title(target.repo, row.cause),
        prompt: this.prompt(target, reservedRow),
      });
    } catch (error) {
      const message = String(error);
      // The task may exist even though its start failed; the next pass finds it by its token.
      if (networkError(message)) {
        this.io.warn(`incident spawn ${row.stop_key}: ${message.slice(0, 300)}`);
        return;
      }
      this.fail(target, reservedRow, message);
      return;
    }
    if (this.bind(reservedRow, thread))
      await this.check(target, {
        ...reservedRow,
        state: "running",
        thread_id: thread,
      });
  }

  private limited(model: IncidentModel) {
    return (
      this.db
        .prepare("SELECT 1 FROM release_model_limits WHERE model_key = ? AND available_at > ?")
        .get(keyOf(model), this.now()) !== undefined
    );
  }

  private limitEnds(models: readonly IncidentModel[]) {
    const ends = models.map(
      (model) =>
        this.db
          .prepare<[string], { available_at: number }>(
            "SELECT available_at FROM release_model_limits WHERE model_key = ?",
          )
          .get(keyOf(model))?.available_at ?? this.now(),
    );
    return Math.min(...ends);
  }

  // A task that failed ends its run. While the stop still holds and a try is left, the next pass
  // starts a task on the next model; otherwise the stop stays as it is, unresolved.
  private fail(target: Target, row: IncidentTaskRow, failure: string, options = { final: false }) {
    const now = this.now();
    if (usageLimit(failure) && row.model_key !== null)
      this.db
        .prepare("INSERT OR REPLACE INTO release_model_limits VALUES (?, ?)")
        .run(row.model_key, now + LIMIT_PAUSE_MS);
    const thread = row.thread_id;
    const closed = this.db.transaction(() => {
      const current = this.row(row.target_id, row.stop_key);
      if (
        current === undefined ||
        current.state === "closed" ||
        current.state === "queued" ||
        current.token !== row.token
      )
        return false;
      const failureText = failure.slice(0, 500);
      const actionable = this.stops(target).some((stop) => stop.key === row.stop_key);
      if (!actionable) this.close(target, current, "cleared", failureText, now);
      else if (options.final || current.tries >= INCIDENT_TRIES)
        this.close(target, current, "unresolved", failureText, now);
      else
        this.db
          .prepare(
            `UPDATE release_incident_tasks SET state = 'queued', token = NULL, thread_id = NULL,
               resumed = 0, last_failure = ?, updated_at = ?
             WHERE target_id = ? AND stop_key = ?`,
          )
          .run(failureText, now, row.target_id, row.stop_key);
      return true;
    })();
    if (closed && thread !== null) void this.archive(thread);
  }

  private close(
    target: Target,
    row: IncidentTaskRow,
    outcome: IncidentOutcome | "unresolved" | "cleared",
    note: string | null,
    now: number,
  ) {
    const summary = note === null ? null : note.slice(0, 200);
    this.db
      .prepare(
        `UPDATE release_incident_tasks SET state = 'closed', outcome = ?, summary = ?,
           last_failure = CASE WHEN ? IN ('unresolved', 'cleared') THEN ? ELSE last_failure END,
           updated_at = ?
         WHERE target_id = ? AND stop_key = ?`,
      )
      .run(outcome, summary, outcome, note, now, target.id, row.stop_key);
    if (outcome !== "cleared" || row.tries > 0)
      this.runs.journal(
        target.id,
        row.thread_id === null ? "incident" : `incident:${row.thread_id}`,
        `incident ${row.stop_key}`,
        text.line(row.cause, outcome, summary ?? ""),
        now,
      );
  }

  private async archive(thread: string) {
    try {
      await this.io.archive(thread);
    } catch (error) {
      this.io.warn(`incident archive ${thread}: ${String(error).slice(0, 300)}`);
    }
  }

  // The actor of a tool call, or null when the calling task is no running incident task of the
  // coworker's target. The task is read anew: on another model, under a coworker or below the top
  // level it loses its run.
  async actor(thread: string): Promise<Extract<Actor, { kind: "incident" }> | null> {
    const row = this.running(thread);
    if (row === undefined || row.resumed === 0) return null;
    const target = this.targetOf(row);
    if (target === undefined) return null;
    let view: TaskView;
    try {
      view = await this.io.view(thread);
    } catch (error) {
      this.io.warn(`incident task ${thread}: ${String(error).slice(0, 300)}`);
      return null;
    }
    const refusal = view.gone !== null ? text.gone(view.gone) : this.mismatch(row, view);
    if (refusal !== null) {
      this.fail(target, row, refusal);
      return null;
    }
    return {
      kind: "incident",
      thread,
      stopKey: row.stop_key,
      repo: target.repo,
    };
  }

  // Whether the actor's run still stands; every command checks it in the transaction that writes.
  live(actor: Extract<Actor, { kind: "incident" }>) {
    const row = this.running(actor.thread);
    return (
      row !== undefined &&
      row.resumed === 1 &&
      row.stop_key === actor.stopKey &&
      row.repo === actor.repo &&
      this.targetOf(row) !== undefined
    );
  }

  // A turn of a running incident task starts only on its model at high reasoning.
  admit(
    thread: string,
    execution: {
      providerId: string;
      model: string | null;
      reasoningLevel: string | null;
    },
  ): string | null {
    const row = this.running(thread);
    if (row === undefined) return null;
    const [providerId, model] = JSON.parse(row.model_key ?? "[]") as string[];
    return execution.reasoningLevel === "high" &&
      JSON.stringify([execution.providerId, execution.model]) === row.model_key
      ? null
      : text.runsOnlyAs(providerId ?? "?", model ?? "?");
  }

  // A turn of a running task that was not read back yet waits for the read-back.
  waits(thread: string): string | null {
    return this.running(thread)?.resumed === 0 ? text.readingBack : null;
  }

  // A turn sent at once skips the dispatch hook; bb still reports it once dispatched.
  dispatched(thread: string, execution: { model: string; reasoningLevel: string }) {
    const row = this.running(thread);
    if (row === undefined) return;
    const [, model] = JSON.parse(row.model_key ?? "[]") as string[];
    const target = this.targets().find((t) => t.id === row.target_id);
    if (target && (execution.reasoningLevel !== "high" || execution.model !== model))
      this.fail(target, row, text.offModel(execution.model, execution.reasoningLevel));
  }

  failed(thread: string, error: string) {
    const row = this.running(thread);
    const target = row && this.targets().find((t) => t.id === row.target_id);
    if (row && target) this.fail(target, row, error);
  }

  // Each outcome is checked against the state now; the close, the journal line and any lift or
  // hold commit together. A stop that cleared while the task worked closes as repaired, whatever
  // the task asked, and sets no hold.
  finish(
    actor: Extract<Actor, { kind: "incident" }>,
    outcome: IncidentOutcome,
    summary: string,
  ): { refusal: string } | { outcome: IncidentOutcome } {
    const row = this.running(actor.thread);
    const target = row && this.targetOf(row);
    if (!row || !target || row.stop_key !== actor.stopKey || row.repo !== actor.repo)
      return { refusal: text.notRunning };
    const now = this.now();
    const result = this.db.transaction((): { refusal: string } | { outcome: IncidentOutcome } => {
      const stops = this.stops(target);
      const own = stops.find((stop) => stop.key === row.stop_key);
      const generation = /^hold:(\d+)$/.exec(row.stop_key)?.[1];
      const ownHold =
        generation === undefined
          ? undefined
          : this.runs
              .holds(target.id)
              .find((hold) => hold.cause === "plugin" && hold.generation === Number(generation));
      if (outcome === "kept_stopped" && own === undefined) {
        this.close(target, row, "repaired", text.clearedFirst(summary), now);
        return { outcome: "repaired" };
      }
      switch (outcome) {
        case "repaired": {
          // Its own plugin hold is what the task lifts; any other stop of its cause still blocks.
          const blocking = stops.filter(
            (stop) =>
              stop.cause === row.cause && !(ownHold !== undefined && stop.key === row.stop_key),
          );
          if (blocking.length > 0) return { refusal: text.stillBlocks(this.io.status(target)) };
          if (own !== undefined && ownHold !== undefined)
            this.runs.liftHolds(target.id, ["plugin"], ownHold.generation);
          break;
        }
        case "retried":
          if (
            !this.db
              .prepare("SELECT 1 FROM release_agent_retries WHERE target_id = ? AND actor = ?")
              .get(target.id, actorName(actor))
          )
            return { refusal: text.noRetry };
          if (this.runs.holds(target.id).length > 0)
            return { refusal: text.stillHeld(this.io.status(target)) };
          break;
        case "kept_stopped":
          if (ownHold !== undefined) this.runs.liftHolds(target.id, ["plugin"], ownHold.generation);
          this.runs.addHold(
            target.id,
            "kept",
            text.kept(summary.slice(0, 200)),
            actorName(actor),
            now,
          );
          break;
      }
      this.close(target, row, outcome, summary, now);
      return { outcome };
    })();
    if ("outcome" in result) void this.archive(actor.thread);
    return result;
  }

  private prompt(target: Target, row: IncidentTaskRow): string {
    const iso = (at: number) => new Date(at).toISOString();
    const earlier = this.db
      .prepare<
        [string, string, string, string],
        { outcome: string; summary: string | null; updated_at: number }
      >(
        `SELECT outcome, summary, updated_at FROM release_incident_tasks
         WHERE target_id = ? AND repo = ? AND cause = ? AND state = 'closed' AND stop_key <> ?
           AND outcome <> 'cleared'
         ORDER BY updated_at DESC LIMIT ${EARLIER}`,
      )
      .all(target.id, row.repo, row.cause, row.stop_key);
    return text.prompt({
      stop: {
        target: target.id,
        repo: target.repo,
        mode: target.mode,
        stop: row.stop_key,
        cause: row.cause,
        detail: row.detail.slice(0, 600),
      },
      lastAttempt: this.lastAttempt(target, row.repo),
      decisions: this.decisions(target).map((d) => ({ ...d, at: iso(d.at) })),
      lastFailure: row.last_failure?.slice(0, 300) ?? null,
      earlier: earlier.map((e) => ({
        at: iso(e.updated_at),
        outcome: e.outcome,
        summary: (e.summary ?? "").slice(0, 160),
      })),
      status: this.io.status(target).slice(0, 1200),
    });
  }

  // The newest attempt of the target: its commit, how it ended, why, and the end of its output.
  // An attempt of another repository under the same target id, or of an unknown one, is left out.
  private lastAttempt(target: Target, repo: string) {
    if (target.landing === "github") {
      const landing = this.db
        .prepare<
          [string],
          {
            attempt_id: string;
            kind: string;
            state: string;
            commit_sha: string | null;
            merge_sha: string | null;
            head: string | null;
            detail: string | null;
            repo: string | null;
          }
        >(
          `SELECT attempt_id, kind, state, commit_sha, merge_sha, head, detail,
             COALESCE(repo, deploy_repo) AS repo FROM release_landings
           WHERE target_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(target.id);
      return landing === undefined || landing.repo !== repo
        ? null
        : {
            attempt: landing.attempt_id,
            kind: landing.kind,
            commit: landing.commit_sha ?? landing.merge_sha ?? landing.head,
            outcome: landing.state,
            cause: landing.detail?.slice(0, 300) ?? null,
            tail: null,
          };
    }
    const run = this.runs.lastFinished(target.id);
    return run === null || run.repo !== repo
      ? null
      : {
          attempt: run.attemptId,
          kind: "release",
          commit: run.candidateSha,
          outcome: run.outcome,
          cause: run.detail?.slice(0, 300) ?? null,
          tail: run.tail?.slice(-1000) ?? null,
        };
  }

  // The last pass decisions, newest first.
  private decisions(target: Target): { at: number; action: string; detail: string | null }[] {
    if (target.landing === "github")
      return this.db
        .prepare<[string], { at: number; action: string; detail: string | null }>(
          `SELECT at, action, reason || COALESCE(' ' || sha, '') AS detail FROM release_decisions
           WHERE target_id = ? ORDER BY id DESC LIMIT ${EARLIER}`,
        )
        .all(target.id);
    return this.db
      .prepare<[string], { at: number; action: string; detail: string | null }>(
        `SELECT at, action, substr(detail, 1, 200) AS detail FROM release_pass_log
         WHERE target_id = ? ORDER BY id DESC LIMIT ${EARLIER}`,
      )
      .all(target.id);
  }

  // The incident lines of a target's status: what its task does or waits for, and every stop
  // still open that no task could solve.
  note(target: Target): string | null {
    const open = new Set(this.stops(target).map((stop) => stop.key));
    const lines = this.db
      .prepare<[string], IncidentTaskRow>(
        `SELECT * FROM release_incident_tasks WHERE target_id = ?
           AND (state <> 'closed' OR outcome = 'unresolved')
         ORDER BY CASE state WHEN 'closed' THEN 1 ELSE 0 END, updated_at DESC`,
      )
      .all(target.id)
      .flatMap((row) => {
        if (row.state === "closed")
          return open.has(row.stop_key) ? [text.unresolved(row.cause, row.last_failure ?? "")] : [];
        if (row.state === "queued")
          return [
            row.last_failure === null
              ? text.queued(row.cause)
              : text.waiting(row.cause, row.last_failure),
          ];
        return [text.working(row.cause, row.thread_id)];
      });
    return lines.length === 0 ? null : lines.join(" ");
  }
}
