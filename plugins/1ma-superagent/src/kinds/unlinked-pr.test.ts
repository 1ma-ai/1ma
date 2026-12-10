import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { PrStore } from "../pr-store.js";
import { QuestionStore } from "../questions.js";
import { repoPolicy } from "../repos.js";
import { MIGRATIONS } from "../schema.js";
import { Store } from "../store.js";
import { threadSummary } from "../test-helpers.js";
import { FRESH_MS, UNLINKED_GRACE_MS, askAboutUnlinked, unlinkedKind } from "./unlinked-pr.js";

const policy = repoPolicy([{ repo: "example/app", accounts: { mac: ["mac-bot"], linux: [] } }], []);

function setup(author = "mac-bot", hint: string | null = "mac:thr_a") {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const prStore = new PrStore(db);
  const questions = new QuestionStore(db);
  const store = new Store(db);
  const seeChats = (threadIds: string[], observedAt: number) =>
    store.applySnapshot(
      "mac",
      {
        threads: threadIds.map((threadId) => threadSummary({ threadId, environmentId: "env_x" })),
        environments: [{ environmentId: "env_x", projectId: "proj_app", branch: "feature/x" }],
        projects: [{ projectId: "proj_app", gitRemoteUrl: "https://github.com/example/app.git" }],
      },
      { observedAt, completeness: "complete" },
      null,
    );
  seeChats(["thr_a", "thr_b"], 1_000);
  const recordPull = (state: "open" | "closed", at: number) =>
    prStore.record(
      {
        repo: "example/app",
        number: 7,
        state,
        author,
        headRepo: "example/app",
        headRef: "feature/x",
        headSha: "abc",
        draft: false,
        baseRef: "main",
        createdAt: 0,
        updatedAt: 1,
      },
      { kind: "none", problem: null },
      hint,
      at,
    );
  const kinds = new Map([["unlinked_pr", unlinkedKind(prStore, store)]]);
  const openCard = async () => {
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    const [question] = questions.waiting();
    if (question === undefined) throw new Error("no question");
    questions.markOpen(question.id, "thr_bot", "t", 2_000);
    return question.id;
  };
  prStore.record(
    {
      repo: "example/app",
      number: 7,
      state: "open",
      author,
      headRepo: "example/app",
      headRef: "feature/x",
      headSha: "abc",
      draft: false,
      baseRef: "main",
      createdAt: 0,
      updatedAt: 1,
    },
    { kind: "none", problem: null },
    hint,
    1_000,
  );
  return { prStore, questions, seeChats, recordPull, kinds, openCard };
}

describe("unlinked PR questions", async () => {
  it("keeps a PR without a candidate unlinked without asking", async () => {
    const { prStore, questions } = setup("mac-bot", null);
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    expect(questions.waiting()).toEqual([]);
    expect(prStore.get("example/app", 7)?.deliveryThreadId).toBeNull();
  });

  it("retires an open card from the previous version with only a leave option", async () => {
    const { prStore, questions, kinds } = setup();
    const at = 1_000 + UNLINKED_GRACE_MS;
    const id = questions.ask(
      {
        key: "unlinked_pr:example/app#7:1000",
        kind: "unlinked_pr",
        subject: "example/app#7",
        expectedVersion: "abc|open|none|:|",
        priority: 10,
        card: {
          title: "PR without a claim: example/app#7",
          observed: "",
          affected: "",
          recommendation: "",
          options: [{ id: "leave", label: "Leave unlinked", recommended: true }],
        },
      },
      at,
    );
    if (id === null) throw new Error("no question");
    questions.markOpen(id, "thr_bot", "old", at);
    await askAboutUnlinked(prStore, questions, policy, at);
    expect(questions.cardState(id, "old")).toMatchObject({ open: false, outdated: "stale" });
    expect(questions.answer(id, "old", "leave", kinds, at)).toBe("stale");
    expect(questions.waiting()[0]?.card.options.map((option) => option.id)).toEqual([
      "link0",
      "leave",
    ]);
  });

  it("asks only after the grace period, recommends the one chat on the PR's branch first", async () => {
    const { prStore, questions } = setup();
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS - 1);
    expect(questions.waiting()).toEqual([]);
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    const [question] = questions.waiting();
    expect(question?.card.options[0]).toMatchObject({ id: "link0", recommended: true });
    expect(question?.card.options.filter((option) => option.recommended)).toHaveLength(1);
  });

  it("asks once over several passes of an unchanged unlinked PR, and not again after the owner dismissed its card", async () => {
    const { prStore, questions } = setup();
    const at = 1_000 + UNLINKED_GRACE_MS;
    await askAboutUnlinked(prStore, questions, policy, at);
    await askAboutUnlinked(prStore, questions, policy, at + 60_000);
    await askAboutUnlinked(prStore, questions, policy, at + 120_000);
    const asked = questions.waiting();
    expect(asked).toHaveLength(1);
    const id = asked[0]?.id ?? "";
    expect(questions.markOpen(id, "thr_bot", "t", at + 121_000)).toBe(true);
    questions.closeAs(id, "t", "dismissed");
    await askAboutUnlinked(prStore, questions, policy, at + 180_000);
    expect(questions.waiting()).toEqual([]);
  });

  it("asks again about a PR that closed and opened again after its card was canceled", async () => {
    const { prStore, questions, recordPull } = setup();
    const at = 1_000 + UNLINKED_GRACE_MS;
    await askAboutUnlinked(prStore, questions, policy, at);
    const [first] = questions.waiting();
    recordPull("closed", at + 1_000);
    await askAboutUnlinked(prStore, questions, policy, at + 1_000);
    expect(questions.waiting()).toEqual([]);
    recordPull("open", at + 2_000);
    await askAboutUnlinked(prStore, questions, policy, at + 2_000);
    const again = questions.waiting();
    expect(again).toHaveLength(1);
    expect(again[0]?.id).not.toBe(first?.id);
  });

  it("asks again about a PR that lost its link after the owner closed the card of an earlier spell", async () => {
    const { prStore, questions } = setup();
    const at = 1_000 + UNLINKED_GRACE_MS;
    await askAboutUnlinked(prStore, questions, policy, at);
    const id = questions.waiting()[0]?.id ?? "";
    questions.markOpen(id, "thr_bot", "t", at);
    questions.closeAs(id, "t", "dismissed");
    const pull = {
      repo: "example/app",
      number: 7,
      state: "open" as const,
      author: "mac-bot",
      headRepo: "example/app",
      headRef: "feature/x",
      headSha: "abc",
      draft: false,
      baseRef: "main",
      createdAt: 0,
      updatedAt: 1,
    };
    prStore.record(pull, { kind: "claim", serverId: "mac", threadId: "thr_a" }, null, at + 1_000);
    await askAboutUnlinked(prStore, questions, policy, at + 1_000);
    prStore.record(pull, { kind: "none", problem: null }, "mac:thr_a", at + 2_000);
    await askAboutUnlinked(prStore, questions, policy, at + 2_000 + UNLINKED_GRACE_MS);
    await askAboutUnlinked(prStore, questions, policy, at + 3_000 + UNLINKED_GRACE_MS);
    expect(questions.waiting()).toHaveLength(1);
  });

  it("does not ask about a PR by someone else's account", async () => {
    const { prStore, questions } = setup("stranger");
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    expect(questions.waiting()).toEqual([]);
  });

  it("links the PR by hand when the owner picks the chat", async () => {
    const { prStore, questions, kinds } = setup();
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    const [question] = questions.waiting();
    if (question === undefined) throw new Error("no question");
    questions.markOpen(question.id, "thr_bot", "t", 2_000);
    const outcome = questions.answer(question.id, "t", "link0", kinds, 2_000);
    expect(outcome).toBe("applied");
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: "manual",
      deliveryServerId: "mac",
      deliveryThreadId: "thr_a",
    });
    await askAboutUnlinked(prStore, questions, policy, 3_000 + UNLINKED_GRACE_MS);
    expect(questions.waiting()).toEqual([]);
  });

  it("recommends leaving the PR unlinked when several threads share its branch", async () => {
    const { prStore, questions } = setup("mac-bot", "mac:thr_a,mac:thr_b");
    await askAboutUnlinked(prStore, questions, policy, 1_000 + UNLINKED_GRACE_MS);
    expect(questions.waiting()[0]?.card.recommendation).toContain("more than one task");
    expect(questions.waiting()[0]?.card.options[0]).toMatchObject({
      id: "leave",
      recommended: true,
    });
  });

  it("does not link a PR that closed while its card was open", async () => {
    const { prStore, questions, recordPull, kinds, openCard } = setup();
    const id = await openCard();
    recordPull("closed", 1_500);
    expect(questions.answer(id, "t", "link0", kinds, 2_000)).toBe("stale");
    expect(prStore.get("example/app", 7)?.linkKind).toBeNull();
  });

  it("does not link a PR that two tasks claimed while its card was open", async () => {
    const { prStore, questions, kinds, openCard } = setup();
    const id = await openCard();
    prStore.record(
      {
        repo: "example/app",
        number: 7,
        state: "open",
        author: "mac-bot",
        headRepo: "example/app",
        headRef: "feature/x",
        headSha: "abc",
        draft: false,
        baseRef: "main",
        createdAt: 0,
        updatedAt: 1,
      },
      { kind: "none", problem: "claimed by 2 chats", claimants: "mac:thr_a,mac:thr_b" },
      "mac:thr_a",
      1_500,
    );
    expect(questions.answer(id, "t", "link0", kinds, 2_000)).toBe("stale");
    expect(prStore.get("example/app", 7)).toMatchObject({
      linkKind: null,
      conflictChat: "mac:thr_a,mac:thr_b",
    });
  });

  it("does not link to a chat archived while the card was open", async () => {
    const { prStore, questions, seeChats, kinds, openCard } = setup();
    const id = await openCard();
    seeChats(["thr_b"], 1_500);
    expect(questions.answer(id, "t", "link0", kinds, 2_000)).toBe("stale");
    expect(prStore.get("example/app", 7)?.linkKind).toBeNull();
  });

  it("does not link when the PR or the chat was not observed recently", async () => {
    const { prStore, questions, kinds, openCard } = setup();
    const id = await openCard();
    expect(questions.answer(id, "t", "link0", kinds, 1_000 + FRESH_MS + 1)).toBe("stale");
    expect(prStore.get("example/app", 7)?.linkKind).toBeNull();
  });
});
