import { describe, expect, it } from "vitest";
import {
  recordPath,
  type Attempt,
  type InstallRecord,
  type LivePlugin,
  blockingFailure,
  installedCommits,
  isAccepted,
  isMixed,
  lastChange,
  livePlugins,
  matchesServer,
  parseRecord,
  pluginsToInstall,
  recordVerified,
  retainedAttempts,
  serverAt,
  trusted,
} from "./install-record.mjs";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const T = "2026-12-08T10:00:00.000Z";

const dir = (commit: string, id: string) => `/releases/${commit}/plugins/${id}`;

function attempt(overrides: Partial<Attempt> & Pick<Attempt, "id" | "commit">): Attempt {
  return {
    from: null,
    startedAt: T,
    endedAt: T,
    phase: "ended",
    outcome: "done",
    cause: null,
    plugins: [],
    reason: null,
    restoredTo: null,
    ...overrides,
  };
}

function record(
  at: string | null,
  attempts: Attempt[] = [],
  overrides: Partial<InstallRecord> = {},
): InstallRecord {
  return {
    plugins: {
      one: { commit: at, rootDir: at === null ? null : dir(at, "one") },
      two: { commit: at, rootDir: at === null ? null : dir(at, "two") },
    },
    baseline: at,
    verified:
      at === null
        ? null
        : {
            commit: at,
            plugins: { one: dir(at, "one"), two: dir(at, "two") },
            repository: ["one", "two", "three"],
            at: T,
            attempt: "x",
          },
    attempts,
    ...overrides,
  };
}

const live = (at: string, overrides: Partial<LivePlugin> = {}): LivePlugin[] => [
  {
    id: "one",
    rootDir: dir(at, "one"),
    source: "path",
    state: "running",
    reloadFailed: false,
    ...overrides,
  },
  { id: "two", rootDir: dir(at, "two"), source: "path", state: "running", reloadFailed: false },
];

describe("reading the install record", () => {
  it("reads a record the script writes, ignoring fields it does not know", () => {
    const written = { ...record(A, [attempt({ id: "1", commit: A })]), addedLater: { x: 1 } };
    expect(parseRecord(JSON.stringify(written))).toEqual(
      record(A, [attempt({ id: "1", commit: A })]),
    );
  });

  it("reads a record without attempts as an empty list", () => {
    const { attempts: _, ...rest } = record(A);
    expect(parseRecord(JSON.stringify(rest))?.attempts).toEqual([]);
  });

  it("keeps a not_run cause it does not know", () => {
    const entry = attempt({ id: "1", commit: A, outcome: "not_run", cause: "future_cause" });
    expect(parseRecord(JSON.stringify(record(A, [entry])))?.attempts[0]?.cause).toBe(
      "future_cause",
    );
  });

  const broken: [string, unknown][] = [
    ["not JSON", "{"],
    ["not an object", []],
    ["no plugins", { ...record(A), plugins: {} }],
    ["every plugin unknown and no baseline", record(null, [], { baseline: null })],
    [
      "a plugin commit that is not a SHA",
      { ...record(A), plugins: { one: { commit: "main", rootDir: "/x" } } },
    ],
    [
      "a commit without its folder",
      { ...record(A), plugins: { one: { commit: A, rootDir: null } } },
    ],
    [
      "an outcome it does not know",
      { ...record(A), attempts: [{ ...attempt({ id: "1", commit: A }), outcome: "half" }] },
    ],
    [
      "an ended attempt without an outcome",
      record(A, [attempt({ id: "1", commit: A, outcome: null })]),
    ],
    [
      "an unfinished attempt with an outcome",
      record(A, [attempt({ id: "1", commit: A, phase: "installing", endedAt: null })]),
    ],
    ["a failure without a cause", record(A, [attempt({ id: "1", commit: A, outcome: "failed" })])],
    [
      "a failure with an unknown cause",
      record(A, [
        attempt({ id: "1", commit: A, outcome: "failed", cause: "other", restoredTo: B }),
      ]),
    ],
    [
      "an install failure without the commit it returned to",
      record(A, [attempt({ id: "1", commit: A, outcome: "failed", cause: "install" })]),
    ],
    [
      "a prepare failure that returned",
      record(A, [
        attempt({ id: "1", commit: A, outcome: "failed", cause: "prepare", restoredTo: B }),
      ]),
    ],
    ["a done attempt with a cause", record(A, [attempt({ id: "1", commit: A, cause: "check" })])],
    [
      "two attempts with one id",
      record(A, [attempt({ id: "1", commit: A }), attempt({ id: "1", commit: B })]),
    ],
    ["an attempt list that is null", { ...record(A), attempts: null }],
    [
      "a receipt without the repository's plugins",
      { ...record(A), verified: { ...record(A).verified, repository: undefined } },
    ],
  ];
  it.each(broken)("is unknown with %s", (_, value) => {
    expect(parseRecord(typeof value === "string" ? value : JSON.stringify(value))).toBeNull();
  });

  it("uses the baseline when every plugin entry is unknown", () => {
    const value = record(null, [], { baseline: A });
    expect(parseRecord(JSON.stringify(value))).not.toBeNull();
    expect(installedCommits(value)).toEqual([A]);
  });
});

const failedAt = (id: string, commit: string, restoredTo: string | null, cause = "install") =>
  attempt({ id, commit, outcome: "failed", cause, restoredTo });

describe("derived states", () => {
  const rows: {
    name: string;
    record: InstallRecord;
    mixed: boolean;
    verified: string | null;
    last: string | null;
  }[] = [
    {
      name: "bootstrap record without attempts",
      record: record(A),
      mixed: false,
      verified: A,
      last: null,
    },
    {
      name: "done at A",
      record: record(A, [attempt({ id: "1", commit: A })]),
      mixed: false,
      verified: A,
      last: "1",
    },
    {
      name: "B failed and returned to A",
      record: record(A, [attempt({ id: "1", commit: A }), failedAt("2", B, A)]),
      mixed: false,
      verified: A,
      last: "2",
    },
    {
      name: "B failed and says it returned to C, while the plugins and the receipt say A",
      record: record(A, [attempt({ id: "1", commit: A }), failedAt("2", B, C)]),
      mixed: false,
      verified: null,
      last: "2",
    },
    {
      name: "A failed again and returned to A (a re-check of the installed head)",
      record: record(A, [attempt({ id: "1", commit: A }), failedAt("2", A, A)]),
      mixed: false,
      verified: null,
      last: "2",
    },
    {
      name: "a prepare failure changes nothing",
      record: record(A, [attempt({ id: "1", commit: A }), failedAt("2", B, null, "prepare")]),
      mixed: false,
      verified: A,
      last: "1",
    },
    {
      name: "not_run changes nothing",
      record: record(A, [
        attempt({ id: "1", commit: A }),
        attempt({ id: "2", commit: B, outcome: "not_run", cause: "resources" }),
      ]),
      mixed: false,
      verified: A,
      last: "1",
    },
    {
      name: "an attempt still installing",
      record: record(A, [
        attempt({ id: "1", commit: B, phase: "installing", outcome: null, endedAt: null }),
      ]),
      mixed: true,
      verified: null,
      last: "1",
    },
    {
      name: "an attempt still preparing",
      record: record(A, [
        attempt({ id: "1", commit: B, phase: "preparing", outcome: null, endedAt: null }),
      ]),
      mixed: false,
      verified: A,
      last: null,
    },
    {
      name: "not restored",
      record: record(A, [
        attempt({ id: "1", commit: B, outcome: "not_restored", plugins: ["one"] }),
      ]),
      mixed: true,
      verified: null,
      last: "1",
    },
    {
      name: "interrupted",
      record: record(A, [attempt({ id: "1", commit: B, outcome: "interrupted" })]),
      mixed: true,
      verified: null,
      last: "1",
    },
    {
      name: "a plugin entry unknown",
      record: {
        ...record(A),
        plugins: { ...record(A).plugins, two: { commit: null, rootDir: null } },
      },
      mixed: true,
      verified: null,
      last: null,
    },
    {
      name: "plugins at two commits",
      record: {
        ...record(A),
        plugins: { ...record(A).plugins, two: { commit: B, rootDir: dir(B, "two") } },
      },
      mixed: true,
      verified: null,
      last: null,
    },
    {
      name: "a failed re-check of A stays unverified after a failed descendant returns to A",
      record: record(A, [
        attempt({ id: "1", commit: A }),
        failedAt("2", A, A, "check"),
        failedAt("3", B, A),
      ]),
      mixed: false,
      verified: null,
      last: "3",
    },
    {
      name: "a prepare failure of the verified commit leaves it unverified",
      record: record(A, [attempt({ id: "1", commit: A }), failedAt("2", A, null, "prepare")]),
      mixed: false,
      verified: null,
      last: "1",
    },
    {
      name: "a done attempt at B over a record verified at A",
      record: record(A, [attempt({ id: "1", commit: B })]),
      mixed: false,
      verified: null,
      last: "1",
    },
  ];

  it.each(rows)("$name", (row) => {
    expect(isMixed(row.record)).toBe(row.mixed);
    for (const commit of [A, B, C])
      expect(recordVerified(row.record, commit)).toBe(row.verified === commit);
    expect(lastChange(row.record)?.id ?? null).toBe(row.last);
  });

  it("names the newest failure of a commit until a newer attempt of it is done", () => {
    const first = failedAt("1", B, A);
    expect(blockingFailure(record(A, [first]), B)?.id).toBe("1");
    const second = failedAt("2", B, A, "check");
    expect(blockingFailure(record(A, [first, second]), B)?.id).toBe("2");
    expect(blockingFailure(record(B, [first, attempt({ id: "3", commit: B })]), B)).toBeNull();
    const notRun = attempt({ id: "4", commit: B, outcome: "not_run", cause: "resources" });
    expect(blockingFailure(record(A, [first, notRun]), B)?.id).toBe("1");
    const notRestored = attempt({ id: "5", commit: B, outcome: "not_restored" });
    expect(blockingFailure(record(A, [notRestored]), B)?.id).toBe("5");
    expect(blockingFailure(record(A, [failedAt("6", B, null, "prepare")]), B)?.id).toBe("6");
    expect(blockingFailure(record(A, [first]), C)).toBeNull();
  });

  it("counts an attempt that reached installing and did not finish as the newest failure", () => {
    const first = failedAt("1", B, A);
    const died = attempt({ id: "2", commit: B, phase: "installing", outcome: null, endedAt: null });
    expect(blockingFailure(record(A, [first, died]), B)?.id).toBe("2");
    const interrupted = attempt({ id: "3", commit: B, outcome: "interrupted" });
    expect(blockingFailure(record(A, [first, interrupted]), B)?.id).toBe("3");
    const preparing = attempt({
      id: "4",
      commit: B,
      phase: "preparing",
      outcome: null,
      endedAt: null,
    });
    expect(blockingFailure(record(A, [first, preparing]), B)?.id).toBe("1");
  });
});

describe("the server matches its record", () => {
  it("accepts a running, disabled or unconfigured plugin and nothing else", () => {
    const base = { id: "one", rootDir: "/x", source: "path", reloadFailed: false } as const;
    expect(isAccepted({ ...base, state: "running" })).toBe(true);
    expect(isAccepted({ ...base, state: "running", reloadFailed: true })).toBe(false);
    expect(isAccepted({ ...base, state: "disabled" })).toBe(true);
    expect(isAccepted({ ...base, state: "needs-configuration" })).toBe(true);
    expect(isAccepted({ ...base, state: "other" })).toBe(false);
  });

  it("trusts the verified commit only while every recorded plugin runs from its recorded folder", () => {
    const value = record(A, [attempt({ id: "1", commit: A })]);
    expect(trusted(value, A, live(A))).toBe(true);
    expect(trusted(value, A, null)).toBe(true);
    expect(trusted(value, A, live(A, { state: "other" }))).toBe(false);
    expect(trusted(value, A, live(A, { rootDir: dir(B, "one") }))).toBe(false);
    expect(trusted(value, A, live(A).slice(1))).toBe(false);
    expect(trusted(value, B, live(A))).toBe(false);
  });

  it("is never satisfied by an empty expectation", () => {
    expect(matchesServer({ plugins: {}, repository: ["one"] }, live(A))).toBe(false);
  });

  it("sees a repository plugin the receipt does not list, and ignores other plugins", () => {
    const value = record(A, [attempt({ id: "1", commit: A })]);
    const extra = {
      id: "three",
      rootDir: "/elsewhere/three",
      source: "path",
      state: "running",
      reloadFailed: false,
    } as const;
    const unrelated = {
      id: "other-repo",
      rootDir: "/x",
      source: "path",
      state: "other",
      reloadFailed: true,
    } as const;
    expect(trusted(value, A, [...live(A), extra])).toBe(false);
    expect(trusted(value, A, [...live(A), unrelated])).toBe(true);
  });
});

describe("reading the server's plugin list", () => {
  const entry = (more: Record<string, unknown>) => ({
    id: "one",
    rootDir: "/r/one",
    source: "path:/r/one",
    status: "running",
    statusDetail: null,
    enabled: true,
    ...more,
  });
  const read = (...plugins: unknown[]) => {
    const live = livePlugins(JSON.stringify({ plugins }));
    if (live === null) throw new Error("the list was not read");
    return live;
  };

  it("maps bb's status, detail, enabled flag and source once for both readers", () => {
    expect(read(entry({}))).toEqual([
      { id: "one", rootDir: "/r/one", source: "path", state: "running", reloadFailed: false },
    ]);
    expect(read(entry({ statusDetail: "reload failed: boom" }))[0]).toMatchObject({
      state: "running",
      reloadFailed: true,
    });
    expect(read(entry({ enabled: false, status: "disabled" }))[0]?.state).toBe("disabled");
    expect(read(entry({ enabled: true, status: "disabled" }))[0]?.state).toBe("other");
    expect(read(entry({ status: "needs-configuration" }))[0]?.state).toBe("needs-configuration");
    expect(read(entry({ status: "error" }))[0]?.state).toBe("other");
    expect(read(entry({ source: "builtin:one" }))[0]?.source).toBe("builtin");
    expect(read(entry({ source: "git:https://example.invalid/one" }))[0]?.source).toBe("managed");
    expect(read(entry({ source: undefined }))[0]?.source).toBe("managed");
    expect(read(entry({ rootDir: null }))[0]?.rootDir).toBeNull();
  });

  it("gives null for a list it cannot read whole, never an empty server", () => {
    const parse = (...plugins: unknown[]) => livePlugins(JSON.stringify({ plugins }));
    expect(livePlugins("not json")).toBeNull();
    expect(livePlugins(JSON.stringify([entry({})]))).toBeNull();
    expect(parse(entry({}), entry({}))).toBeNull();
    expect(parse(entry({ enabled: undefined }))).toBeNull();
    expect(parse(entry({ status: 3 }))).toBeNull();
    expect(parse(entry({ id: "" }))).toBeNull();
    expect(parse({})).toBeNull();
    expect(livePlugins(JSON.stringify({ plugins: [] }))).toEqual([]);
  });
});

describe("what an attempt installs (design step 2 §5 step 8)", () => {
  const G = C;
  const atG = (p: LivePlugin) => p.rootDir === dir(G, p.id);
  const running = (id: string, rootDir: string, more: Partial<LivePlugin> = {}): LivePlugin => ({
    id,
    rootDir,
    source: "path",
    state: "running",
    reloadFailed: false,
    ...more,
  });
  const base = {
    record: record(G),
    repository: ["one", "two"],
    changed: [],
    add: [],
    target: G,
    atTarget: atG,
  };

  it("reinstalls a running plugin that moved to another folder, and nothing else", () => {
    const server = [running("one", "/elsewhere/one"), running("two", dir(G, "two"))];
    expect(pluginsToInstall({ ...base, live: server })).toEqual(["one"]);
  });

  it("leaves a plugin whose folder is equal at G where it is", () => {
    const equalAtG = (p: LivePlugin) => atG(p) || p.rootDir === dir(B, p.id);
    const server = [running("one", dir(B, "one")), running("two", dir(G, "two"))];
    expect(pluginsToInstall({ ...base, live: server, atTarget: equalAtG })).toEqual([]);
    expect(serverAt({ repository: base.repository, live: server, atTarget: equalAtG })).toEqual({
      one: dir(B, "one"),
      two: dir(G, "two"),
    });
  });

  it("does not bring back a plugin the owner removed, and finishes one whose install was cut", () => {
    const removed = {
      ...record(G),
      plugins: { ...record(G).plugins, two: { commit: B, rootDir: dir(B, "two") } },
    };
    expect(
      pluginsToInstall({ ...base, record: removed, live: [running("one", dir(G, "one"))] }),
    ).toEqual([]);
    const cut = {
      ...record(G),
      plugins: { ...record(G).plugins, two: { commit: null, rootDir: null } },
    };
    expect(
      pluginsToInstall({ ...base, record: cut, live: [running("one", dir(G, "one"))] }),
    ).toEqual(["two"]);
  });

  it("leaves a plugin built into the app alone, even when its files changed or it is added", () => {
    const theme = running("two", "/app/builtin-plugins/two", { source: "builtin" });
    const server = [running("one", dir(G, "one")), theme];
    expect(
      pluginsToInstall({ ...base, live: server, changed: ["one", "two"], add: ["two"] }),
    ).toEqual(["one"]);
    expect(serverAt({ repository: base.repository, live: server, atTarget: atG })).toEqual({
      one: dir(G, "one"),
    });
    expect(
      matchesServer({ plugins: { one: dir(G, "one") }, repository: ["one", "two"] }, server),
    ).toBe(true);
  });

  it("does not reinstall a listed plugin because it is named with --add", () => {
    const server = [running("one", dir(G, "one")), running("two", dir(G, "two"))];
    expect(pluginsToInstall({ ...base, live: server, add: ["one"] })).toEqual([]);
  });

  it("fails the check when a plugin the attempt installed is not listed afterwards", () => {
    const server = [running("one", dir(G, "one"))];
    const check = { repository: base.repository, live: server, atTarget: atG };
    expect(serverAt({ ...check, installed: ["one"] })).toEqual({ one: dir(G, "one") });
    expect(serverAt({ ...check, installed: ["one", "two"] })).toBeNull();
  });

  function rng(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
  }

  type Select = (input: Parameters<typeof pluginsToInstall>[0]) => string[];

  function counterexample(select: Select): string | null {
    const random = rng(7);
    const choose = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
    const repository = ["one", "two", "three"];
    for (let round = 0; round < 2000; round += 1) {
      const changed = repository.filter(() => random() < 0.3);
      const atTarget = (p: LivePlugin) =>
        p.rootDir === dir(G, p.id) || (p.rootDir === dir(B, p.id) && !changed.includes(p.id));
      const server: LivePlugin[] = [];
      const plugins: Record<string, { commit: string | null; rootDir: string | null }> = {};
      for (const id of repository) {
        const folder = choose([dir(G, id), dir(B, id), dir(A, id), `/elsewhere/${id}`, null]);
        if (folder !== null)
          server.push(
            running(id, folder, {
              source: choose(["path", "path", "path", "builtin"] as const),
              state: choose(["running", "running", "disabled", "other"] as const),
              reloadFailed: random() < 0.15,
            }),
          );
        const at = choose([G, B, A, null, undefined]);
        if (at !== undefined)
          plugins[id] = { commit: at, rootDir: at === null ? null : dir(at, id) };
      }
      if (Object.keys(plugins).length === 0) continue;
      const input = {
        record: { ...record(G), plugins },
        live: server,
        repository,
        changed,
        add: [],
        target: G,
        atTarget,
      };
      const selected = select(input);
      const builtIn = selected.find((id) =>
        server.some((p) => p.id === id && p.source === "builtin"),
      );
      if (builtIn !== undefined) return `selected ${builtIn}, which is built into the app`;
      const after = server.map((p) => (selected.includes(p.id) ? running(p.id, dir(G, p.id)) : p));
      for (const id of selected)
        if (!after.some((p) => p.id === id)) after.push(running(id, dir(G, id)));
      const listed = after.filter((p) => repository.includes(p.id) && p.source !== "builtin");
      if (listed.length > 0 && serverAt({ repository, live: after, atTarget }) === null)
        return JSON.stringify({ input: { ...input, atTarget: undefined }, selected });
      for (const id of selected)
        if (!server.some((p) => p.id === id) && plugins[id]?.commit !== null)
          return `brought back ${id}: ${JSON.stringify(input.record.plugins)}`;
    }
    return null;
  }

  it("leaves every listed repository plugin passing the check once its selection is installed", () => {
    expect(counterexample(pluginsToInstall)).toBeNull();
  });

  it("the selection of version 5.1 (changed, mixed, not accepted) fails the same property", () => {
    const old: Select = ({ record: value, live: server, repository, changed, target }) =>
      repository.filter((id) => {
        const plugin = server.find((p) => p.id === id);
        if (plugin === undefined) return value?.plugins[id]?.commit === null;
        if (changed.includes(id)) return true;
        if (value === null || (isMixed(value) && value.plugins[id]?.commit !== target)) return true;
        return !isAccepted(plugin);
      });
    expect(counterexample(old)).not.toBeNull();
  });
});

describe("what the record keeps (design step 2 §2.4, retention)", () => {
  const DAY = 86_400_000;
  const now = Date.parse(T) + 40 * DAY;
  const limits = { days: 30, newest: 3, notRun: 2 };
  const old = (a: Attempt): Attempt => ({ ...a, startedAt: T, endedAt: T });
  const contains = (descendant: string, ancestor: string) =>
    descendant === ancestor || (descendant === A && ancestor === C);
  const ids = (value: InstallRecord) =>
    retainedAttempts(value, { now, contains, limits }).map((a) => a.id);
  const rechecks = (n: number) =>
    Array.from({ length: n }, (_, i) => old(attempt({ id: `r${i}`, commit: A })));

  it("keeps the failure that blocks a commit behind a newer refusal of the same commit", () => {
    const failure = old(failedAt("f", B, A));
    const refusal = old(
      attempt({ id: "n", commit: B, outcome: "not_run", cause: "already_failed" }),
    );
    const kept = ids(record(A, [failure, refusal, ...rechecks(4)]));
    expect(kept).toContain("f");
    expect(
      blockingFailure(
        {
          ...record(A),
          attempts: retainedAttempts(record(A, [failure, refusal, ...rechecks(4)]), {
            now,
            contains,
            limits,
          }),
        },
        B,
      )?.id,
    ).toBe("f");
  });

  it("keeps the newest decisive attempt of the verified commit and the last change", () => {
    const kept = ids(record(A, [old(failedAt("f", A, A, "check")), ...rechecks(4)]));
    expect(kept).toEqual(["r1", "r2", "r3"]);
    const change = old(failedAt("y", B, A));
    expect(
      ids(
        record(A, [
          change,
          ...Array.from({ length: 4 }, (_, i) => old(failedAt(`p${i}`, B, null, "prepare"))),
        ]),
      ),
    ).toContain("y");
  });

  it("drops not_run entries beyond the newest two at once, and old entries of commits below the receipt", () => {
    const notRun = (id: string) =>
      attempt({
        id,
        commit: B,
        outcome: "not_run",
        cause: "resources",
        startedAt: new Date(now).toISOString(),
        endedAt: new Date(now).toISOString(),
      });
    expect(ids(record(A, [notRun("1"), notRun("2"), notRun("3")]))).toEqual(["2", "3"]);
    const below = old(failedAt("c", C, A));
    expect(ids(record(A, [below, ...rechecks(3)]))).toEqual(["r0", "r1", "r2"]);
  });

  it("always keeps an attempt that has not ended", () => {
    const live = attempt({
      id: "live",
      commit: B,
      phase: "preparing",
      outcome: null,
      endedAt: null,
      startedAt: T,
    });
    expect(ids(record(A, [live, ...rechecks(4)]))).toContain("live");
  });
});

describe("the record path (design step 3 §2)", () => {
  it("is under XDG_DATA_HOME, else under HOME", () => {
    expect(recordPath({ XDG_DATA_HOME: "/data", HOME: "/home/u" })).toBe(
      "/data/1ma/releases/record.json",
    );
    expect(recordPath({ HOME: "/home/u" })).toBe("/home/u/.local/share/1ma/releases/record.json");
    expect(recordPath({ XDG_DATA_HOME: "", HOME: "/home/u" })).toBe(
      "/home/u/.local/share/1ma/releases/record.json",
    );
    expect(recordPath({ XDG_DATA_HOME: "rel", HOME: "/home/u" })).toBe(
      "/home/u/.local/share/1ma/releases/record.json",
    );
  });

  it("is unknown without an absolute HOME", () => {
    expect(recordPath({})).toBeNull();
    expect(recordPath({ HOME: "home" })).toBeNull();
  });
});
