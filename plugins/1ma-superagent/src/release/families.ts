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
export const MODEL_FAMILIES = ["claude", "gpt", "glm", "deepseek"] as const;
const ORDER: readonly Family[] = MODEL_FAMILIES;
export function trailerFamilies(values: readonly string[]) {
  return MODEL_FAMILIES.filter((family) =>
    values.some((value) => WORDS.some(([word, named]) => named === family && word.test(value))),
  );
}
export function reviewerFamilies(authors: ReadonlySet<Family>): Family[] {
  return ORDER.filter((family) => !authors.has(family));
}
export function storedFamilies(json: string): Family[] {
  const value: unknown = JSON.parse(json);
  return Array.isArray(value) ? ORDER.filter((family) => value.includes(family)) : [];
}
