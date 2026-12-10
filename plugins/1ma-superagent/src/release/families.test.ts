import { expect, it } from "vitest";
import { familyOf, trailerFamilies } from "./families.js";

it("takes the family from the provider when the provider fixes it", () => {
  expect(familyOf("claude-code", "claude-opus-5-5")).toBe("claude");
  expect(familyOf("claude-code", "anything")).toBe("claude");
  expect(familyOf("codex", "gpt-6.2-astra")).toBe("gpt");
  expect(familyOf("codex", "o9")).toBe("gpt");
});

it("reads the family from the model id for other providers", () => {
  expect(familyOf("acp-opencode", "opencode-go/glm-5.3")).toBe("glm");
  expect(familyOf("acp-opencode", "opencode-go/deepseek-v4.1-flash")).toBe("deepseek");
  expect(familyOf("acp-opencode", "openai/gpt-6.2-sol")).toBe("gpt");
  expect(familyOf("acp-opencode", "anthropic/claude-sonnet-5-5")).toBe("claude");
  expect(familyOf("acp-opencode", "qwen-4")).toBe("unknown");
  expect(familyOf("acp-opencode", "gpt-distilled-deepseek")).toBe("unknown");
  expect(familyOf("constructor", "claude")).toBe("claude");
});

it("reads families from co-author trailers and ignores people", () => {
  expect(
    trailerFamilies([
      "Claude Opus 5.5 <noreply@anthropic.com>",
      "GPT-6.2 Astra <noreply@openai.com>",
      "Jane Doe <jane@example.com>",
      "DeepSeek V4.1 <noreply@deepseek.com>",
    ]),
  ).toEqual(["claude", "gpt", "deepseek"]);
});

it("counts every family a model trailer names", () => {
  expect(trailerFamilies(["Codex <noreply@anthropic.com>"])).toEqual(["claude", "gpt"]);
  expect(trailerFamilies(["Jane Doe <jane@example.com>"])).toEqual([]);
});
