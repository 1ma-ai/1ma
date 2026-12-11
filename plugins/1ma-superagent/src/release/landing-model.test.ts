import { describe, expect, it } from "vitest";
import type { BuildVerdict } from "./build-verdict.mjs";
import {
  type Attempt,
  type InstallRecord,
  type LivePlugin,
  blockingFailure,
  installedCommits,
  parseRecord,
  pluginsToInstall,
  retainedAttempts,
  serverAt,
} from "./install-record.mjs";
import {
  type Chain,
  type CommandState,
  type Decision,
  type Line,
  MISSING_BUILD_MS,
  NOTHING_TO_RETRY,
  type PrDetail,
  type Read,
  type Reads,
  type Retryable,
  bootstrapReported,
  decide,
  outcomeOf,
  outstanding,
  reportOf,
  runCommand,
} from "./landing-core.js";

// A model of GitHub, the release script and the server, driven by generated event sequences.
// It checks the properties of design step 2 §4.3 at every merge, deploy, install and report
// against a ledger the model keeps from its own events (which attempts ended and owe a report,
// the newest decisive attempt of each commit, which permissions were used, what the server
// runs), not against the functions under test; after the events stop it checks that the plugin
// comes to rest in the state the rule promises. The release script part shares the record
// module with the real script, and prunes the record with tight limits. At gate B the same
// events drive the real pass against the simulated GitHub and host.

const MINUTE = 60_000;
const ACTIVE_PASSES = 240;
const QUIET_PASSES = 160;
const SETTLED_AFTER = 80;
const BUILD_DELAY = 3;
const PLUGINS = ["one", "superagent"];
const REPOSITORY = [...PLUGINS, "three"];
const TIGHT = { days: 0, newest: 12, notRun: 3 };

type Install = "ok" | "fail_check" | "fail_install" | "not_restored";
type Variant = "normal" | "killed_preparing" | "killed_installing";

type Event =
  | { kind: "pr"; mergeable: "clean" | "dirty" | "blocked"; onMain: boolean }
  | { kind: "push" }
  | { kind: "rerun" }
  | { kind: "redden" }
  | { kind: "github"; down: boolean }
  | { kind: "pulls_down"; on: boolean }
  | { kind: "hand_install" }
  | { kind: "extra_install" }
  | { kind: "owner_removes"; during: boolean }
  | { kind: "busy"; on: boolean }
  | { kind: "managed"; on: boolean }
  | { kind: "prepare_fails"; on: boolean }
  | { kind: "manual"; at: "main" | "base"; variant: Variant }
  | { kind: "plugin_stops"; reload: boolean }
  | { kind: "stop" }
  | { kind: "continue" }
  | { kind: "retry" }
  | { kind: "restart" }
  | { kind: "refuse_next" };

function rng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(random: () => number, weighted: [number, T][]): T {
  const total = weighted.reduce((sum, [weight]) => sum + weight, 0);
  let roll = random() * total;
  for (const [weight, value] of weighted) {
    roll -= weight;
    if (roll < 0) return value;
  }
  return weighted[weighted.length - 1]![1];
}

function generate(seed: number): Event[][] {
  const random = rng(seed);
  const variant = (): Variant =>
    pick(random, [
      [8, "normal"],
      [1, "killed_preparing"],
      [1, "killed_installing"],
    ]);
  const passes: Event[][] = [];
  for (let pass = 0; pass < ACTIVE_PASSES; pass += 1) {
    const events: Event[] = [];
    if (random() < 0.35) {
      events.push(
        pick<Event>(random, [
          [
            10,
            {
              kind: "pr",
              mergeable: pick(random, [
                [8, "clean"],
                [1, "dirty"],
                [1, "blocked"],
              ]),
              onMain: random() < 0.7,
            },
          ],
          [3, { kind: "push" }],
          [2, { kind: "rerun" }],
          [1, { kind: "redden" }],
          [2, { kind: "github", down: random() < 0.6 }],
          [3, { kind: "pulls_down", on: random() < 0.5 }],
          [1, { kind: "hand_install" }],
          [1, { kind: "extra_install" }],
          [1, { kind: "owner_removes", during: random() < 0.5 }],
          [2, { kind: "busy", on: random() < 0.5 }],
          [1, { kind: "managed", on: random() < 0.5 }],
          [1, { kind: "prepare_fails", on: random() < 0.5 }],
          [2, { kind: "manual", at: random() < 0.7 ? "main" : "base", variant: variant() }],
          [1, { kind: "plugin_stops", reload: random() < 0.5 }],
          [1, { kind: "stop" }],
          [2, { kind: "continue" }],
          [2, { kind: "retry" }],
          [1, { kind: "restart" }],
          [1, { kind: "refuse_next" }],
        ]),
      );
    }
    passes.push(events);
  }
  return passes;
}

interface Commit {
  parents: string[];
  verdict: BuildVerdict;
  visibleAt: number;
  install: Install;
}

interface Pr {
  head: string;
  open: boolean;
  merged: string | null;
  mergeable: string;
  refusals: number;
  backoffUntil: number | null;
}

interface Landing {
  kind: "merge" | "deploy";
  pr?: number;
  commit: string;
  attempt?: string;
  endsAt: number;
}

class Violation extends Error {}

class Model {
  readonly random: () => number;
  pass = 0;
  now = 0;
  commits = new Map<string, Commit>();
  main: string;
  prs = new Map<number, Pr>();
  record: InstallRecord;
  live: LivePlugin[];
  githubDown = false;
  pullsDown = false;
  truth: { commit: string | null };
  busy = false;
  managed = false;
  prepareFails = false;
  refuseNext = false;
  removed = new Set<string>();
  removeDuring: string | null = null;
  hold: { reason: string | null; person: boolean } | null = null;
  landing: Landing | null = null;
  permissions = new Set<string>();
  usedPermissions = new Set<string>();
  decisive = new Map<string, { id: string; done: boolean }>();
  owed = new Map<string, Attempt>();
  details = new Map<number, { detail: PrDetail; at: number }>();
  pendingFacts = new Set<string>();
  reportedFacts = new Set<string>();
  reported = new Set<string>();
  stops = new Set<string>();
  retryAt: { at: number; blocked: boolean } | null = null;
  missingSince: { sha: string; since: number } | null = null;
  previous: { line: Line; retryable: Retryable } | null = null;
  messages = new Set<string>();
  merges = 0;
  deployStarts = 0;
  deployed: string[] = [];
  variant: Variant | null = null;
  log: string[] = [];
  private sequence = 0;
  private containsCache = new Map<string, boolean>();

  constructor(seed: number) {
    this.random = rng(seed * 7919 + 1);
    const root = this.newCommit([], "green", "ok", -BUILD_DELAY);
    this.main = root;
    const dirs = Object.fromEntries(PLUGINS.map((id) => [id, dir(root, id)]));
    this.record = {
      plugins: Object.fromEntries(
        PLUGINS.map((id) => [id, { commit: root, rootDir: dir(root, id) }]),
      ),
      baseline: root,
      verified: {
        commit: root,
        plugins: dirs,
        repository: REPOSITORY,
        at: "t",
        attempt: "bootstrap",
      },
      attempts: [],
    };
    this.live = PLUGINS.map((id) => ({
      id,
      rootDir: dir(root, id),
      source: "path",
      state: "running",
      reloadFailed: false,
    }));
    this.truth = { commit: root };
    this.decisive.set(root, { id: "bootstrap", done: true });
  }

  newCommit(
    parents: string[],
    verdict?: BuildVerdict,
    install?: Install,
    visibleAt?: number,
  ): string {
    this.sequence += 1;
    const sha = this.sequence.toString(16).padStart(40, "0");
    this.commits.set(sha, {
      parents,
      verdict:
        verdict ??
        pick(this.random, [
          [8, "green"],
          [2, "red"],
          [1, "none"],
        ]),
      visibleAt: visibleAt ?? this.pass + BUILD_DELAY,
      install:
        install ??
        pick(this.random, [
          [12, "ok"],
          [1, "fail_check"],
          [1, "fail_install"],
          [1, "not_restored"],
        ]),
    });
    return sha;
  }

  contains(descendant: string, ancestor: string): boolean {
    if (descendant === ancestor) return true;
    const key = `${descendant}:${ancestor}`;
    const cached = this.containsCache.get(key);
    if (cached !== undefined) return cached;
    const result = (this.commits.get(descendant)?.parents ?? []).some((p) =>
      this.contains(p, ancestor),
    );
    this.containsCache.set(key, result);
    return result;
  }

  build(sha: string): BuildVerdict {
    const commit = this.commits.get(sha)!;
    if (commit.verdict === "none") return "none";
    return this.pass >= commit.visibleAt ? commit.verdict : "running";
  }

  firstParentRange(from: string, to: string, limit: number): string[] {
    const commits: string[] = [];
    let current: string | undefined = to;
    while (current !== undefined && current !== from && commits.length < limit) {
      if (!this.contains(current, from)) break;
      commits.push(current);
      current = this.commits.get(current)?.parents[0];
    }
    return commits;
  }

  base(record: InstallRecord): string | null {
    const installed = installedCommits(record);
    const newest = installed.find((c) => installed.every((other) => this.contains(c, other)));
    return newest ?? null;
  }

  readRecord(): InstallRecord | null {
    return parseRecord(JSON.stringify(this.record));
  }

  // The release script of step 3, as design step 2 §5 and the gate-A corrections describe it.
  script(commit: string, id: string, retryOf: string | null, variant: Variant) {
    const attempts = this.record.attempts.map((a): Attempt => {
      if (a.phase === "preparing")
        return { ...a, phase: "ended", outcome: "not_run", cause: "interrupted", endedAt: "t" };
      if (a.phase === "installing") {
        const ended: Attempt = { ...a, phase: "ended", outcome: "interrupted", endedAt: "t" };
        this.owed.set(a.id, ended);
        return ended;
      }
      return a;
    });
    const from = this.base(this.record);
    const entry: Attempt = {
      id,
      commit,
      from,
      startedAt: "t",
      endedAt: null,
      phase: "preparing",
      outcome: null,
      cause: null,
      plugins: [],
      reason: null,
      restoredTo: null,
    };
    this.record = { ...this.record, attempts: [...attempts, entry] };
    const end = (
      outcome: Attempt["outcome"],
      cause: string | null,
      more: Partial<Attempt> = {},
    ) => {
      const ended = this.record.attempts.map((a) =>
        a.id === id ? { ...a, ...more, phase: "ended" as const, endedAt: "t", outcome, cause } : a,
      );
      const value = { ...this.record, attempts: ended };
      if (outcome !== "not_run") {
        this.owed.set(
          id,
          ended.find((a) => a.id === id)!,
        );
        this.decisive.set(commit, { id, done: outcome === "done" });
      }
      this.record = {
        ...value,
        attempts: retainedAttempts(value, {
          now: this.now,
          contains: (d, a) => this.contains(d, a),
          limits: TIGHT,
        }),
      };
    };
    if (from === null || !this.contains(commit, from)) return end("not_run", "superseded");
    if (!this.contains(this.main, commit) || this.build(commit) !== "green")
      return end("not_run", "refused");
    const failure = blockingFailure(this.record, commit);
    if (failure !== null && failure.id !== retryOf) return end("not_run", "already_failed");
    if (this.managed) return end("not_run", "blocked", { plugins: ["one"] });
    if (this.busy) return end("not_run", "resources");
    if (variant === "killed_preparing") return;
    if (this.prepareFails) return end("failed", "prepare", { reason: "dependencies" });
    if (this.removeDuring !== null) {
      this.removePlugin(this.removeDuring);
      this.removeDuring = null;
    }
    const atTarget = (p: LivePlugin) => p.rootDir === dir(commit, p.id);
    const selected = pluginsToInstall({
      record: this.record,
      live: this.live,
      repository: REPOSITORY,
      changed: from === commit ? [] : REPOSITORY,
      add: [],
      target: commit,
      atTarget,
    });
    this.admit(commit, id, retryOf);
    this.record = {
      ...this.record,
      attempts: this.record.attempts.map((a) => (a.id === id ? { ...a, phase: "installing" } : a)),
    };
    const victim = selected[0];
    if (variant === "killed_installing") {
      if (victim === undefined) return;
      this.setPlugin(victim, null, "other");
      this.truth = { commit: null };
      return;
    }
    const install = this.commits.get(commit)!.install;
    const verified = this.record.verified!.commit;
    const before = this.live;
    for (const plugin of selected) this.setPlugin(plugin, commit, "running");
    const checked = serverAt({
      repository: REPOSITORY,
      live: this.live,
      atTarget,
      installed: selected,
    });
    if (install === "ok") {
      if (checked === null)
        throw new Violation(
          `${commit.slice(-4)} installs cleanly, yet its check failed: the selection missed a plugin`,
        );
      this.record = {
        ...this.record,
        plugins: Object.fromEntries(
          Object.entries(checked).map(([plugin, rootDir]) => [plugin, { commit, rootDir }]),
        ),
        baseline: commit,
        verified: { commit, plugins: checked, repository: REPOSITORY, at: "t", attempt: id },
      };
      this.truth = { commit };
      return end("done", null);
    }
    if (install === "not_restored" && victim !== undefined) {
      this.setPlugin(victim, null, "other");
      this.truth = { commit: null };
      return end("not_restored", null, { plugins: [victim] });
    }
    for (const plugin of selected) {
      const earlier = before.find((p) => p.id === plugin);
      if (this.record.verified!.plugins[plugin] !== undefined)
        this.setPlugin(plugin, verified, "running");
      else if (earlier !== undefined)
        this.live = this.live.map((p) => (p.id === plugin ? earlier : p));
      else this.live = this.live.filter((p) => p.id !== plugin);
    }
    this.truth = { commit: verified };
    return end("failed", install === "fail_install" ? "install" : "check", {
      restoredTo: verified,
    });
  }

  // The script's check under its lock, judged from the model's own ledger: a plugin deploy of a
  // commit whose newest decisive attempt is not done installs only with a permission that names
  // that attempt and was not used by an earlier install.
  admit(commit: string, id: string, retryOf: string | null) {
    const newest = this.decisive.get(commit);
    if (id.startsWith("landing-") && newest !== undefined && !newest.done) {
      if (
        retryOf !== newest.id ||
        !this.permissions.has(newest.id) ||
        this.usedPermissions.has(newest.id)
      )
        throw new Violation(
          `install of failed ${commit.slice(-4)} without an unused permission for ${newest.id}`,
        );
    }
    if (retryOf !== null) this.usedPermissions.add(retryOf);
    this.decisive.set(commit, { id, done: false });
  }

  setPlugin(id: string, commit: string | null, state: LivePlugin["state"]) {
    this.record = {
      ...this.record,
      plugins: {
        ...this.record.plugins,
        [id]: { commit, rootDir: commit === null ? null : dir(commit, id) },
      },
    };
    if (!this.live.some((p) => p.id === id))
      this.live = [
        ...this.live,
        { id, rootDir: null, source: "path", state: "other", reloadFailed: false },
      ];
    this.live = this.live.map((p) =>
      p.id === id
        ? {
            ...p,
            rootDir: commit === null ? p.rootDir : dir(commit, id),
            source: "path",
            state,
            reloadFailed: false,
          }
        : p,
    );
  }

  // A plugin removed while its install was cut keeps its null entry, and the next deploy finishes
  // that install: accepted in design step 3 §9 (r1-9, 1 × 4), so the property does not cover it.
  removePlugin(id: string) {
    if (!this.live.some((p) => p.id === id)) return;
    this.live = this.live.filter((p) => p.id !== id);
    if (this.record.plugins[id]?.commit !== null) this.removed.add(id);
  }

  scriptRunning(): boolean {
    return this.landing?.kind === "deploy" && this.now < this.landing.endsAt;
  }

  apply(event: Event) {
    this.log.push(`${this.pass}: ${JSON.stringify(event)}`);
    switch (event.kind) {
      case "pr": {
        const base = event.onMain
          ? this.main
          : (this.commits.get(this.main)?.parents[0] ?? this.main);
        const head = this.newCommit([base]);
        this.prs.set(this.prs.size + 1, {
          head,
          open: true,
          merged: null,
          mergeable: event.mergeable,
          refusals: 0,
          backoffUntil: null,
        });
        return;
      }
      case "push":
        this.main = this.newCommit([this.main]);
        return;
      case "rerun":
        for (const commit of this.commits.values())
          if (commit.verdict === "red") commit.verdict = "green";
        return;
      case "redden": {
        const head = this.commits.get(this.main)!;
        if (head.verdict === "green") head.verdict = "red";
        return;
      }
      case "github":
        this.githubDown = event.down;
        return;
      case "pulls_down":
        this.pullsDown = event.on;
        return;
      case "hand_install":
        this.live = this.live.map((p) =>
          p.id === "one" ? { ...p, rootDir: `/elsewhere/${this.pass}/one` } : p,
        );
        return;
      case "owner_removes": {
        const listed = this.live.filter((p) => p.id !== "superagent" && REPOSITORY.includes(p.id));
        const target = listed[Math.floor(this.random() * listed.length)];
        if (target === undefined) return;
        if (event.during) this.removeDuring = target.id;
        else this.removePlugin(target.id);
        return;
      }
      case "extra_install":
        this.removed.delete("three");
        this.live = [
          ...this.live.filter((p) => p.id !== "three"),
          {
            id: "three",
            rootDir: `/elsewhere/${this.pass}/three`,
            source: "path",
            state: "running",
            reloadFailed: false,
          },
        ];
        return;
      case "busy":
        this.busy = event.on;
        return;
      case "managed":
        this.managed = event.on;
        return;
      case "prepare_fails":
        this.prepareFails = event.on;
        return;
      case "manual": {
        if (this.scriptRunning()) return;
        const record = this.record;
        const at = event.at === "main" ? this.main : (this.base(record) ?? this.main);
        const failure = blockingFailure(record, at);
        this.script(at, `manual-${this.pass}`, failure?.id ?? null, event.variant);
        return;
      }
      case "plugin_stops":
        this.live = this.live.map((p) =>
          p.id === "one"
            ? event.reload
              ? { ...p, reloadFailed: true }
              : { ...p, state: "other" }
            : p,
        );
        return;
      case "stop":
      case "continue":
      case "retry":
        this.command(event.kind);
        return;
      case "restart":
        if (this.landing?.kind === "deploy") this.landing = { ...this.landing, endsAt: this.now };
        return;
      case "refuse_next":
        this.refuseNext = true;
        return;
    }
  }

  command(kind: "stop" | "continue" | "retry") {
    const state: CommandState = {
      landing:
        this.landing === null
          ? null
          : this.landing.kind === "merge"
            ? { kind: "merge", pr: this.landing.pr!, sha: this.landing.commit }
            : { kind: "deploy", sha: this.landing.commit },
      hold: this.hold,
      decision: this.previous,
    };
    const { effect } = runCommand(state, kind);
    if (effect.kind === "hold") this.hold = { reason: null, person: true };
    if (effect.kind === "clear_hold") this.hold = null;
    if (effect.kind === "grant") {
      if (effect.retryable.attempt !== null) this.permissions.add(effect.retryable.attempt.id);
      for (const pr of effect.retryable.backoffs) {
        const value = this.prs.get(pr);
        if (value !== undefined) value.backoffUntil = null;
      }
      if (effect.retryable.retryAt) this.retryAt = null;
    }
  }

  stop(key: string, reason: string) {
    if (this.stops.has(key)) return;
    this.stops.add(key);
    if (!this.hold?.person) this.hold = { reason, person: false };
  }

  ready() {
    return [...this.prs.entries()]
      .filter(([, pr]) => pr.open)
      .map(([number, pr]) => ({
        pr: number,
        head: pr.head,
        backoffUntil: pr.backoffUntil,
        detail: this.details.get(number)?.detail ?? null,
        detailAt: this.details.get(number)?.at ?? null,
      }));
  }

  reads(): Reads {
    const answer = <T>(fact: string, value: () => T): Promise<Read<T>> =>
      Promise.resolve(this.githubDown ? { ok: false, fact } : { ok: true, value: value() });
    return {
      main: () => answer("main", () => this.main),
      build: (sha) => answer("build", () => this.build(sha)),
      chain: (installed, main) => {
        const record = this.readRecord()!;
        const base = this.base(record);
        const value: Chain =
          base === null || !installed.every((c) => this.contains(main, c))
            ? { offMain: true, commit: installed[0]! }
            : { offMain: false, base, commits: this.firstParentRange(base, main, 10) };
        return Promise.resolve({ ok: true, value });
      },
      plugins: () => Promise.resolve({ ok: true, value: this.live }),
      pr: (number) =>
        answer("pr", (): PrDetail => {
          const pr = this.prs.get(number)!;
          return {
            open: pr.open,
            draft: false,
            base: "main",
            head: pr.head,
            mergeable: pr.mergeable,
          };
        }),
      contains: (head, main) => answer("compare", () => this.contains(head, main)),
    };
  }

  recognise() {
    const landing = this.landing;
    if (landing === null) return;
    if (landing.kind === "merge") {
      this.landing = null;
      return;
    }
    if (this.now < landing.endsAt) return;
    this.landing = null;
    const entry = this.readRecord()?.attempts.find((a) => a.id === landing.attempt);
    const end = outcomeOf(entry);
    if (end.state === "not_run")
      this.retryAt = { at: this.now + end.retryAfterMs, blocked: end.blocked };
    if (end.state === "stopped") this.stop(`attempt:${landing.attempt}`, end.stop.kind);
  }

  report(first: boolean) {
    const record = this.readRecord();
    if (record === null) return;
    if (first) {
      for (const id of bootstrapReported(record)) {
        this.reported.add(id);
        this.owed.delete(id);
      }
      return;
    }
    for (const attempt of outstanding(record, this.reported)) {
      if (this.githubDown || this.pullsDown) return;
      const report = reportOf(attempt)!;
      if (!this.owed.has(attempt.id))
        throw new Violation(`reported ${attempt.id}, which owes no report`);
      const tell =
        attempt.outcome === "done"
          ? "on_server"
          : attempt.outcome === "not_restored"
            ? "not_restored"
            : attempt.outcome === "failed" && attempt.cause !== "prepare"
              ? "failed"
              : null;
      const stops = attempt.outcome === "not_restored" || attempt.outcome === "interrupted";
      if (report.tell !== tell || (report.stop !== null) !== stops)
        throw new Violation(
          `report of ${attempt.id} (${attempt.outcome}) is ${JSON.stringify(report)}`,
        );
      if (report.tell !== null && attempt.from !== null) {
        const range = this.firstParentRange(attempt.from, attempt.commit, 10);
        for (const commit of range.length === 0 ? [attempt.commit] : range) {
          for (const [number, pr] of this.prs) {
            if (pr.merged !== commit) continue;
            const key = `${attempt.id}:${number}`;
            if (this.messages.has(key)) throw new Violation(`message sent twice: ${key}`);
            this.messages.add(key);
          }
        }
      }
      if (report.stop !== null) this.stop(`attempt:${attempt.id}`, report.stop.kind);
      this.reported.add(attempt.id);
      this.owed.delete(attempt.id);
    }
  }

  local() {
    const record = this.readRecord();
    return {
      now: this.now,
      landing: this.landing !== null,
      hold: this.hold,
      record,
      permissions: this.permissions,
      retryAt: this.retryAt,
      reported: this.reported,
      previousRetryable: this.previous?.retryable ?? NOTHING_TO_RETRY,
      missingSince: this.missingSince,
      ready: this.ready(),
    };
  }

  failedWithoutPermission(commit: string): boolean {
    const newest = this.decisive.get(commit);
    if (newest === undefined || newest.done) return false;
    return !this.permissions.has(newest.id) || this.usedPermissions.has(newest.id);
  }

  notDeployable(main: string): boolean {
    if (this.failedWithoutPermission(main)) return true;
    const verdict = this.build(main);
    if (verdict === "red") return true;
    return (
      verdict === "none" &&
      this.missingSince?.sha === main &&
      this.now - this.missingSince.since >= MISSING_BUILD_MS
    );
  }

  async step(events: Event[]) {
    this.pass += 1;
    this.now += MINUTE;
    for (const event of events) this.apply(event);
    this.recognise();
    this.report(this.pass === 1);
    this.reportFacts();
    const decision = await decide(this.local(), this.reads());
    this.observe(decision);
    this.reportFacts();
    this.previous = { line: decision.line, retryable: decision.retryable };
    await this.act(decision);
    for (const id of this.removed)
      if (this.live.some((p) => p.id === id))
        throw new Violation(`${id}, removed by the owner, is listed again without --add`);
  }

  // A red or missing head is told while its commit is the head and holds no merge; once the head
  // moves, a fact that was never sent is dropped (r4-11 cut, design-step2 §3).
  reportFacts() {
    for (const fact of this.pendingFacts) {
      if (fact.split(":")[1] !== this.main) {
        this.pendingFacts.delete(fact);
        continue;
      }
      if (this.githubDown || this.pullsDown) return;
      this.pendingFacts.delete(fact);
      this.reportedFacts.add(fact);
    }
  }

  establish(fact: string) {
    if (!this.reportedFacts.has(fact)) this.pendingFacts.add(fact);
  }

  observe(decision: Decision) {
    const main = decision.observed.main;
    if (main === null) return;
    if (this.missingSince !== null && this.missingSince.sha !== main) this.missingSince = null;
    for (const [pr, detail] of decision.observed.details)
      this.details.set(pr, { detail, at: this.now });
    for (const [sha, verdict] of decision.observed.builds) {
      if (sha !== main) continue;
      if (verdict === "none") this.missingSince ??= { sha, since: this.now };
      else this.missingSince = null;
      if (verdict === "red") this.establish(`build:${sha}:red`);
      if (verdict === "none" && this.now - this.missingSince!.since >= MISSING_BUILD_MS)
        this.establish(`build:${sha}:missing`);
    }
  }

  async act(decision: Decision) {
    const action = decision.action;
    if (action.kind === "merge") {
      this.checkMerge(action.pr, action.head, action.main);
      const pr = this.prs.get(action.pr)!;
      this.landing = { kind: "merge", pr: action.pr, commit: action.head, endsAt: this.now };
      if (this.refuseNext || this.main !== action.main) {
        this.refuseNext = false;
        pr.refusals += 1;
        if (pr.refusals >= 3) pr.backoffUntil = this.now + 30 * MINUTE;
        return;
      }
      const merge = this.newCommit([this.main, pr.head]);
      this.main = merge;
      pr.open = false;
      pr.merged = merge;
      this.merges += 1;
    }
    if (action.kind === "deploy") {
      this.checkDeploy(action.commit, action.retryOf);
      this.deployStarts += 1;
      this.deployed.push(action.commit);
      const id = `landing-${this.pass}`;
      this.retryAt = null;
      this.landing = {
        kind: "deploy",
        commit: action.commit,
        attempt: id,
        endsAt: this.now + Math.floor(this.random() * 3) * MINUTE,
      };
      const variant =
        this.variant ??
        pick<Variant>(this.random, [
          [10, "normal"],
          [1, "killed_preparing"],
          [1, "killed_installing"],
        ]);
      this.script(action.commit, id, action.retryOf, variant);
    }
  }

  checkMerge(pr: number, head: string, main: string) {
    if (this.landing !== null) throw new Violation("merge while a landing is live");
    if (main !== this.main) return;
    const unreported = [...this.owed.keys()];
    if (unreported.length > 0)
      throw new Violation(`merge of #${pr} before ${unreported[0]!} was reported`);
    if (this.serverCheckedAt(main)) return;
    if (this.notDeployable(main) && this.contains(head, main)) return;
    throw new Violation(
      `merge of #${pr} over head ${main.slice(-4)} that is neither trusted nor a known failure fixed by it`,
    );
  }

  checkDeploy(commit: string, retryOf: string | null) {
    if (this.landing !== null) throw new Violation("deploy while a landing is live");
    const record = this.readRecord()!;
    for (const installed of installedCommits(record))
      if (!this.contains(commit, installed))
        throw new Violation(
          `deploy of ${commit.slice(-4)} is older than installed ${installed.slice(-4)}`,
        );
    const newest = this.decisive.get(commit);
    if (
      newest !== undefined &&
      !newest.done &&
      (retryOf !== newest.id || this.failedWithoutPermission(commit))
    )
      throw new Violation(
        `failed commit ${commit.slice(-4)} deployed without an unused permission for ${newest.id}`,
      );
  }

  checkedAt(commit: string): boolean {
    return this.truth.commit === commit && this.decisive.get(commit)?.done === true;
  }

  serverCheckedAt(commit: string): boolean {
    return (
      this.checkedAt(commit) &&
      this.live
        .filter((p) => REPOSITORY.includes(p.id))
        .every((p) => p.rootDir === dir(commit, p.id) && p.state === "running" && !p.reloadFailed)
    );
  }

  // What the rule promises once the events stop (the owner presses Retry once, at the start): unless
  // held, a green head that has no failure without a permission ends up installed by a checked
  // attempt, and no mergeable PR is left.
  restProblem(): string | null {
    const untold = [...this.pendingFacts].find((fact) => fact.split(":")[1] === this.main);
    if (untold !== undefined) return `${untold} was never reported while its commit was the head`;
    if (this.hold !== null) return null;
    const main = this.main;
    if (this.build(main) !== "green") return null;
    if (this.failedWithoutPermission(main)) return null;
    if (!this.checkedAt(main))
      return `at rest the green head ${main.slice(-4)} is not installed by a checked attempt`;
    const left = [...this.prs.entries()].find(([, pr]) => pr.open && pr.mergeable === "clean");
    if (left !== undefined) return `at rest the mergeable PR #${left[0]} is still open`;
    return null;
  }

  quiet() {
    this.githubDown = false;
    this.pullsDown = false;
    this.busy = false;
    this.managed = false;
    this.prepareFails = false;
    this.refuseNext = false;
  }
}

function dir(commit: string, id: string) {
  return `/releases/${commit}/plugins/${id}`;
}

async function simulate(seed: number, passes: Event[][]): Promise<string | null> {
  const model = new Model(seed);
  try {
    for (const events of passes) await model.step(events);
    model.quiet();
    let merges = model.merges;
    let deploys = model.deployStarts;
    const openPrs = [...model.prs.values()].filter((pr) => pr.open).length;
    for (let pass = 0; pass < QUIET_PASSES; pass += 1) {
      await model.step(pass === 0 ? [{ kind: "retry" }] : []);
      if (pass === SETTLED_AFTER) {
        if (model.merges - merges > openPrs)
          return `more merges than ready PRs after the events stopped`;
        if (model.deployStarts - deploys > 2 * openPrs + 4)
          return `${model.deployStarts - deploys} deploy starts after the events stopped`;
        merges = model.merges;
        deploys = model.deployStarts;
      }
    }
    if (model.merges !== merges || model.deployStarts !== deploys)
      return `still acting ${QUIET_PASSES - SETTLED_AFTER} passes after the events stopped`;
    if (model.owed.size > 0) return `attempt ${[...model.owed.keys()][0]} was never reported`;
    return model.restProblem();
  } catch (error) {
    if (error instanceof Violation) return error.message;
    throw error;
  }
}

async function shrink(seed: number, passes: Event[][], failure: string): Promise<Event[][]> {
  let current = passes;
  for (let pass = 0; pass < current.length; pass += 1) {
    for (let index = current[pass]!.length - 1; index >= 0; index -= 1) {
      const candidate = current.map((events, p) =>
        p === pass ? events.filter((_, i) => i !== index) : events,
      );
      if ((await simulate(seed, candidate)) === failure) current = candidate;
    }
  }
  return current;
}

const SEEDS = Array.from({ length: 30 }, (_, i) => 1000 + i);

describe("a plugin the owner removes", () => {
  const settled = async (model: Model) => {
    for (let pass = 0; pass < 40; pass += 1) await model.step([]);
  };
  const leftOnlyTheRest = (model: Model) => {
    expect(model.live.map((p) => p.id)).toEqual(["superagent"]);
    expect(Object.keys(model.record.plugins)).toEqual(["superagent"]);
    expect(model.restProblem()).toBeNull();
  };

  it("is not brought back, and leaves the record with the next deploy that ends done", async () => {
    const model = new Model(1);
    model.variant = "normal";
    await settled(model);
    model.removePlugin("one");
    await settled(model);
    expect(model.deployStarts).toBe(0);
    expect(model.live.map((p) => p.id)).toEqual(["superagent"]);
    model.main = model.newCommit([model.main], "green", "ok");
    await settled(model);
    expect(model.deployStarts).toBe(1);
    leftOnlyTheRest(model);
  });

  it("costs one deploy of the installed commit when a merge finds the server changed", async () => {
    const model = new Model(1);
    model.variant = "normal";
    await settled(model);
    const installed = model.main;
    model.removePlugin("one");
    await model.step([{ kind: "pr", mergeable: "clean", onMain: true }]);
    for (const commit of model.commits.values()) commit.verdict = "green";
    await settled(model);
    expect(model.deployed.filter((commit) => commit === installed)).toHaveLength(1);
    expect(model.merges).toBe(1);
    leftOnlyTheRest(model);
  });

  it("is not installed again when removed while the next attempt prepares", async () => {
    const model = new Model(1);
    model.variant = "normal";
    await settled(model);
    model.main = model.newCommit([model.main], "green", "ok");
    model.removeDuring = "one";
    await settled(model);
    expect(model.deployStarts).toBe(1);
    leftOnlyTheRest(model);
  });
});

describe("the landing rule under generated event sequences", () => {
  it.each(SEEDS)("seed %i keeps every property and comes to rest", async (seed) => {
    const passes = generate(seed);
    const failure = await simulate(seed, passes);
    if (failure !== null) {
      const shortest = await shrink(seed, passes, failure);
      const lines = shortest.flatMap((events, pass) =>
        events.map((e) => `${pass + 1}: ${JSON.stringify(e)}`),
      );
      expect.fail(
        `seed ${seed}: ${failure}\nshortest sequence (${lines.length} events):\n${lines.join("\n")}`,
      );
    }
  });
});
