import type { CardStrings } from "../../strings.js";
import type { ReadLanguage } from "../owner-language.js";
import type { PrLinkRow, PrStore } from "../pr-store.js";
import type { Card, QuestionKind, QuestionStore } from "../questions.js";
import type { Store } from "../store.js";
import { freshChat, parseSubject } from "./unlinked-pr.js";

export const CONFLICT_KIND = "pr_conflict";
const KEEP = "keep";
const MOVE = "move:";
// A card holds at most three options (`card.ts`); the observed text names at most this many chats.
const MAX_OPTIONS = 3;
const LISTED_CHATS = 3;

function subject(link: PrLinkRow): string {
  return `${link.repo}#${link.number}`;
}

function linked(link: PrLinkRow): string {
  return `${link.deliveryServerId ?? ""}:${link.deliveryThreadId ?? ""}`;
}

function version(link: PrLinkRow): string {
  return `${link.headSha}|${link.prState}|${link.linkKind ?? "none"}|${linked(link)}|${link.conflictChat ?? ""}`;
}

function participants(link: PrLinkRow): string[] {
  return link.conflictChat === null ? [] : link.conflictChat.split(",");
}

function isLinked(link: PrLinkRow): boolean {
  return link.linkKind === "claim" && link.deliveryThreadId !== null;
}

function listed(chats: readonly string[], strings: CardStrings): string[] {
  const shown = chats.slice(0, LISTED_CHATS);
  return chats.length > shown.length
    ? [...shown, strings.andMore(chats.length - shown.length)]
    : shown;
}

function conflictCard(link: PrLinkRow, strings: CardStrings): Card {
  const pr = subject(link);
  const others = participants(link);
  const moves = others.slice(0, MAX_OPTIONS - (isLinked(link) ? 1 : 0)).map((other, index) => ({
    id: `${MOVE}${index}`,
    label: strings.conflictMove(other),
    recommended: false,
  }));
  if (!isLinked(link))
    return {
      title: strings.conflictTitle(pr),
      observed: strings.conflictObservedUnlinked(pr, listed(others, strings)),
      affected: strings.conflictAffectedUnlinked,
      recommendation: strings.conflictRecommendationUnlinked,
      options: moves,
    };
  const current = linked(link);
  return {
    title: strings.conflictTitle(pr),
    observed: strings.conflictObserved(pr, current, listed(others, strings)),
    affected: strings.conflictAffected,
    recommendation: strings.conflictRecommendation(current),
    options: [{ id: KEEP, label: strings.conflictKeep(current), recommended: true }, ...moves],
  };
}

export async function askAboutConflicts(
  prStore: PrStore,
  questions: QuestionStore,
  now: number,
  readLanguage?: ReadLanguage,
  admitted?: () => boolean,
): Promise<void> {
  const waiting = questions.waiting().filter((question) => question.kind === CONFLICT_KIND);
  for (const link of prStore.all()) {
    if (admitted?.() === false) return;
    const live =
      link.conflictChat !== null &&
      (link.linkKind === "claim" || link.linkKind === null) &&
      link.prState === "open";
    const key = live
      ? `${CONFLICT_KIND}:${subject(link)}:${link.headSha}:${linked(link)}:${link.conflictChat}:${link.conflictSince ?? ""}`
      : null;
    for (const question of waiting)
      if (question.subject === subject(link) && question.key !== key)
        questions.cancel(question.key);
    if (key === null) continue;
    await questions.askLocalized(
      {
        key,
        kind: CONFLICT_KIND,
        subject: subject(link),
        expectedVersion: version(link),
        card: (strings) => conflictCard(link, strings),
        priority: 15,
      },
      now,
      readLanguage,
      admitted,
    );
  }
}

export function conflictKind(prStore: PrStore, store: Store): QuestionKind {
  return {
    currentVersion(value) {
      const ref = parseSubject(value);
      const link = ref === null ? null : prStore.get(ref.repo, ref.number);
      return link === null ? null : version(link);
    },
    onAnswer(question, optionId, now) {
      const ref = parseSubject(question.subject);
      const link = ref === null ? null : prStore.get(ref.repo, ref.number);
      if (ref === null || link === null) return "stale";
      const claimants = [...participants(link), ...(isLinked(link) ? [linked(link)] : [])];
      if (optionId === KEEP) {
        if (!isLinked(link) || link.deliveryServerId === null || link.deliveryThreadId === null)
          return "stale";
        const kept = { serverId: link.deliveryServerId, threadId: link.deliveryThreadId };
        if (!prStore.choose(ref.repo, ref.number, link.headSha, claimants, kept, now))
          return "stale";
        return;
      }
      const index = optionId.startsWith(MOVE) ? Number(optionId.slice(MOVE.length)) : Number.NaN;
      const other = Number.isInteger(index) ? participants(link)[index] : undefined;
      if (other === undefined) return "stale";
      const chat = freshChat(store, prStore, link, other, now);
      if (chat === null) return "stale";
      if (!prStore.choose(ref.repo, ref.number, link.headSha, claimants, chat, now)) return "stale";
    },
  };
}
