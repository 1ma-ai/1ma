import { useState } from "react";
import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_PluginRpcCallError as PluginRpcCallError,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { EmptyStatePanel } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { strings } from "../../strings.js";
import { lookOfBot } from "../avatar.js";
import { botsRpc, type BotDetail, type Look, type BotSummary, type NewChat } from "../contract.js";
import { MEMORY_MAX } from "../limits.js";
import { randomLook } from "../appearance.js";
import { Field } from "./field.js";
import { LookImage, LookPicker } from "./look-picker.js";
import { NewChatFields } from "./new-chat-fields.js";

export const PANEL_PATH = "bots";

export type Route =
  | { page: "list" }
  | { page: "new" }
  | { page: "edit"; botId: string }
  | { page: "chat"; botId: string };

export function parseRoute(subPath: string): Route {
  const [first, second] = subPath.split("/").filter((part) => part !== "");
  if (first === undefined) return { page: "list" };
  if (first === "new") return { page: "new" };
  return second === "chat" ? { page: "chat", botId: first } : { page: "edit", botId: first };
}

export function BotAvatar({
  bot,
  size = 32,
}: {
  bot: Pick<BotSummary, "appearance" | "look">;
  size?: number;
}) {
  return <LookImage look={lookOfBot(bot)} size={size} />;
}

function BotList({ bots }: { bots: readonly BotSummary[] }) {
  const navigate = useBbNavigate();
  const open = (subPath: string) => navigate.toPluginPanel(PANEL_PATH, { subPath });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-base font-semibold">{strings.panelTitle}</h1>
        <Button size="sm" onClick={() => open("new")}>
          {strings.newBot}
        </Button>
      </div>
      {bots.length === 0 ? (
        <EmptyStatePanel>{strings.noBots}</EmptyStatePanel>
      ) : (
        <ul className="flex flex-col">
          {bots.map((bot) => (
            <li key={bot.id}>
              <button
                type="button"
                onClick={() => open(bot.id)}
                className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-state-hover"
              >
                <BotAvatar bot={bot} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{bot.name}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {bot.role || bot.capabilities.join(", ")}
                  </span>
                </span>
                {bot.hidden ? (
                  <span className="text-xs text-muted-foreground">{strings.hidden}</span>
                ) : null}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

interface Draft {
  name: string;
  role: string;
  capabilities: string;
  instructions: string;
  memory: string;
  look: Look;
  hidden: boolean;
  reach: string[] | null;
  // Undefined until chosen here: the sidebar moves coworkers between
  // sections without a new revision, so the page shows the latest one.
  sectionId?: string | null;
  newChat: NewChat;
}

export function parseCapabilities(text: string): string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((part) => part.trim().toLowerCase())
        .filter((part) => part !== ""),
    ),
  ];
}

function draftOf(bot: BotDetail | null): Draft {
  return {
    name: bot?.name ?? "",
    role: bot?.role ?? "",
    capabilities: bot?.capabilities.join(", ") ?? "",
    instructions: bot?.instructions ?? "",
    memory: bot?.memory ?? "",
    look: bot ? lookOfBot(bot) : randomLook(),
    hidden: bot?.hidden ?? false,
    reach: bot?.reach ?? null,
    newChat: bot?.newChat ?? {},
  };
}

// The new-thread fields as sent: a blank first message is no first message.
function newChatOf({ firstMessage, ...rest }: Draft["newChat"]): Draft["newChat"] {
  const trimmed = firstMessage?.trim();
  return trimmed ? { ...rest, firstMessage: trimmed } : rest;
}

export function BotEditor({ bot }: { bot: BotDetail | null }) {
  const navigate = useBbNavigate();
  const [draft, setDraft] = useState<Draft>(() => draftOf(bot));
  const [baseRevision, setBaseRevision] = useState(bot?.revision ?? 0);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (bot !== null && bot.revision !== baseRevision && !dirty) {
    setDraft(draftOf(bot));
    setBaseRevision(bot.revision);
  }
  const stale = bot !== null && bot.revision !== baseRevision;
  const loadLatest = () => {
    if (bot === null) return;
    setDraft(draftOf(bot));
    setBaseRevision(bot.revision);
    setDirty(false);
    setError(null);
  };
  const [confirmRemove, setConfirmRemove] = useState(false);
  const create = useRpcMutation({ contract: botsRpc, method: "bots.v2.create" });
  const update = useRpcMutation({ contract: botsRpc, method: "bots.v2.update" });
  const remove = useRpcMutation({ contract: botsRpc, method: "bots.v1.remove" });
  const pending = create.isPending || update.isPending || remove.isPending;
  const sections = useRpcQuery({ contract: botsRpc, method: "bots.v2.list", input: {} }).data
    ?.sections;
  // A section chosen here and deleted before saving is no choice any more:
  // the coworker stays where it is.
  const sectionId =
    typeof draft.sectionId === "string" &&
    sections !== undefined &&
    !sections.some((section) => section.id === draft.sectionId)
      ? undefined
      : draft.sectionId;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDirty(true);
    setDraft((current) => ({ ...current, [key]: value }));
  };

  const save = async () => {
    setError(null);
    const fields = {
      name: draft.name.trim(),
      role: draft.role.trim(),
      capabilities: parseCapabilities(draft.capabilities),
      instructions: draft.instructions,
      look: draft.look,
      newChat: newChatOf(draft.newChat),
    };
    try {
      if (bot === null) {
        const created = await create.mutate(fields);
        navigate.toPluginPanel(PANEL_PATH, { subPath: `${created.id}/chat` });
      } else {
        await update.mutate({
          botId: bot.id,
          expectedRevision: baseRevision,
          ...fields,
          memory: draft.memory,
          hidden: draft.hidden,
          reach: draft.reach,
          ...(sectionId !== undefined && { sectionId }),
        });
        setDirty(false);
      }
    } catch (caught) {
      setError(
        caught instanceof PluginRpcCallError && caught.code === "conflict"
          ? strings.conflict
          : caught instanceof Error
            ? caught.message
            : String(caught),
      );
    }
  };

  return (
    <form
      className="flex max-w-2xl flex-col gap-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex items-center gap-3">
        <LookImage look={draft.look} size={48} />
        {bot ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto"
            onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: `${bot.id}/chat` })}
          >
            {strings.newConversation}
          </Button>
        ) : null}
      </div>
      <LookPicker look={draft.look} onChange={(look) => set("look", look)} />
      <Field id="bot-name" label={strings.fields.name}>
        <Input
          id="bot-name"
          value={draft.name}
          required
          maxLength={80}
          onChange={(event) => set("name", event.target.value)}
        />
      </Field>
      <Field id="bot-role" label={strings.fields.role} hint={strings.fields.roleHint}>
        <Input
          id="bot-role"
          value={draft.role}
          maxLength={160}
          onChange={(event) => set("role", event.target.value)}
        />
      </Field>
      <Field
        id="bot-capabilities"
        label={strings.fields.capabilities}
        hint={strings.fields.capabilitiesHint}
      >
        <Input
          id="bot-capabilities"
          value={draft.capabilities}
          onChange={(event) => set("capabilities", event.target.value)}
        />
      </Field>
      <Field
        id="bot-instructions"
        label={strings.fields.instructions}
        hint={strings.fields.instructionsHint}
      >
        <Textarea
          id="bot-instructions"
          rows={8}
          value={draft.instructions}
          onChange={(event) => set("instructions", event.target.value)}
        />
      </Field>
      <NewChatFields
        value={draft.newChat}
        last={bot?.defaults ?? null}
        onChange={(newChat) => set("newChat", newChat)}
        lastTime={
          bot?.defaults ? (
            <div className="flex items-center gap-2">
              {strings.newChat.last(
                [bot.defaults.providerId, bot.defaults.model].filter(Boolean).join(" · ") || "—",
              )}
              <Button
                type="button"
                variant="link"
                size="sm"
                onClick={() =>
                  void update.mutate({
                    botId: bot.id,
                    expectedRevision: bot.revision,
                    clearDefaults: true,
                  })
                }
              >
                {strings.newChat.reset}
              </Button>
            </div>
          ) : (
            <p>{strings.newChat.noLast}</p>
          )
        }
      />
      {bot ? (
        <>
          <Field
            id="bot-memory"
            label={`${strings.fields.memory} (${draft.memory.length}/${MEMORY_MAX})`}
            hint={strings.fields.memoryHint}
          >
            <Textarea
              id="bot-memory"
              rows={6}
              maxLength={MEMORY_MAX}
              value={draft.memory}
              onChange={(event) => set("memory", event.target.value)}
            />
          </Field>
          <SectionField
            sections={sections ?? []}
            value={sectionId === undefined ? (bot.sectionId ?? null) : sectionId}
            onChange={(id) => set("sectionId", id)}
          />
          <ReachField
            botId={bot.id}
            reach={draft.reach}
            onChange={(reach) => set("reach", reach)}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={draft.hidden}
              onChange={(event) => set("hidden", event.target.checked)}
            />
            {strings.hide}
          </label>
        </>
      ) : null}
      {stale ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {strings.changedElsewhere}
          <Button type="button" variant="link" size="sm" onClick={loadLatest}>
            {strings.loadLatest}
          </Button>
        </div>
      ) : null}
      {error ? <p className="text-sm text-destructive-text">{error}</p> : null}
      <div className="flex items-center gap-2">
        <Button
          type="submit"
          // An empty model is one bb's picker has not chosen yet.
          disabled={pending || draft.name.trim() === "" || draft.newChat.execution?.model === ""}
        >
          {pending ? strings.saving : bot ? strings.save : strings.create}
        </Button>
        <Button type="button" variant="ghost" onClick={() => navigate.toPluginPanel(PANEL_PATH)}>
          {strings.cancel}
        </Button>
        {bot ? (
          <Button
            type="button"
            variant="ghost"
            className="ml-auto text-destructive-text"
            disabled={pending}
            onClick={() => setConfirmRemove(true)}
          >
            {strings.remove}
          </Button>
        ) : null}
      </div>
      {bot ? <Activity botId={bot.id} /> : null}
      {bot ? (
        <ConfirmDeleteDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
          <ConfirmDeleteDialogContent
            title={strings.remove}
            description={strings.removeConfirm}
            confirmLabel={strings.remove}
            pending={remove.isPending}
            onCancel={() => setConfirmRemove(false)}
            onConfirm={() =>
              void remove.mutate({ botId: bot.id }).then(() => navigate.toPluginPanel(PANEL_PATH))
            }
          />
        </ConfirmDeleteDialog>
      ) : null}
    </form>
  );
}

const NO_SECTION = "";

function SectionField({
  sections,
  value,
  onChange,
}: {
  sections: readonly { id: string; name: string }[];
  value: string | null;
  onChange: (sectionId: string | null) => void;
}) {
  if (sections.length === 0 && value === null) return null;
  return (
    <Field id="bot-section" label={strings.fields.section} hint={strings.fields.sectionHint}>
      <select
        id="bot-section"
        value={value ?? NO_SECTION}
        onChange={(event) =>
          onChange(event.target.value === NO_SECTION ? null : event.target.value)
        }
        className="h-8 min-w-0 self-start rounded-md border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:h-10 max-md:pointer-coarse:text-base"
      >
        <option value={NO_SECTION}>{strings.fields.noSection}</option>
        {sections.map((section) => (
          <option key={section.id} value={section.id}>
            {section.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

function ReachField({
  botId,
  reach,
  onChange,
}: {
  botId: string;
  reach: string[] | null;
  onChange: (reach: string[] | null) => void;
}) {
  const list = useRpcQuery({ contract: botsRpc, method: "bots.v2.list", input: {} });
  const others = (list.data?.bots ?? []).filter((other) => other.id !== botId);
  if (others.length === 0) return null;
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-medium">{strings.reach.title}</legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={reach === null}
          onChange={(event) =>
            onChange(event.target.checked ? null : others.map((other) => other.id))
          }
        />
        {strings.reach.all}
      </label>
      {reach === null
        ? null
        : others.map((other) => (
            <label key={other.id} className="ml-5 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={reach.includes(other.id)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...reach, other.id]
                      : reach.filter((id) => id !== other.id),
                  )
                }
              />
              <BotAvatar bot={other} size={16} />
              {other.name}
            </label>
          ))}
      <p className="text-xs text-muted-foreground">{strings.reach.hint}</p>
    </fieldset>
  );
}

function Activity({ botId }: { botId: string }) {
  const query = useRpcQuery({
    contract: botsRpc,
    method: "bots.v1.events",
    input: { botId, limit: 20 },
  });
  const events = query.data?.events ?? [];
  return (
    <section className="flex flex-col gap-1.5">
      <h2 className="text-sm font-medium">{strings.activity.title}</h2>
      {events.length === 0 ? (
        <p className="text-xs text-muted-foreground">{strings.activity.empty}</p>
      ) : (
        <ul className="flex flex-col gap-0.5 text-xs text-muted-foreground">
          {events.map((event) => (
            <li key={event.id}>
              {new Date(event.at).toLocaleString()} · {strings.activity.kind(event.kind)} ·{" "}
              {strings.activity.actor(event.actor.kind, event.actor.id)}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function BotChat({ bot, isFetching }: { bot: BotDetail; isFetching: boolean }) {
  const navigate = useBbNavigate();
  const start = useRpcMutation({ contract: botsRpc, method: "bots.v1.startThread" });
  // The composer takes every changed default over the owner's choices, so it
  // opens with the fields as they are now and keeps them. The draft key stays
  // too: a new key under an open composer drops the text typed there.
  const [opened, setOpened] = useState<{
    fields: BotDetail["start"];
    onboarding: boolean;
  } | null>(null);
  if (opened === null && !isFetching) {
    setOpened({
      fields: bot.start,
      onboarding: bot.conversations === 0 && !bot.instructions.trim(),
    });
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-3">
      <div className="flex items-center gap-3">
        <BotAvatar bot={bot} />
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{bot.name}</div>
          <div className="truncate text-xs text-muted-foreground">{bot.role}</div>
        </div>
      </div>
      {opened === null ? null : (
        <NewThreadComposer
          draftKey={`1ma-bots:${bot.id}${opened.onboarding ? "" : ":chat"}`}
          defaultProjectId={opened.fields.projectId}
          defaultProviderId={opened.fields.providerId}
          defaultModel={opened.fields.model}
          defaultReasoningLevel={opened.fields.reasoningLevel}
          defaultServiceTier={opened.fields.serviceTier}
          defaultPermissionMode={opened.fields.permissionMode}
          defaultEnvironment={opened.fields.environment}
          initialPrompt={
            opened.fields.firstMessage ??
            (opened.onboarding ? strings.firstPrompt(bot.name) : undefined)
          }
          placeholder={strings.composerPlaceholder(bot.name)}
          onSubmit={async (request) => {
            const { threadId } = await start.mutate({ botId: bot.id, request: { ...request } });
            navigate.toThread(threadId);
          }}
        />
      )}
    </div>
  );
}

function BotRoute({ botId, chat }: { botId: string; chat: boolean }) {
  const query = useRpcQuery({ contract: botsRpc, method: "bots.v2.get", input: { botId } });
  if (query.error) return <p className="text-sm text-muted-foreground">{strings.unavailable}</p>;
  if (!query.data) return <p className="text-sm text-muted-foreground">{strings.loading}</p>;
  return chat ? (
    <BotChat key={query.data.id} bot={query.data} isFetching={query.isFetching} />
  ) : (
    <BotEditor key={query.data.id} bot={query.data} />
  );
}

export function BotsPanel({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  const list = useRpcQuery({
    contract: botsRpc,
    method: "bots.v2.list",
    input: {},
    enabled: route.page === "list",
  });
  return (
    <div className="h-full overflow-auto p-6">
      {route.page === "list" ? (
        list.error ? (
          <p className="text-sm text-muted-foreground">{strings.unavailable}</p>
        ) : list.data ? (
          <BotList bots={list.data.bots} />
        ) : (
          <p className="text-sm text-muted-foreground">{strings.loading}</p>
        )
      ) : route.page === "new" ? (
        <BotEditor bot={null} />
      ) : (
        <BotRoute botId={route.botId} chat={route.page === "chat"} />
      )}
    </div>
  );
}
