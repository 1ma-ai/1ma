import { describe, expect, it } from "vitest";
import type { Landing } from "./release/contract.js";
import { toConfig } from "./settings.js";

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
  macRepoPath: `/src/${id}`,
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
) => toConfig({ ...base, releaseTargets: JSON.stringify(targets) }, { usedLandings, recordPath });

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
