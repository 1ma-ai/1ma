import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  useComposer,
  experimental_PluginRpcCallError as PluginRpcCallError,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { coworkerProvider } from "../coworker-mention.js";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { EmptyStatePanel } from "@/components/ui/empty-state";
import { Input } from "@/components/ui/input";
import { ResourceCollectionPage, ResourceCollectionViewport } from "@/components/ui/resource-list";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { strings } from "../../strings.js";
import { lookOfBot } from "../avatar.js";
import { botsRpc, type BotDetail, type Look, type BotSummary, type NewChat } from "../contract.js";
import { GOAL_MAX, MEMORY_MAX } from "../limits.js";
import { randomLook } from "../appearance.js";
import { Field, NATIVE_SELECT_CLASS } from "./field.js";
import { TEXT_ACTION_CLASS } from "./text-action.js";
import { LookImage, LookPicker } from "./look-picker.js";
import { NewChatFields } from "./new-chat-fields.js";
import { PANEL_PATH } from "./panel.js";
import {
  CoworkerRoutinesLine,
  NewRoutineButton,
  RoutinePage,
  RoutinesToolbarAndList,
} from "./routine-pages.js";

export { PANEL_PATH };

export type Route =
  | { page: "list" }
  | { page: "routines"; botId: string | null }
  | { page: "routine"; routineId: string }
  | { page: "new" }
  | { page: "edit"; botId: string }
  | { page: "chat"; botId: string };

export function parseRoute(subPath: string): Route {
  const [first, second] = subPath.split("/").filter((part) => part !== "");
  if (first === undefined) return { page: "list" };
  if (first === "new") return { page: "new" };
  if (first === "routines") return { page: "routines", botId: second ?? null };
  if (first === "routine" && second !== undefined) return { page: "routine", routineId: second };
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
  goal: string;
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
    goal: bot?.goal ?? "",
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
  const openDraft = useOpenCoworkerDraft();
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
      goal: draft.goal.trim(),
      capabilities: parseCapabilities(draft.capabilities),
      instructions: draft.instructions,
      look: draft.look,
      newChat: newChatOf(draft.newChat),
    };
    try {
      if (bot === null) {
        const created = await create.mutate(fields);
        navigate.toPluginPanel(PANEL_PATH, { subPath: created.id + "/chat", replace: true });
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
            onClick={() => openDraft(bot)}
          >
            {strings.newConversation}
          </Button>
        ) : null}
      </div>
      {bot ? <CoworkerRoutinesLine botId={bot.id} /> : null}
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
      <Field id="bot-goal" label={strings.fields.goal} hint={strings.fields.goalHint}>
        <Textarea
          id="bot-goal"
          rows={2}
          maxLength={GOAL_MAX}
          value={draft.goal}
          onChange={(event) => set("goal", event.target.value)}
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
                className={TEXT_ACTION_CLASS}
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
            <Checkbox
              checked={draft.hidden}
              onCheckedChange={(checked) => set("hidden", checked === true)}
            />
            {strings.hide}
          </label>
        </>
      ) : null}
      {stale ? (
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          {strings.changedElsewhere}
          <Button
            type="button"
            variant="link"
            size="sm"
            className={TEXT_ACTION_CLASS}
            onClick={loadLatest}
          >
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
              void remove.mutate({ botId: bot.id }).then(({ left }) => {
                if (left.length > 0) toast.warning(strings.routines.events.githubLeft(left));
                navigate.toPluginPanel(PANEL_PATH);
              })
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
        className={cn(NATIVE_SELECT_CLASS, "self-start")}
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
        <Checkbox
          checked={reach === null}
          onCheckedChange={(checked) =>
            onChange(checked === true ? null : others.map((other) => other.id))
          }
        />
        {strings.reach.all}
      </label>
      {reach === null
        ? null
        : others.map((other) => (
            <label key={other.id} className="ml-5 flex items-center gap-2 text-sm">
              <Checkbox
                checked={reach.includes(other.id)}
                onCheckedChange={(checked) =>
                  onChange(
                    checked === true ? [...reach, other.id] : reach.filter((id) => id !== other.id),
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

function useOpenCoworkerDraft() {
  const navigate = useBbNavigate();
  const composer = useComposer();
  return useCallback(
    (bot: BotDetail) => {
      if (composer.scope.kind !== "new-thread") {
        toast.error(strings.unavailable);
        return;
      }
      const coworkers = composer.draft.mentions.filter(
        (mention) =>
          mention.kind === "plugin" &&
          mention.pluginId === "1ma-bots" &&
          mention.provider === coworkerProvider,
      );
      if (coworkers.some((mention) => mention.kind === "plugin" && mention.id !== bot.id)) {
        toast.error(strings.otherCoworker);
        navigate.toCompose({ focusPrompt: true });
        return;
      }
      if (coworkers.length === 0) {
        const onboarding = bot.conversations === 0 && !bot.instructions.trim();
        const starter = composer.isEmpty
          ? (bot.start.firstMessage ?? (onboarding ? strings.firstPrompt(bot.name) : ""))
          : "";
        const separator = composer.text && !/\s$/u.test(composer.text) ? " " : "";
        composer.insert(
          [
            separator,
            { provider: coworkerProvider, id: bot.id, label: bot.name },
            starter ? " " + starter : " ",
          ],
          { at: "end" },
        );
      }
      navigate.toCompose({ projectId: bot.start.projectId, focusPrompt: true });
    },
    [composer, navigate],
  );
}

function BotRoute({ botId, chat }: { botId: string; chat: boolean }) {
  const navigate = useBbNavigate();
  const openDraft = useOpenCoworkerDraft();
  const query = useRpcQuery({ contract: botsRpc, method: "bots.v2.get", input: { botId } });
  const opening = useRef<BotDetail | null>(null);
  useEffect(() => {
    if (chat) {
      if (
        !query.isFetching &&
        !query.error &&
        query.data?.id === botId &&
        opening.current === null
      ) {
        opening.current = query.data;
        navigate.toPluginPanel(PANEL_PATH, { subPath: botId, replace: true });
      }
      return;
    }
    const bot = opening.current;
    opening.current = null;
    if (bot === null || bot.id !== botId) return;
    openDraft(bot);
  }, [botId, chat, openDraft, navigate, query.data, query.error, query.isFetching]);
  if (query.error) return <p className="text-sm text-muted-foreground">{strings.unavailable}</p>;
  if (!query.data) return <p className="text-sm text-muted-foreground">{strings.loading}</p>;
  if (chat) return null;
  return <BotEditor key={query.data.id} bot={query.data} />;
}

// The frame bb's Automations pages draw in.
function PageFrame({ fill, children }: { fill: boolean; children: ReactNode }) {
  return (
    <div className="h-full min-h-0 flex-1 overflow-y-auto">
      <div
        className={cn(
          "mx-auto box-border min-h-full w-full max-w-5xl px-4 pb-4 pt-3 md:px-5 md:pt-4",
          fill && "h-full",
        )}
      >
        {children}
      </div>
    </div>
  );
}

type CollectionMode = "coworkers" | "routines";

function CoworkersCollection({ mode, botId }: { mode: CollectionMode; botId: string | null }) {
  const navigate = useBbNavigate();
  const list = useRpcQuery({ contract: botsRpc, method: "bots.v2.list", input: {} });
  const routines = useRpcQuery({ contract: botsRpc, method: "bots.v2.routines", input: {} });
  const bots = list.data?.bots ?? [];
  return (
    <ResourceCollectionPage
      id="coworkers-collection"
      description={
        mode === "routines" ? strings.routines.description : strings.routines.coworkersDescription
      }
      modes={[
        {
          id: "coworkers",
          label: strings.routines.coworkersTab,
          count: list.data?.bots.length ?? "pending",
        },
        {
          id: "routines",
          label: strings.routines.tab,
          count: routines.data?.total ?? "pending",
        },
      ]}
      activeMode={mode}
      onModeChange={(next) =>
        navigate.toPluginPanel(PANEL_PATH, { subPath: next === "routines" ? "routines" : "" })
      }
      actions={
        mode === "routines" ? (
          <NewRoutineButton bots={bots} />
        ) : (
          <Button size="sm" onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: "new" })}>
            {strings.newBot}
          </Button>
        )
      }
    >
      {mode === "routines" ? (
        <RoutinesToolbarAndList key={botId ?? ""} bots={bots} coworker={botId} />
      ) : (
        <ResourceCollectionViewport>
          {list.error ? (
            <p className="text-sm text-muted-foreground">{strings.unavailable}</p>
          ) : list.data ? (
            <BotList bots={list.data.bots} />
          ) : (
            <p className="text-sm text-muted-foreground">{strings.loading}</p>
          )}
        </ResourceCollectionViewport>
      )}
    </ResourceCollectionPage>
  );
}

export function BotsPanel({ subPath }: PluginNavPanelProps) {
  const route = parseRoute(subPath);
  if (route.page === "list" || route.page === "routines")
    return (
      <PageFrame fill>
        <CoworkersCollection
          mode={route.page === "list" ? "coworkers" : "routines"}
          botId={route.page === "routines" ? route.botId : null}
        />
      </PageFrame>
    );
  if (route.page === "routine")
    return (
      <PageFrame fill={false}>
        <RoutinePage key={route.routineId} routineId={route.routineId} />
      </PageFrame>
    );
  return (
    <div className="h-full overflow-auto p-6">
      {route.page === "new" ? (
        <BotEditor bot={null} />
      ) : (
        <BotRoute key={route.botId} botId={route.botId} chat={route.page === "chat"} />
      )}
    </div>
  );
}
