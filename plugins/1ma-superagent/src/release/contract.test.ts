import { describe, expect, it } from "vitest";
import { parseTargets } from "./contract.js";

const push = {
  id: "app",
  repo: "o/app",
  repoPath: "/src/app",
  reviewModels: [{ providerId: "claude-code", model: "opus" }],
  mode: "live",
  verify: ["pnpm", "check"],
  deploy: ["node", "deploy.mjs"],
  deployed: ["node", "deployed.mjs"],
};

const github = {
  id: "gh",
  repo: "o/gh",
  repoPath: "/src/gh",
  reviewModels: [{ providerId: "claude-code", model: "opus" }],
  mode: "live",
  landing: "github",
  workflow: "ci.yml",
  buildJobs: ["check", "workflows"],
  installRecord: "/var/lib/1ma/install-record.json",
  deployScript: "scripts/release-linux.mjs",
};

const parse = (...targets: object[]) => parseTargets(JSON.stringify(targets));

describe("release target settings", () => {
  it("old settings parse unchanged", () => {
    expect(parse(push)).toEqual([{ ...push, landing: "push" }]);
    const { mode: _mode, ...shadow } = push;
    expect(parse(shadow)).toEqual([{ ...shadow, mode: "shadow", landing: "push" }]);
  });

  it("reads a target stored with the owner paths of before step 9 and drops them", () => {
    expect(parse({ ...push, ownerPaths: ["prices/**"] })).toEqual([{ ...push, landing: "push" }]);
  });

  it("reads a checkout stored as macRepoPath and refuses a target naming both keys", () => {
    const { repoPath, ...rest } = push;
    expect(parse({ ...rest, macRepoPath: repoPath })).toEqual([{ ...push, landing: "push" }]);
    expect(parse({ ...push, macRepoPath: repoPath })).toBeNull();
    expect(parse({ ...push, macRepoPath: "/elsewhere" })).toBeNull();
    expect(parse(rest)).toBeNull();
  });

  it("refuses a review model of unknown family and keeps a stored reasoning level", () => {
    expect(
      parse({ ...push, reviewModels: [{ providerId: "acp-opencode", model: "qwen-4" }] }),
    ).toBeNull();
    const reasoned = {
      ...push,
      reviewModels: [{ providerId: "codex", model: "gpt-6.2-astra", reasoningLevel: "high" }],
    };
    expect(parse(reasoned)?.[0]?.reviewModels).toEqual(reasoned.reviewModels);
  });

  it("a GitHub target parses with its own fields", () => {
    expect(parse(github, push)).toEqual([github, { ...push, landing: "push" }]);
    const { deployScript: _script, ...shadow } = github;
    expect(parse({ ...shadow, mode: "shadow" })).toEqual([{ ...shadow, mode: "shadow" }]);
  });

  it.each([
    ["verify", { verify: ["pnpm", "check"] }],
    ["deploy", { deploy: ["node", "x.mjs"] }],
    ["deployed", { deployed: ["node", "x.mjs"] }],
    ["no deploy script in live", { deployScript: undefined }],
    ["no workflow", { workflow: undefined }],
    ["no build jobs", { buildJobs: undefined }],
    ["no install record", { installRecord: undefined }],
    ["empty build jobs", { buildJobs: [] }],
    ["17 build jobs", { buildJobs: Array.from({ length: 17 }, (_, i) => `job${i}`) }],
    ["repeated build job", { buildJobs: ["check", "check"] }],
    ["relative install record", { installRecord: "record.json" }],
    ["absolute deploy script", { deployScript: "/opt/release.mjs" }],
    ["deploy script with ..", { deployScript: "scripts/../../x.mjs" }],
    ["deploy script with NUL", { deployScript: "scripts/x\u0000.mjs" }],
    ["workflow path", { workflow: ".github/workflows/ci.yml" }],
    ["unknown landing", { landing: "githb" }],
  ])("a GitHub target with %s is refused", (_name, change) => {
    expect(parse({ ...github, ...change })).toBeNull();
  });

  it("a bad GitHub target never becomes a valid push target", () => {
    const { landing: _landing, ...forgotten } = github;
    expect(parse({ ...forgotten, verify: ["pnpm", "check"] })).toBeNull();
    expect(parse({ ...push, landing: "push", workflow: "ci.yml" })).toBeNull();
    expect(parse({ ...push, deployScript: "scripts/release-linux.mjs" })).toBeNull();
  });

  it("a GitHub target and a live push target of one repository are refused together", () => {
    expect(parse(github, { ...push, repoPath: github.repoPath })).toBeNull();
    expect(parse(github, { ...push, repoPath: `${github.repoPath}/` })).toBeNull();
    expect(parse(github, { ...push, repo: github.repo })).toBeNull();
    expect(parse(github, { ...push, repoPath: github.repoPath, mode: "shadow" })).toEqual([
      github,
      { ...push, repoPath: github.repoPath, mode: "shadow", landing: "push" },
    ]);
  });
});
