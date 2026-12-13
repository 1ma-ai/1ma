import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HANDOFF_FOLDER, keyTools, parseHandoff, type KeyHost } from "./integration-keys.js";

const ROOT = "/storage/thr_a";
const TOKEN = "123456:secret-token-value";

function setup(options: { owner?: boolean; threadProject?: string; botProject?: string | null }) {
  const files = new Map<string, string>([[`${ROOT}/notes.env`, "OTHER=keep\n"]]);
  const variables = new Map<string, { note: string | null; value: string }>([
    ["UNRELATED", { note: "set by hand", value: "keep" }],
  ]);
  const said: string[] = [];
  const state = {
    owner: options.owner ?? true,
    threadProject: options.threadProject ?? "proj_a",
    botProject: options.botProject === undefined ? "proj_a" : options.botProject,
    bot: "bot_a",
    failOn: null as string | null,
  };
  const host: KeyHost = {
    botOfThread: () => state.bot,
    botName: () => "Notifier",
    botProject: () => state.botProject,
    threadProject: async () => state.threadProject,
    storage: async () => ({ hostId: "host_1", root: ROOT }),
    joinPath: (root, relative) => `${root}/${relative}`,
    mayStore: async () => state.owner,
    readFile: async ({ path }) => files.get(path) ?? null,
    removeFile: async ({ path, recursive }) => {
      for (const name of files.keys())
        if (name === path || (recursive === true && name.startsWith(`${path}/`)))
          files.delete(name);
    },
    listVariables: async () =>
      [...variables].map(([name, { note }]) => ({ name, note, secret: true, value: null })),
    setVariable: async (_projectId, name, note, value) => {
      if (name === state.failOn) throw new Error("bb refused");
      variables.set(name, { note, value });
    },
    removeVariable: async (_projectId, name) => {
      variables.delete(name);
    },
  };
  const tools = keyTools(host);
  const ctx = { threadId: "thr_a" };
  const call = async (name: string, input: unknown = {}) => {
    const tool = tools.find((each) => each.name === name)!;
    const parsed = tool.parameters.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.message);
    const answer = await tool.execute(parsed.data, ctx);
    said.push(answer);
    return JSON.parse(answer) as Record<string, unknown>;
  };
  const fillForm = (file: string, content: string) => files.set(file, content);
  return { files, variables, state, call, fillForm, said };
}

const handoffFiles = (files: Map<string, string>) =>
  [...files.keys()].filter((path) => path.startsWith(`${ROOT}/${HANDOFF_FOLDER}/`));

describe("integration keys", () => {
  it("store a key from the form in the coworker's project and remove the file", async () => {
    const { files, variables, call, fillForm, said } = setup({});
    const { file } = (await call("coworker_key_prepare", {
      names: ["KEY_TELEGRAM_BOT_TOKEN"],
    })) as {
      file: string;
    };
    expect(file.startsWith(`${ROOT}/${HANDOFF_FOLDER}/`)).toBe(true);
    fillForm(file, `KEY_TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    const stored = await call("coworker_key_store");
    expect(stored).toMatchObject({ added: ["KEY_TELEGRAM_BOT_TOKEN"], replaced: [] });
    expect(variables.get("KEY_TELEGRAM_BOT_TOKEN")).toEqual({
      note: "Integration key saved by coworker Notifier (bot_a)",
      value: TOKEN,
    });
    expect(files.has(file)).toBe(false);
    expect(said.join("\n")).not.toContain(TOKEN);
    expect(await call("coworker_keys")).toEqual({
      keys: [{ name: "KEY_TELEGRAM_BOT_TOKEN", note: expect.any(String) }],
    });
  });

  it("refuse outside an owner-written turn and store nothing", async () => {
    const { variables, state, call, fillForm } = setup({});
    const { file } = (await call("coworker_key_prepare", { names: ["KEY_A"] })) as { file: string };
    fillForm(file, "KEY_A='x'\n");
    state.owner = false;
    await expect(call("coworker_key_store")).rejects.toThrow(/Only the owner/u);
    await expect(call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /Only the owner/u,
    );
    await expect(call("coworker_key_remove", { name: "UNRELATED_X" })).rejects.toThrow();
    expect(variables.has("KEY_A")).toBe(false);
  });

  it("refuse a task outside the coworker's project, before and after prepare", async () => {
    const elsewhere = setup({ threadProject: "proj_b" });
    await expect(elsewhere.call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /another project/u,
    );
    await expect(elsewhere.call("coworker_keys")).rejects.toThrow(/another project/u);

    const moved = setup({});
    const { file } = (await moved.call("coworker_key_prepare", { names: ["KEY_A"] })) as {
      file: string;
    };
    moved.fillForm(file, "KEY_A='x'\n");
    moved.state.threadProject = "proj_b";
    await expect(moved.call("coworker_key_store")).rejects.toThrow(/another project/u);
    expect(moved.variables.has("KEY_A")).toBe(false);
    expect(moved.files.has(file)).toBe(false);
    expect(moved.files.get(`${ROOT}/notes.env`)).toBe("OTHER=keep\n");
    expect(moved.variables.get("UNRELATED")?.value).toBe("keep");

    const unset = setup({ botProject: null });
    await expect(unset.call("coworker_key_prepare", { names: ["KEY_A"] })).rejects.toThrow(
      /no project/u,
    );
  });

  it("refuse names without the prefix, lowercase, too long or twice, before any write", async () => {
    const { variables, call } = setup({});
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
      const { files, variables, call, fillForm } = setup({});
      const { file } = (await call("coworker_key_prepare", { names: ["KEY_A", "KEY_B"] })) as {
        file: string;
      };
      fillForm(file, content);
      await expect(call("coworker_key_store")).rejects.toThrow(/exactly the keys/u);
      expect([...variables.keys()]).toEqual(["UNRELATED"]);
      expect(files.has(file)).toBe(false);
      expect(files.get(`${ROOT}/notes.env`)).toBe("OTHER=keep\n");
    }
  });

  it("clean an interrupted handoff on the next prepare and refuse store without one", async () => {
    const { files, call, fillForm } = setup({});
    await expect(call("coworker_key_store")).rejects.toThrow(/coworker_key_prepare first/u);
    const first = (await call("coworker_key_prepare", { names: ["KEY_A"] })) as { file: string };
    fillForm(first.file, "KEY_A='left over'\n");
    const second = (await call("coworker_key_prepare", { names: ["KEY_B"] })) as { file: string };
    expect(second.file).not.toBe(first.file);
    expect(handoffFiles(files)).toEqual([]);
    expect(files.get(`${ROOT}/notes.env`)).toBe("OTHER=keep\n");
    await expect(call("coworker_key_store")).rejects.toThrow(/not written the file/u);
  });

  it("report a half-done store by name and remove the file", async () => {
    const { files, variables, state, call, fillForm } = setup({});
    variables.set("KEY_A", { note: null, value: "old" });
    const { file } = (await call("coworker_key_prepare", { names: ["KEY_A", "KEY_B"] })) as {
      file: string;
    };
    fillForm(file, "KEY_A='new'\nKEY_B='y'\n");
    state.failOn = "KEY_B";
    await expect(call("coworker_key_store")).rejects.toThrow(/Saved KEY_A; KEY_B failed/u);
    expect(files.has(file)).toBe(false);
  });

  it("list and remove only KEY_ variables", async () => {
    const { variables, call } = setup({});
    variables.set("KEY_A", { note: "n", value: "v" });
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
