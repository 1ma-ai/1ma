import { describe, expect, it } from "vitest";
import { strings } from "../strings.js";
import type { Landing } from "./release/contract.js";
import { toConfig, workingTargets } from "./settings.js";

const RECORD = "/data/1ma/releases/record.json";

const base = {
  role: "control",
  linuxServerUrl: "",
  mainBotThreadId: "",
  repos: "[]",
  excludedRepos: "",
  mainCheckEnabled: false,
  passEnabled: true,
};

const target = (id: string, repo: string, landing: Landing) => ({
  id,
  repo,
  repoPath: `/src/${id}`,
  reviewModels: [{ providerId: "claude-code", model: "opus" }],
  ownerPaths: [],
  mode: "shadow",
  ...(landing === "github"
    ? {
        landing,
        workflow: "ci.yml",
        buildJobs: ["check"],
        installRecord: RECORD,
      }
    : { verify: ["pnpm", "check"] }),
});

const config = (
  targets: object[],
  usedLandings: ReadonlyMap<string, ReadonlySet<Landing>> = new Map(),
  recordPath: string | null = RECORD,
  usedRepos: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
) =>
  toConfig(
    { ...base, releaseTargets: JSON.stringify(targets) },
    { usedLandings, usedRepos, recordPath },
  );

describe("toConfig", () => {
  it("landing change of a used target id is refused", () => {
    const result = config(
      [
        target("was-push", "o/a", "github"),
        target("was-github", "o/b", "push"),
        target("same", "o/c", "github"),
        target("fresh", "o/d", "github"),
      ],
      new Map([
        ["was-push", new Set<Landing>(["push"])],
        ["was-github", new Set<Landing>(["github"])],
        ["same", new Set<Landing>(["github"])],
      ]),
    );
    expect(result.releaseTargets.map((row) => row.id)).toEqual([
      "was-push",
      "was-github",
      "same",
      "fresh",
    ]);
    expect(result.refusedTargets).toEqual(
      new Map([
        ["was-push", "landing_changed"],
        ["was-github", "landing_changed"],
      ]),
    );
  });

  it("a used target id pointed at another repository is refused", () => {
    const result = config(
      [
        target("moved", "o/new", "github"),
        target("same", "o/c", "push"),
        target("fresh", "o/d", "github"),
      ],
      new Map([["moved", new Set<Landing>(["push"])]]),
      RECORD,
      new Map([
        ["moved", new Set(["o/old"])],
        ["same", new Set(["o/c"])],
      ]),
    );
    expect(result.releaseTargets.map((row) => row.id)).toEqual(["moved", "same", "fresh"]);
    expect(result.refusedTargets).toEqual(new Map([["moved", "repo_changed"]]));
  });

  it("only a target moved to another repository stops release work", () => {
    const result = config(
      [
        target("moved", "o/new", "github"),
        target("landing", "o/b", "github"),
        target("ok", "o/c", "push"),
      ],
      new Map([["landing", new Set<Landing>(["push"])]]),
      RECORD,
      new Map([["moved", new Set(["o/old"])]]),
    );
    expect(result.refusedTargets.size).toBe(2);
    expect(workingTargets(result).map((row) => row.id)).toEqual(["landing", "ok"]);
  });

  it("a GitHub target whose record is not the script's record path is refused", () => {
    const other = { ...target("other", "o/a", "github"), installRecord: "/var/lib/record.json" };
    const result = config([other, target("same", "o/b", "github"), target("app", "o/c", "push")]);
    expect(result.refusedTargets).toEqual(new Map([["other", "install_record"]]));
    expect(config([target("gh", "o/a", "github")], new Map(), null).refusedTargets).toEqual(
      new Map([["gh", "install_record"]]),
    );
  });

  it("one bad GitHub target empties the whole list", () => {
    const bad = { ...target("gh", "o/a", "github"), verify: ["pnpm", "check"] };
    expect(config([bad, target("app", "o/b", "push")]).releaseTargets).toEqual([]);
  });
});

describe("server names", () => {
  it("uses the legacy names while the settings are empty and says the name is not set", () => {
    const result = toConfig({ ...base, linuxServerUrl: "http://192.0.2.10:38886/" });
    expect(result).toMatchObject({
      serverName: "mac",
      linuxServerUrl: "http://192.0.2.10:38886",
      peerServerName: "linux",
      settingsProblems: ["Server name is not set; this server uses the old name mac."],
    });
  });

  it("takes configured names and has no peer name without a pull URL", () => {
    expect(toConfig({ ...base, serverName: "linux", peerServerName: "mac" })).toMatchObject({
      serverName: "linux",
      linuxServerUrl: null,
      peerServerName: null,
      settingsProblems: [],
    });
  });

  it("keeps a pull peer named like the configured name for the server to judge", () => {
    const result = toConfig({
      ...base,
      serverName: "linux",
      linuxServerUrl: "http://192.0.2.10:38886",
    });
    expect(result).toMatchObject({
      linuxServerUrl: "http://192.0.2.10:38886",
      peerServerName: "linux",
      settingsProblems: [],
    });
  });
});

describe("relay settings", () => {
  const token = (c: string) => c.repeat(40);
  const relay = (values: Record<string, string>) =>
    toConfig({ ...base, serverName: "linux", peerTransport: "relay", ...values });

  it("takes the valid peers on a control and names the others without their tokens", () => {
    const config = relay({
      linuxServerUrl: "http://127.0.0.1:9",
      relayPeers: JSON.stringify({
        mac: token("a"),
        "Bad Name": token("b"),
        mini: "short-token",
        one: token("c"),
        two: token("c"),
      }),
    });
    expect([...config.relayPeers]).toEqual([["mac", token("a")]]);
    expect(config.linuxServerUrl).toBeNull();
    expect(config.settingsProblems).toEqual([
      "Pull peer URL is ignored while the peer transport is relay.",
      "A relay peer with an invalid server name is ignored.",
      "Relay peer mini is ignored: its token must be 32 to 200 characters.",
      "Relay peer one is ignored: another peer has the same token.",
      "Relay peer two is ignored: another peer has the same token.",
    ]);
    expect(config.settingsProblems.join(" ")).not.toMatch(/short-token|aaaa|bbbb|cccc/);
  });

  it("ignores relay peers that are not a JSON object", () => {
    for (const relayPeers of ["{", "[]", '"x"'])
      expect(relay({ relayPeers }).settingsProblems).toEqual([
        'Relay peers are ignored: use a JSON object {"name": "token"} with at most 8 entries.',
      ]);
  });

  it("calls the control only with both its URL and a valid token", () => {
    const executor = { role: "executor", controlServerUrl: "http://192.0.2.10:38886/" };
    expect(relay({ ...executor, controlToken: token("a") })).toMatchObject({
      controlServerUrl: "http://192.0.2.10:38886",
      controlToken: token("a"),
      settingsProblems: [],
    });
    for (const values of [
      { controlToken: "short" },
      { controlToken: token("a"), controlServerUrl: "" },
    ])
      expect(relay({ ...executor, ...values })).toMatchObject({
        controlServerUrl: null,
        controlToken: null,
        settingsProblems: [
          "Relay is on but the control server URL or token is missing or invalid; this server calls nobody.",
        ],
      });
  });

  it("keeps the pull peer and drops the relay values under pull", () => {
    const config = toConfig({
      ...base,
      serverName: "mac",
      linuxServerUrl: "http://127.0.0.1:9/",
      relayPeers: JSON.stringify({ mini: token("a") }),
      controlToken: token("b"),
    });
    expect(config).toMatchObject({
      peerTransport: "pull",
      linuxServerUrl: "http://127.0.0.1:9",
      controlToken: null,
      settingsProblems: [
        "Relay peers, control server URL and token are ignored while the peer transport is pull.",
      ],
    });
    expect(config.relayPeers.size).toBe(0);
  });
});

describe("the superagent coworker", () => {
  const coworkerConfig = (
    coworkerId: string,
    coworkerRepo: string,
    targets = [target("a", "o/a", "push")],
  ) => toConfig({ ...base, releaseTargets: JSON.stringify(targets), coworkerId, coworkerRepo });

  it("is set only with its id and a repository of exactly one release target", () => {
    expect(coworkerConfig("bot_main", "o/a")).toMatchObject({
      coworkerId: "bot_main",
      coworkerRepo: "o/a",
    });
    expect(coworkerConfig("", "")).toMatchObject({ coworkerId: null, coworkerRepo: null });
    for (const [id, repo, problem] of [
      ["bot_main", "", strings.coworkerIncomplete],
      ["", "o/a", strings.coworkerIncomplete],
      ["main", "o/a", strings.coworkerIncomplete],
      ["bot_main", "o/b", strings.coworkerRepoNotTarget("o/b")],
    ] as const) {
      const result = coworkerConfig(id, repo);
      expect(result).toMatchObject({ coworkerId: null, coworkerRepo: null });
      expect(result.settingsProblems).toContain(problem);
    }
    const twice = coworkerConfig("bot_main", "o/a", [
      target("a", "o/a", "push"),
      target("b", "o/a", "github"),
    ]);
    expect(twice.coworkerId).toBeNull();
    expect(twice.settingsProblems).toContain(strings.coworkerRepoNotTarget("o/a"));
  });
});
