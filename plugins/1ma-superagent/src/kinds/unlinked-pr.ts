import type { CardStrings } from "../../strings.js";
import { claimProblemCode } from "../claims.js";
import type { ReadLanguage } from "../owner-language.js";
import type { PrLinkRow, PrStore } from "../pr-store.js";
import type { Card, QuestionKind, QuestionStore } from "../questions.js";
import { repoFromRemoteUrl } from "../github/names.js";
import type { RepoPolicy } from "../repos.js";
import type { ServerId } from "../observation.js";
import type { Store } from "../store.js";
import { isServerName } from "../server-name.js";

export const UNLINKED_KIND = "unlinked_pr";
export const UNLINKED_GRACE_MS = 10 * 60 * 1000;
export const FRESH_MS = 10 * 60 * 1000;
const LEAVE = "leave";

function subject(link: PrLinkRow): string {
  return `${link.repo}#${link.number}`;
}

function version(link: PrLinkRow): string {
  return `${link.headSha}|${link.prState}|${link.linkKind ?? "none"}|${link.deliveryServerId ?? ""}:${link.deliveryThreadId ?? ""}|${link.branchHint ?? ""}|${link.conflictChat ?? ""}`;
}

export function freshChat(
  store: Store,
  prStore: PrStore,
  link: PrLinkRow,
  chat: string | undefined,
  now: number,
): { serverId: ServerId; threadId: string } | null {
  if (link.prState !== "open" || now - link.observedAt > FRESH_MS) return null;
  const match = chat === undefined ? null : /^([^:]+):(thr_[a-z0-9]+)$/.exec(chat);
  const serverId = match?.[1];
  const threadId = match?.[2];
  if (!isServerName(serverId) || threadId === undefined) return null;
  const seen = store.chatSeen(serverId, threadId);
  if (seen === null || seen.state === "closed" || now - seen.observedAt > FRESH_MS) return null;
  if (
    repoFromRemoteUrl(seen.remoteUrl) !== link.repo &&
    !(seen.remoteUrl === null && prStore.hasCheckoutClaim(link, serverId, threadId))
  )
    return null;
  return { serverId, threadId };
}

export function parseSubject(value: string): { repo: string; number: number } | null {
  const match = /^(.+)#(\d+)$/.exec(value);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { repo: match[1], number: Number.parseInt(match[2], 10) };
}

function chatOption(index: number): string {
  return `link${index}`;
}

function candidates(link: PrLinkRow): string[] {
  return (link.branchHint === null ? [] : link.branchHint.split(",")).slice(0, 2);
}

function unlinkedCard(link: PrLinkRow, strings: CardStrings): Card {
  const pr = subject(link);
  const chats = candidates(link);
  const problem = link.claimProblem;
  const linkOptions = chats.map((chat, index) => ({
    id: chatOption(index),
    label: strings.unlinkedLink(chat),
    recommended: chats.length === 1,
  }));
  const leave = { id: LEAVE, label: strings.unlinkedLeave, recommended: chats.length !== 1 };
  return {
    title: strings.unlinkedTitle(pr),
    observed: strings.unlinkedObserved(
      pr,
      link.author ?? "?",
      link.headRef,
      problem === null ? null : strings.unlinkedProblem(claimProblemCode(problem), problem),
    ),
    affected: strings.unlinkedAffected,
    recommendation:
      chats.length === 1 && chats[0] !== undefined
        ? strings.unlinkedRecommendLink(chats[0])
        : strings.unlinkedRecommendLeave,
    options: chats.length === 1 ? [...linkOptions, leave] : [leave, ...linkOptions],
  };
}

export async function askAboutUnlinked(
  prStore: PrStore,
  questions: QuestionStore,
  policy: RepoPolicy,
  now: number,
  readLanguage?: ReadLanguage,
  admitted?: () => boolean,
): Promise<void> {
  const waiting = questions.waiting().filter((question) => {
    if (question.kind !== UNLINKED_KIND) return false;
    if (question.card.options.some((option) => option.id !== LEAVE)) return true;
    questions.retire(question.key);
    return false;
  });
  for (const link of prStore.all()) {
    if (admitted?.() === false) return;
    const key = `${UNLINKED_KIND}:${subject(link)}:${link.unlinkedSince ?? ""}`;
    const author = link.author;
    const ours = [...policy.connected.values()].some(
      (repo) =>
        repo.repo === link.repo &&
        author !== null &&
        Object.values(repo.accounts).some((accounts) => accounts?.includes(author) === true),
    );
    const unlinked =
      link.prState === "open" &&
      link.deliveryThreadId === null &&
      link.unlinkedSince !== null &&
      link.conflictChat === null;
    const live = unlinked && ours;
    const hasCandidate = candidates(link).length > 0;
    for (const question of waiting)
      if (question.subject === subject(link) && (!live || question.key !== key))
        questions.cancel(question.key);
    if (!live || !hasCandidate || now - (link.unlinkedSince ?? now) < UNLINKED_GRACE_MS) continue;
    await questions.askLocalized(
      {
        key,
        kind: UNLINKED_KIND,
        subject: subject(link),
        expectedVersion: version(link),
        card: (strings) => unlinkedCard(link, strings),
        priority: 10,
      },
      now,
      readLanguage,
      admitted,
    );
  }
}

export function unlinkedKind(prStore: PrStore, store: Store): QuestionKind {
  return {
    currentVersion(value) {
      const ref = parseSubject(value);
      const link = ref === null ? null : prStore.get(ref.repo, ref.number);
      return link === null ? null : version(link);
    },
    onAnswer(question, optionId, now) {
      if (optionId === LEAVE) return;
      const ref = parseSubject(question.subject);
      const link = ref === null ? null : prStore.get(ref.repo, ref.number);
      if (ref === null || link === null) return "stale";
      const index = Number.parseInt(optionId.replace("link", ""), 10);
      const chat = freshChat(store, prStore, link, candidates(link)[index], now);
      if (chat === null) return "stale";
      prStore.setManualLink(ref.repo, ref.number, chat.serverId, chat.threadId);
    },
  };
}
