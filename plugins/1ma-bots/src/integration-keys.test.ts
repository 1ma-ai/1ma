import { readFileSync } from "node:fs";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  HANDOFF_FOLDER,
  handoffStore,
  keyTools,
  parseHandoff,
  type KeyHost,
} from "./integration-keys.js";
import { MIGRATIONS } from "./store.js";

const ROOT = "/storage/thr_a";
const TOKEN = "123456:secret-token-value";
const MARKER = "value-marker-9f2c";

function database() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  return db;
}

function setup(
  options: {
    owner?: boolean;
    threadProject?: string;
    botProject?: string | null;
    db?: Database.Database;
    files?: Map<string, string>;
  } = {},
) {
  const files =
    options.files ??
    new Map<string, string>([
      [`${ROOT}/notes.env`, "OTHER=keep\n"],
      [`${ROOT}/${HANDOFF_FOLDER}/notes.env`, "MINE=keep\n"],
    ]);
  const variables = new Map<string, { note: string | null; value: string; projectId: string }>([
    ["UNRELATED", { note: "set by hand", value: "keep", projectId: "proj_a" }],
  ]);
  const said: string[] = [];
  const state = {
    owner: options.owner ?? true,
    threadProject: options.threadProject ?? "proj_a",
    botProject: options.botProject === undefined ? "proj_a" : options.botProject,
    bot: "bot_a" as string | null,
    failOn: null as string | null,
    readFails: false,
    readGate: null as Promise<void> | null,
    writes: 0,
  };
  const host: KeyHost = {
    botOfThread: () => {
      if (state.bot === null) throw new Error("This task does not belong to a coworker.");
      return state.bot;
    },
    botName: () => "Notifier",
    botProject: () => state.botProject,
    threadProject: async () => state.threadProject,
    storage: async () => ({ hostId: "host_1", root: ROOT }),
    joinPath: (root, relative) => `${root}/${relative}`,
    mayStore: async () => state.owner,
    readFile: async ({ path }) => {
      const held = state.readGate;
      state.readGate = null;
      if (held !== null) await held;
      if (state.readFails) throw new Error(`cannot read ${files.get(path) ?? ""}`);
      return files.get(path) ?? null;
    },
    removeFile: async ({ path }) => {
      files.delete(path);
    },
    listVariables: async (projectId) =>
      [...variables]
        .filter(([, variable]) => variable.projectId === projectId)
        .map(([name, { note }]) => ({ name, note, secret: true, value: null })),
    setVariable: async (projectId, name, note, value) => {
      if (name === state.failOn) throw new Error(`bb refused ${value} ${MARKER}`);
      state.writes += 1;
      variables.set(name, { note, value, projectId });
    },
    removeVariable: async (projectId, name) => {
      if (variables.get(name)?.projectId === projectId) variables.delete(name);
    },
  };
  const db = options.db ?? database();
  const tools = keyTools(host, handoffStore(db));
  const ctx = { threadId: "thr_a" };
  const call = async (name: string, input: unknown = {}) => {
    const tool = tools.find((each) => each.name === name)!;
    const parsed = tool.parameters.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.message);
    try {
      const answer = await tool.execute(parsed.data, ctx);
      said.push(answer);
      return JSON.parse(answer) as Record<string, unknown>;
    } catch (error) {
      said.push(String(error));
      throw error;
    }
  };
  const prepare = async (names: string[]) =>
    ((await call("coworker_key_prepare", { names })) as { file: string }).file;
  const fillForm = (file: string, content: string) => files.set(file, content);
  return { db, files, variables, state, call, prepare, fillForm, said };
}

const handoffFiles = (files: Map<string, string>) =>
  [...files.keys()].filter((path) => /\/[0-9a-f]{24}\.env$/u.test(path));

const UNRELATED_FILES = {
  [`${ROOT}/notes.env`]: "OTHER=keep\n",
  [`${ROOT}/${HANDOFF_FOLDER}/notes.env`]: "MINE=keep\n",
};

function gate() {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

describe("integration keys", () => {
  it("store a key from the form in the coworker's project and remove the file", async () => {
    const { files, variables, call, prepare, fillForm, said } = setup();
    const file = await prepare(["KEY_TELEGRAM_BOT_TOKEN"]);
    expect(file.startsWith(`${ROOT}/${HANDOFF_FOLDER}/`)).toBe(true);
    fillForm(file, `KEY_TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    const stored = await call("coworker_key_store");
    expect(stored).toMatchObject({ added: ["KEY_TELEGRAM_BOT_TOKEN"], replaced: [] });
    expect(variables.get("KEY_TELEGRAM_BOT_TOKEN")).toEqual({
      note: "Integration key saved by coworker Notifier (bot_a)",
      value: TOKEN,
      projectId: "proj_a",
    });
    expect(files.has(file)).toBe(false);
    expect(said.join("\n")).not.toContain(TOKEN);
    expect(await call("coworker_keys")).toEqual({
      keys: [{ name: "KEY_TELEGRAM_BOT_TOKEN", note: expect.any(String) }],
    });
  });

  it("refuse outside an owner-written turn, remove the file and store nothing", async () => {
    const { files, variables, state, call, prepare, fillForm } = setup();
    variables.set("KEY_KEEP", { note: null, value: "v", projectId: "proj_a" });
    const file = await prepare(["KEY_A"]);
    fillForm(file, "KEY_A='x'\n");
    state.owner = false;
    await expect(call("coworker_key_store")).rejects.toThrow(/Only the owner/u);
    expect(files.has(file)).toBe(false);
    await expect(call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /Only the owner/u,
    );
    await expect(call("coworker_key_remove", { name: "KEY_KEEP" })).rejects.toThrow(
      /Only the owner/u,
    );
    state.owner = true;
    fillForm(file, "KEY_A='x'\n");
    await expect(call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    expect(state.writes).toBe(0);
    expect(variables.has("KEY_A")).toBe(false);
    expect(variables.has("KEY_KEEP")).toBe(true);
  });

  it("refuse outside a coworker's task and remove a handoff left there", async () => {
    const { files, state, call, prepare, fillForm } = setup();
    const file = await prepare(["KEY_A"]);
    fillForm(file, "KEY_A='x'\n");
    state.bot = null;
    await expect(call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /does not belong to a coworker/u,
    );
    await expect(call("coworker_key_store")).rejects.toThrow(/does not belong to a coworker/u);
    expect(files.has(file)).toBe(false);
    await expect(call("coworker_key_store")).rejects.toThrow(/does not belong to a coworker/u);
    expect(state.writes).toBe(0);
  });

  it("remove the file when it cannot be read, and refuse it again", async () => {
    const { files, state, call, prepare, fillForm, said } = setup();
    const file = await prepare(["KEY_A"]);
    fillForm(file, `KEY_A='${TOKEN}'\n`);
    state.readFails = true;
    await expect(call("coworker_key_store")).rejects.toThrow(/could not read the file/u);
    expect(files.has(file)).toBe(false);
    expect(said.join("\n")).not.toContain(TOKEN);
    state.readFails = false;
    await expect(call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    expect(state.writes).toBe(0);
  });

  it("take a handoff once when two stores overlap", async () => {
    const { state, call, prepare, fillForm } = setup();
    const file = await prepare(["KEY_A"]);
    fillForm(file, "KEY_A='x'\n");
    const held = gate();
    state.readGate = held.promise;
    const first = call("coworker_key_store");
    await expect(call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    held.open();
    await expect(first).resolves.toMatchObject({ added: ["KEY_A"] });
    expect(state.writes).toBe(1);
  });

  it("leave a Telegram form alone: no variable, and the form stays for Telegram", async () => {
    const { db, files, variables, state, call } = setup();
    const file = { hostId: "host_1", path: `${ROOT}/telegram/form.env` };
    files.set(file.path, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    handoffStore(db).replace("thr_a", {
      purpose: "telegram",
      botId: "bot_a",
      projectId: "",
      names: ["TELEGRAM_BOT_TOKEN"],
      file,
    });
    await expect(call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    await expect(call("coworker_keys")).resolves.toMatchObject({});
    expect(state.writes).toBe(0);
    expect([...variables.keys()]).toEqual(["UNRELATED"]);
    expect(files.has(file.path)).toBe(true);
    expect(handoffStore(db).take("thr_a", "telegram")?.file).toEqual(file);
  });

  it("keep a newer handoff when an older store finds its file unwritten", async () => {
    const { files, state, call, prepare, fillForm } = setup();
    await prepare(["KEY_A"]);
    const held = gate();
    state.readGate = held.promise;
    const older = call("coworker_key_store");
    await Promise.resolve();
    const newer = await prepare(["KEY_B"]);
    held.open();
    await expect(older).rejects.toThrow(/not written the file/u);
    fillForm(newer, "KEY_B='y'\n");
    await expect(call("coworker_key_store")).resolves.toMatchObject({ added: ["KEY_B"] });
    expect(handoffFiles(files)).toEqual([]);
  });

  it("refuse a task outside the coworker's project, before and after prepare", async () => {
    const elsewhere = setup({ threadProject: "proj_b" });
    await expect(elsewhere.call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /another project/u,
    );
    await expect(elsewhere.call("coworker_keys")).rejects.toThrow(/another project/u);

    const moved = setup();
    const file = await moved.prepare(["KEY_A"]);
    moved.fillForm(file, "KEY_A='x'\n");
    moved.state.threadProject = "proj_b";
    await expect(moved.call("coworker_key_store")).rejects.toThrow(/another project/u);
    expect(moved.variables.has("KEY_A")).toBe(false);
    expect(moved.files.has(file)).toBe(false);
    for (const [path, content] of Object.entries(UNRELATED_FILES))
      expect(moved.files.get(path)).toBe(content);
    expect(moved.variables.get("UNRELATED")?.value).toBe("keep");

    const unset = setup({ botProject: null });
    await expect(unset.call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /no project/u,
    );
  });

  it("refuse list and remove while a handoff from another project is open", async () => {
    const { variables, state, call, prepare } = setup();
    variables.set("KEY_B_SIDE", { note: null, value: "v", projectId: "proj_b" });
    await prepare(["KEY_A"]);
    state.threadProject = "proj_b";
    state.botProject = "proj_b";
    await expect(call("coworker_keys")).rejects.toThrow(/another project/u);
    await expect(call("coworker_key_remove", { name: "KEY_B_SIDE" })).rejects.toThrow(
      /another project/u,
    );
    expect(variables.has("KEY_B_SIDE")).toBe(true);
  });

  it("refuse names without the prefix, lowercase, too long or twice, before any write", async () => {
    const { variables, call } = setup();
    for (const names of [
      ["KEY_OK", "BASH_ENV"],
      ["KEY_OK", "PYTHONPATH"],
      ["KEY_OK", "HTTPS_PROXY"],
      ["KEY_OK", "KEY_lower"],
      ["KEY_OK", `KEY_${"A".repeat(125)}`],
      ["KEY_OK", "KEY_OK"],
      ["KEY_"],
    ])
      await expect(call("coworker_key_prepare", { names })).rejects.toThrow();
    expect(variables.size).toBe(1);
  });

  it("refuse a file with a stale, extra, missing or odd line whole, and remove it", async () => {
    for (const content of [
      "KEY_A='x'\nKEY_OLD='stale'\n",
      "KEY_A='x'\n",
      "KEY_A='x'\nKEY_B='y'\nKEY_A='z'\n",
      "KEY_A='x'\n# comment\nKEY_B='y'\n",
      "export KEY_A='x'\nKEY_B='y'\n",
    ]) {
      const { files, variables, call, prepare, fillForm } = setup();
      const file = await prepare(["KEY_A", "KEY_B"]);
      fillForm(file, content);
      await expect(call("coworker_key_store")).rejects.toThrow(/exactly the keys/u);
      expect([...variables.keys()]).toEqual(["UNRELATED"]);
      expect(files.has(file)).toBe(false);
      for (const [path, written] of Object.entries(UNRELATED_FILES))
        expect(files.get(path)).toBe(written);
    }
  });

  it("clean an interrupted handoff on the next prepare, also after a restart, and nothing else", async () => {
    const first = setup();
    await expect(first.call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    const left = await first.prepare(["KEY_A"]);
    first.fillForm(left, "KEY_A='left over'\n");

    const restarted = setup({ db: first.db, files: first.files });
    const next = await restarted.prepare(["KEY_B"]);
    expect(next).not.toBe(left);
    expect(handoffFiles(first.files)).toEqual([]);
    for (const [path, content] of Object.entries(UNRELATED_FILES))
      expect(first.files.get(path)).toBe(content);
    await expect(restarted.call("coworker_key_store")).rejects.toThrow(/not written the file/u);
    restarted.fillForm(next, "KEY_B='y'\n");
    await expect(restarted.call("coworker_key_store")).resolves.toMatchObject({ added: ["KEY_B"] });
  });

  it("report a half-done store by name only and remove the file", async () => {
    const { files, variables, state, call, prepare, fillForm, said } = setup();
    variables.set("KEY_A", { note: null, value: "old", projectId: "proj_a" });
    const file = await prepare(["KEY_A", "KEY_B"]);
    fillForm(file, "KEY_A='new'\nKEY_B='y'\n");
    state.failOn = "KEY_B";
    await expect(call("coworker_key_store")).rejects.toThrow(
      /Saved KEY_A; 1ma refused to save KEY_B/u,
    );
    expect(files.has(file)).toBe(false);
    expect(said.join("\n")).not.toContain(MARKER);
  });

  it("list and remove only KEY_ variables", async () => {
    const { variables, call } = setup();
    variables.set("KEY_A", { note: "n", value: "v", projectId: "proj_a" });
    expect(await call("coworker_keys")).toEqual({ keys: [{ name: "KEY_A", note: "n" }] });
    await expect(call("coworker_key_remove", { name: "UNRELATED" })).rejects.toThrow();
    await expect(call("coworker_key_remove", { name: "KEY_MISSING" })).rejects.toThrow(/no key/u);
    expect(await call("coworker_key_remove", { name: "KEY_A" })).toEqual({ removed: "KEY_A" });
    expect([...variables.keys()]).toEqual(["UNRELATED"]);
  });
});

describe("parseHandoff", () => {
  it("reads the three ways the secure form writes a value", () => {
    const parsed = parseHandoff(`KEY_A='plain'\nKEY_B="it's"\nKEY_C=a'b"c\n`, [
      "KEY_A",
      "KEY_B",
      "KEY_C",
    ]);
    expect(parsed.ok && Object.fromEntries(parsed.values)).toEqual({
      KEY_A: "plain",
      KEY_B: "it's",
      KEY_C: `a'b"c`,
    });
  });
});

describe("the coworker-integrations skill", () => {
  const skill = readFileSync(
    new URL("../skills/coworker-integrations/SKILL.md", import.meta.url),
    "utf8",
  );

  it("sends keys through the tools and the secure form, never through chat", () => {
    for (const named of ["coworker_key_prepare", "1ma secret request", "coworker_key_store"])
      expect(skill).toContain(named);
    expect(skill).toContain("Never ask for a key in chat");
  });

  it("never offers an unsigned routine to a sender with its own signature", () => {
    expect(skill).toMatch(/signs events its own way[^]*never connect it as unsigned/u);
  });
});
