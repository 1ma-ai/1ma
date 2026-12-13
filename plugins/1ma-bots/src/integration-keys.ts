import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { agentText } from "../strings.js";
import { BotsError } from "./errors.js";

export const KEY_TOOLS = [
  "coworker_key_prepare",
  "coworker_key_store",
  "coworker_keys",
  "coworker_key_remove",
] as const;

// Keys live as the project's machine environment variables, which every task
// of the project gets. The prefix keeps them away from names that change how
// programs start or connect (PATH, BASH_ENV, PYTHONPATH, HTTPS_PROXY, BB_*);
// 128 characters is bb's own limit for a variable name.
const KEY_NAME = /^KEY_[A-Z0-9_]+$/u;
const KEY_NAME_MAX = 128;
const KEYS_PER_REQUEST_MAX = 10;
export const HANDOFF_FOLDER = "integration-keys";

// The open handoff of each task: where the form writes, never a value. It
// survives a restart, so the next prepare or store still finds and removes
// exactly that file and nothing else in the task's storage.
export const KEY_HANDOFF_TABLE = `CREATE TABLE key_handoffs (
  thread_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  names TEXT NOT NULL,
  host_id TEXT NOT NULL,
  path TEXT NOT NULL
)`;
// A form is for one consumer: keys for the project, or a Telegram bot token for
// the plugin. Each takes only its own, so a token never becomes a variable.
export const HANDOFF_PURPOSE_COLUMN =
  "ALTER TABLE key_handoffs ADD COLUMN purpose TEXT NOT NULL DEFAULT 'key'";
// Deleting a coworker takes its unfinished forms with it.
export const KEY_HANDOFF_BOT_INDEX = "CREATE INDEX key_handoffs_bot ON key_handoffs (bot_id)";
export type HandoffPurpose = "key" | "telegram";

const keyName = z
  .string()
  .max(KEY_NAME_MAX, agentText.keys.badName)
  .regex(KEY_NAME, agentText.keys.badName)
  .describe(agentText.keys.nameField);

export interface HostFile {
  hostId: string;
  path: string;
}

export interface KeyHost {
  // Throws when the task is not a coworker's.
  botOfThread(threadId: string): string;
  botName(botId: string): string;
  // The project the coworker's New tasks start in, or null when none is chosen.
  botProject(botId: string): string | null;
  threadProject(threadId: string): Promise<string | null>;
  storage(threadId: string): Promise<{ hostId: string; root: string }>;
  joinPath(root: string, relative: string): string;
  // A turn the owner opened by writing in a task no routine started.
  mayStore(threadId: string): Promise<boolean>;
  // null when the file is not there.
  readFile(file: HostFile): Promise<string | null>;
  removeFile(file: HostFile): Promise<void>;
  listVariables(projectId: string): Promise<{ name: string; note: string | null }[]>;
  setVariable(projectId: string, name: string, note: string, value: string): Promise<void>;
  removeVariable(projectId: string, name: string): Promise<void>;
}

export interface Handoff {
  purpose: HandoffPurpose;
  botId: string;
  projectId: string;
  names: readonly string[];
  file: HostFile;
}

// Synchronous, so taking a handoff is atomic between overlapping calls.
export interface HandoffStore {
  // Records the task's new handoff and returns the one it replaces.
  replace(threadId: string, handoff: Handoff): Handoff | null;
  // Only a handoff of this purpose; another one stays where it is.
  take(threadId: string, purpose: HandoffPurpose): Handoff | null;
  // Puts a taken handoff back unless a newer one was recorded meanwhile.
  putBack(threadId: string, handoff: Handoff): void;
  peek(threadId: string): Handoff | null;
  // Every open handoff of a deleted coworker, removed from the table.
  takeAllOf(botId: string): Handoff[];
}

interface HandoffRow {
  purpose: HandoffPurpose;
  bot_id: string;
  project_id: string;
  names: string;
  host_id: string;
  path: string;
}

const handoffOf = (row: HandoffRow | undefined): Handoff | null =>
  row === undefined
    ? null
    : {
        purpose: row.purpose,
        botId: row.bot_id,
        projectId: row.project_id,
        names: JSON.parse(row.names) as string[],
        file: { hostId: row.host_id, path: row.path },
      };

export function handoffStore(db: Database.Database): HandoffStore {
  const select = db.prepare<[string], HandoffRow>(
    "SELECT purpose, bot_id, project_id, names, host_id, path FROM key_handoffs WHERE thread_id = ?",
  );
  const remove = db.prepare<[string]>("DELETE FROM key_handoffs WHERE thread_id = ?");
  const insert = (verb: string) =>
    db.prepare<[string, string, string, string, string, string, string]>(
      `${verb} INTO key_handoffs (thread_id, purpose, bot_id, project_id, names, host_id, path) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  const upsert = insert("INSERT OR REPLACE");
  const putBack = insert("INSERT OR IGNORE");
  const row = (threadId: string, handoff: Handoff) =>
    [
      threadId,
      handoff.purpose,
      handoff.botId,
      handoff.projectId,
      JSON.stringify(handoff.names),
      handoff.file.hostId,
      handoff.file.path,
    ] as const;
  return {
    replace: db.transaction((threadId: string, handoff: Handoff) => {
      const previous = handoffOf(select.get(threadId));
      upsert.run(...row(threadId, handoff));
      return previous;
    }),
    take: db.transaction((threadId: string, purpose: HandoffPurpose) => {
      const handoff = handoffOf(select.get(threadId));
      if (handoff?.purpose !== purpose) return null;
      remove.run(threadId);
      return handoff;
    }),
    putBack: (threadId, handoff) => {
      putBack.run(...row(threadId, handoff));
    },
    peek: (threadId) => handoffOf(select.get(threadId)),
    takeAllOf: (botId) =>
      db
        .prepare<[string], HandoffRow>(
          "DELETE FROM key_handoffs WHERE bot_id = ? RETURNING purpose, bot_id, project_id, names, host_id, path",
        )
        .all(botId)
        .map((row) => handoffOf(row)!),
  };
}

export interface KeyTool<Schema extends z.ZodType = z.ZodType> {
  name: (typeof KEY_TOOLS)[number];
  description: string;
  parameters: Schema;
  execute(params: z.output<Schema>, ctx: { threadId: string }): Promise<string>;
}

const tool = <Schema extends z.ZodType>(definition: KeyTool<Schema>) =>
  definition as unknown as KeyTool;

// The values bb's secure form writes into a fresh dotenv: NAME='value',
// NAME="value" when the value holds a single quote, or the bare value when it
// holds both quotes. Anything else is not a fresh form file.
const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/u;
function valueOf(written: string): string | null {
  if (written === "") return null;
  const first = written[0];
  const inner = written.slice(1, -1);
  if (written.length >= 2 && first === "'" && written.endsWith("'") && !inner.includes("'"))
    return inner;
  if (written.length >= 2 && first === '"' && written.endsWith('"') && !inner.includes('"'))
    return inner;
  if (written.includes("'") && written.includes('"') && written === written.trim()) return written;
  return null;
}

export function parseHandoff(
  content: string,
  names: readonly string[],
): { ok: true; values: Map<string, string> } | { ok: false } {
  const lines = content.split(/\r?\n/u);
  if (lines.at(-1) === "") lines.pop();
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = ASSIGNMENT.exec(line);
    if (match === null) return { ok: false };
    const [, name, written] = match as unknown as [string, string, string];
    const value = valueOf(written);
    if (value === null || values.has(name) || !names.includes(name)) return { ok: false };
    values.set(name, value);
  }
  return values.size === names.length ? { ok: true, values } : { ok: false };
}

export function keyTools(host: KeyHost, handoffs: HandoffStore): KeyTool[] {
  // The task's actual project, which must be the coworker's own: a task
  // assigned from another project would share a key with the wrong one.
  const projectOf = async (threadId: string, botId: string) => {
    const own = host.botProject(botId);
    if (own === null)
      throw new BotsError("conflict", agentText.keys.noProject(host.botName(botId)));
    const actual = await host.threadProject(threadId);
    if (actual !== own) throw new BotsError("conflict", agentText.keys.otherProject);
    return own;
  };

  // List and remove act only where an open handoff of this task points.
  const settledProjectOf = async (threadId: string, botId: string) => {
    const projectId = await projectOf(threadId, botId);
    const open = handoffs.peek(threadId);
    if (open?.purpose === "key" && open.projectId !== projectId)
      throw new BotsError("conflict", agentText.keys.handoffElsewhere);
    return projectId;
  };

  const ownerTurn = async (threadId: string, action: string) => {
    if (!(await host.mayStore(threadId)))
      throw new BotsError("forbidden", agentText.keys.ownerOnly(action));
  };

  return [
    tool({
      name: "coworker_key_prepare",
      description: agentText.tools.keyPrepare,
      parameters: z.object({
        names: z
          .array(keyName)
          .min(1)
          .max(KEYS_PER_REQUEST_MAX)
          .refine((names) => new Set(names).size === names.length, agentText.keys.duplicate),
      }),
      execute: async ({ names }, ctx) => {
        const botId = host.botOfThread(ctx.threadId);
        await ownerTurn(ctx.threadId, agentText.keys.actions.prepare);
        const projectId = await projectOf(ctx.threadId, botId);
        const { hostId, root } = await host.storage(ctx.threadId);
        const file = {
          hostId,
          path: host.joinPath(root, `${HANDOFF_FOLDER}/${randomBytes(12).toString("hex")}.env`),
        };
        const previous = handoffs.replace(ctx.threadId, {
          purpose: "key",
          botId,
          projectId,
          names,
          file,
        });
        if (previous !== null) await host.removeFile(previous.file);
        return JSON.stringify({ file: file.path, next: agentText.keys.prepared(names, file.path) });
      },
    }),
    tool({
      name: "coworker_key_store",
      description: agentText.tools.keyStore,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const handoff = handoffs.take(ctx.threadId, "key");
        if (handoff === null) {
          host.botOfThread(ctx.threadId);
          await ownerTurn(ctx.threadId, agentText.keys.actions.store);
          throw new BotsError("conflict", agentText.keys.noHandoff);
        }
        const added: string[] = [];
        const replaced: string[] = [];
        let unwritten = false;
        try {
          const botId = host.botOfThread(ctx.threadId);
          await ownerTurn(ctx.threadId, agentText.keys.actions.store);
          const content = await host.readFile(handoff.file).catch((error: unknown) => {
            // A host error may quote what the file holds.
            if (error instanceof BotsError) throw error;
            throw new BotsError("conflict", agentText.keys.unreadable);
          });
          if (content === null) {
            unwritten = true;
            handoffs.putBack(ctx.threadId, handoff);
            throw new BotsError("conflict", agentText.keys.notWritten);
          }
          if (handoff.botId !== botId) throw new BotsError("conflict", agentText.keys.reassigned);
          const projectId = await projectOf(ctx.threadId, botId);
          if (projectId !== handoff.projectId)
            throw new BotsError("conflict", agentText.keys.otherProject);
          const parsed = parseHandoff(content, handoff.names);
          if (!parsed.ok) throw new BotsError("invalid", agentText.keys.notFresh);
          const existing = new Set(
            (await host.listVariables(projectId)).map((variable) => variable.name),
          );
          const note = agentText.keys.note(host.botName(botId), botId);
          for (const name of handoff.names) {
            try {
              await host.setVariable(projectId, name, note, parsed.values.get(name)!);
            } catch {
              // The setter's own text may echo what it was given.
              throw new BotsError(
                "conflict",
                agentText.keys.partlyStored([...added, ...replaced], name),
              );
            }
            (existing.has(name) ? replaced : added).push(name);
          }
        } finally {
          if (!unwritten) await host.removeFile(handoff.file);
        }
        return JSON.stringify({ added, replaced, next: agentText.keys.stored });
      },
    }),
    tool({
      name: "coworker_keys",
      description: agentText.tools.keys,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.botOfThread(ctx.threadId);
        const projectId = await settledProjectOf(ctx.threadId, botId);
        const keys = (await host.listVariables(projectId))
          .filter((variable) => KEY_NAME.test(variable.name))
          .map(({ name, note }) => ({ name, note }));
        return JSON.stringify({ keys });
      },
    }),
    tool({
      name: "coworker_key_remove",
      description: agentText.tools.keyRemove,
      parameters: z.object({ name: keyName }),
      execute: async ({ name }, ctx) => {
        const botId = host.botOfThread(ctx.threadId);
        await ownerTurn(ctx.threadId, agentText.keys.actions.remove);
        const projectId = await settledProjectOf(ctx.threadId, botId);
        const names = new Set((await host.listVariables(projectId)).map((each) => each.name));
        if (!names.has(name)) throw new BotsError("not_found", agentText.keys.noKey(name));
        await host.removeVariable(projectId, name);
        return JSON.stringify({ removed: name });
      },
    }),
  ];
}
