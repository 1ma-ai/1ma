export type Family = "claude" | "gpt" | "deepseek" | "glm" | "unknown";

const PROVIDER_FAMILIES: Readonly<Record<string, Family>> = {
  "claude-code": "claude",
  codex: "gpt",
};
const WORDS: readonly (readonly [RegExp, Family])[] = [
  [/claude|anthropic|opus|sonnet|fable/i, "claude"],
  [/gpt|openai|codex/i, "gpt"],
  [/deepseek/i, "deepseek"],
  [/glm|zhipu/i, "glm"],
];

export function providerFamily(providerId: string): Family | undefined {
  return Object.hasOwn(PROVIDER_FAMILIES, providerId) ? PROVIDER_FAMILIES[providerId] : undefined;
}
export function nameFamily(text: string): Family {
  const found = new Set(WORDS.filter(([word]) => word.test(text)).map(([, family]) => family));
  const [only] = found;
  return found.size === 1 && only ? only : "unknown";
}
export function familyOf(providerId: string, model: string): Family {
  return providerFamily(providerId) ?? nameFamily(model);
}
export function trailerFamilies(values: readonly string[]): Family[] {
  return values.map(nameFamily).filter((family) => family !== "unknown");
}
const ORDER: readonly Family[] = ["claude", "gpt", "glm", "deepseek"];
export function reviewerFamilies(authors: ReadonlySet<Family>): Family[] {
  return ORDER.filter((family) => !authors.has(family));
}
export function storedFamilies(json: string): Family[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? ORDER.filter((family) => value.includes(family)) : [];
}
