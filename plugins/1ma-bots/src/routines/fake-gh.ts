import type { GhResult, GhRunner } from "./github.js";

// An in-memory GitHub behind a `gh api` runner, for tests.

export interface FakeHook {
  id: number;
  events: string[];
  active: boolean;
  config: { url: string; secret?: string; content_type?: string };
}

export interface FakeDelivery {
  id: number;
  guid: string;
  delivered_at: string;
  status_code: number;
}

export interface GhCall {
  args: string[];
  input: string | null;
  method: string;
  path: string;
}

type Override = (call: GhCall) => Promise<GhResult | undefined> | GhResult | undefined;

const ok = (value: unknown): GhResult => ({
  code: 0,
  stdout: value === undefined ? "" : JSON.stringify(value),
  stderr: "",
});

export const ghRefusal = (status: number, message: string): GhResult => ({
  code: 1,
  stdout: JSON.stringify({ message, status: String(status) }),
  stderr: `gh: ${message} (HTTP ${status})`,
});

export function fakeGh() {
  const repos = new Map<string, { admin: boolean; hooks: Map<number, FakeHook> }>();
  const deliveries = new Map<number, FakeDelivery[][]>();
  const calls: GhCall[] = [];
  const redelivered: number[] = [];
  const overrides: Override[] = [];
  const changed: Array<(hook: FakeHook) => Promise<void> | void> = [];
  let nextId = 100;

  const repoOf = (name: string) => repos.get(name.toLowerCase());

  const answer = async (call: GhCall): Promise<GhResult> => {
    const { method, path } = call;
    const body = call.input === null ? {} : (JSON.parse(call.input) as Partial<FakeHook>);
    const parts = path.split("?")[0]!.split("/").filter(Boolean);
    if (parts[0] !== "repos" || parts.length < 3) return ghRefusal(404, "Not Found");
    const repo = repoOf(`${parts[1]}/${parts[2]}`);
    if (repo === undefined) return ghRefusal(404, "Not Found");
    const rest = parts.slice(3);
    if (rest.length === 0 && method === "GET") return ok({ permissions: { admin: repo.admin } });
    if (!repo.admin) return ghRefusal(404, "Not Found");
    if (rest[0] !== "hooks") return ghRefusal(404, "Not Found");
    if (rest.length === 1 && method === "GET") return ok([[...repo.hooks.values()]]);
    if (rest.length === 1 && method === "POST") {
      const hook: FakeHook = {
        id: nextId++,
        events: body.events ?? ["push"],
        active: body.active ?? true,
        config: body.config!,
      };
      repo.hooks.set(hook.id, hook);
      for (const listener of changed) await listener(hook);
      return ok(hook);
    }
    const hook = repo.hooks.get(Number(rest[1]));
    if (hook === undefined) return ghRefusal(404, "Not Found");
    if (rest.length === 2 && method === "PATCH") {
      Object.assign(hook, {
        events: body.events ?? hook.events,
        active: body.active ?? hook.active,
        config: body.config ?? hook.config,
      });
      for (const listener of changed) await listener(hook);
      return ok(hook);
    }
    if (rest.length === 2 && method === "DELETE") {
      repo.hooks.delete(hook.id);
      return ok(undefined);
    }
    if (rest[2] === "deliveries" && rest.length === 3 && method === "GET")
      return ok(deliveries.get(hook.id) ?? [[]]);
    if (rest[2] === "deliveries" && rest[4] === "attempts" && method === "POST") {
      redelivered.push(Number(rest[3]));
      return ok({});
    }
    return ghRefusal(404, "Not Found");
  };

  const run: GhRunner = async (args, input) => {
    const method = args[args.indexOf("--method") + 1]!;
    const call: GhCall = { args, input, method, path: args.at(-1)! };
    calls.push(call);
    for (const override of overrides.slice()) {
      const result = await override(call);
      if (result !== undefined) return result;
    }
    return answer(call);
  };

  return {
    run,
    calls,
    redelivered,
    repo(name: string, admin = true) {
      repos.set(name.toLowerCase(), { admin, hooks: new Map() });
    },
    hooks: (name: string) => [...(repoOf(name)?.hooks.values() ?? [])],
    addHook(name: string, hook: Omit<FakeHook, "id">) {
      const made = { ...hook, id: nextId++ };
      repoOf(name)!.hooks.set(made.id, made);
      return made;
    },
    removeHook(name: string, id: number) {
      repoOf(name)!.hooks.delete(id);
    },
    deliveries(hookId: number, pages: FakeDelivery[][]) {
      deliveries.set(hookId, pages);
    },
    // Runs before GitHub answers; a result returned replaces GitHub's answer.
    intercept(override: Override) {
      overrides.push(override);
      return () => overrides.splice(overrides.indexOf(override), 1);
    },
    // Called after GitHub created or changed a hook, as GitHub sends its ping.
    onChange(listener: (hook: FakeHook) => Promise<void> | void) {
      changed.push(listener);
    },
  };
}

export type FakeGh = ReturnType<typeof fakeGh>;
