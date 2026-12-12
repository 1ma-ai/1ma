import { describe, expect, it } from "vitest";
import { ModelCatalog, exactModels, nameFor, newest } from "./model-names.js";

describe("model names", () => {
  it("picks the highest listed version of a family", () => {
    expect(newest("astra", ["gpt-6.2-astra", "gpt-6.3-astra", "gpt-6-astra"])).toBe(
      "gpt-6.3-astra",
    );
    expect(newest("astra", ["gpt-6.9-astra", "gpt-6.10-astra"])).toBe("gpt-6.10-astra");
    expect(newest("opus", ["claude-opus-5-5", "claude-opus-6", "opus"])).toBe("claude-opus-6");
    expect(newest("glm", ["opencode-go/glm-5.1", "opencode-go/glm-5"])).toBe("opencode-go/glm-5.1");
  });

  it("ignores other families and returns null when none is listed", () => {
    expect(newest("astra", ["gpt-6.4-sol", "gpt-6.1-terra", "xgpt-7-astra"])).toBeNull();
    expect(newest("sonnet", ["claude-opus-5-5"])).toBeNull();
  });

  it("passes an exact id through and resolves a name only for its own provider", () => {
    expect(exactModels.resolve({ providerId: "codex", model: "gpt-6.2-astra" })).toBe(
      "gpt-6.2-astra",
    );
    expect(exactModels.resolve({ providerId: "codex", model: "astra" })).toBeNull();
    expect(exactModels.resolve({ providerId: "claude-code", model: "astra" })).toBe("astra");
  });

  it("finds the name a stored exact id was chosen for", () => {
    const choices = [
      { providerId: "claude-code", model: "opus" },
      { providerId: "codex", model: "astra" },
    ];
    expect(nameFor(choices, "claude-code", "claude-opus-5-5")).toBe(choices[0]);
    expect(nameFor(choices, "codex", "gpt-6.2-astra")).toBe(choices[1]);
    expect(nameFor(choices, "codex", "claude-opus-5-5")).toBeUndefined();
  });

  it("reads only the providers a name needs and keeps the last good list on a failure", async () => {
    let now = 0;
    const reads: string[] = [];
    const warnings: string[] = [];
    let answer: () => readonly string[] = () => ["gpt-6.2-astra"];
    const catalog = new ModelCatalog(
      async (providerId) => {
        reads.push(providerId);
        return answer();
      },
      (message) => warnings.push(message),
      () => now,
    );
    const astra = { providerId: "codex", model: "astra" };
    expect(catalog.resolve(astra)).toBeNull();
    await catalog.refresh([astra, { providerId: "claude-code", model: "claude-opus-5-5" }]);
    expect(reads).toEqual(["codex"]);
    expect(catalog.resolve(astra)).toBe("gpt-6.2-astra");

    answer = () => ["gpt-6.3-astra"];
    await catalog.refresh([astra]);
    expect(reads).toHaveLength(1);
    now += 10 * 60_000;
    await catalog.refresh([astra]);
    expect(catalog.resolve(astra)).toBe("gpt-6.3-astra");

    answer = () => {
      throw Error("timeout");
    };
    now += 10 * 60_000;
    await catalog.refresh([astra]);
    expect(reads).toHaveLength(3);
    // A failed read waits the same ten minutes as a good one, and the last list stays meanwhile.
    now += 10 * 60_000 - 1;
    await catalog.refresh([astra]);
    expect(reads).toHaveLength(3);
    expect(catalog.resolve(astra)).toBe("gpt-6.3-astra");
    now += 1;
    await catalog.refresh([astra]);
    expect(reads).toHaveLength(4);
    expect(warnings).toHaveLength(1);
    expect(catalog.resolve(astra)).toBe("gpt-6.3-astra");
    answer = () => ["gpt-6.4-astra"];
    now += 10 * 60_000;
    await catalog.refresh([astra]);
    expect(catalog.resolve(astra)).toBe("gpt-6.4-astra");
  });
});
