// A model name that stands for the newest model of its family as the provider lists it now, so a
// new release is used from the day its provider lists it. Any other model string is an exact id.
const V = String.raw`(\d+(?:[.-]\d+)*)`;
const NAMES = {
  fable: ["claude-code", new RegExp(`^claude-fable-${V}$`)],
  opus: ["claude-code", new RegExp(`^claude-opus-${V}$`)],
  sonnet: ["claude-code", new RegExp(`^claude-sonnet-${V}$`)],
  astra: ["codex", new RegExp(`^gpt-${V}-astra$`)],
  sol: ["codex", new RegExp(`^gpt-${V}-sol$`)],
  deepseek: ["acp-opencode", new RegExp(`^opencode-go/deepseek-v${V}-flash$`)],
  glm: ["acp-opencode", new RegExp(`^opencode-go/glm-${V}$`)],
} as const satisfies Record<string, readonly [string, RegExp]>;
export type ModelName = keyof typeof NAMES;
const CATALOG_MS = 10 * 60_000;
const RETRY_MS = 60_000;

export interface ModelChoice {
  readonly providerId: string;
  readonly model: string;
}

function nameOf({ providerId, model }: ModelChoice): ModelName | undefined {
  return Object.hasOwn(NAMES, model) && NAMES[model as ModelName][0] === providerId
    ? (model as ModelName)
    : undefined;
}

function version(name: ModelName, id: string) {
  const match = NAMES[name][1].exec(id);
  return match?.[1]?.split(/[.-]/).map(Number);
}

function newer(a: readonly number[], b: readonly number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return false;
}

// The newest listed id of a family, or null when the list holds none.
export function newest(name: ModelName, ids: readonly string[]): string | null {
  let best: { id: string; version: number[] } | null = null;
  for (const id of ids) {
    const found = version(name, id);
    if (found && (best === null || newer(found, best.version))) best = { id, version: found };
  }
  return best?.id ?? null;
}

// The name a stored exact id was chosen for among these choices: a try or a limit recorded with an
// exact id before names were used still counts for its family.
export function nameFor(choices: readonly ModelChoice[], providerId: string, id: string) {
  return choices.find((choice) => {
    const name = nameOf(choice);
    return (
      choice.providerId === providerId && name !== undefined && version(name, id) !== undefined
    );
  });
}

export interface ModelResolver {
  // The exact id to run for a configured model: a name gives the newest listed id of its family,
  // or null while its provider's list is unknown or holds no such model; an exact id is itself.
  resolve(choice: ModelChoice): string | null;
}

export const exactModels: ModelResolver = {
  resolve: (choice) => (nameOf(choice) === undefined ? choice.model : null),
};

// The last good model list of each provider that a configured name needs.
export class ModelCatalog implements ModelResolver {
  private readonly lists = new Map<string, readonly string[]>();
  private readonly next = new Map<string, number>();
  private readonly failing = new Set<string>();

  constructor(
    private readonly load: (providerId: string) => Promise<readonly string[]>,
    private readonly warn: (message: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  async refresh(choices: readonly ModelChoice[]) {
    const providers = new Set(
      choices.filter((choice) => nameOf(choice) !== undefined).map((c) => c.providerId),
    );
    for (const providerId of providers) {
      if ((this.next.get(providerId) ?? 0) > this.now()) continue;
      try {
        this.lists.set(providerId, await this.load(providerId));
        this.next.set(providerId, this.now() + CATALOG_MS);
        this.failing.delete(providerId);
      } catch (error) {
        this.next.set(providerId, this.now() + RETRY_MS);
        if (!this.failing.has(providerId))
          this.warn(`model list of ${providerId}: ${String(error).slice(0, 300)}`);
        this.failing.add(providerId);
      }
    }
  }

  resolve(choice: ModelChoice): string | null {
    const name = nameOf(choice);
    if (name === undefined) return choice.model;
    const list = this.lists.get(choice.providerId);
    return list === undefined ? null : newest(name, list);
  }
}
