import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { DelayedLoading } from "@/components/ui/delayed-loading";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { OptionDisplay } from "@/components/ui/option-display";
import {
  ResourcePagination,
  useResourcePagination,
  useResourceViewportPageSize,
} from "@/components/ui/resource-pagination";
import {
  ResourceActivitySection,
  ResourceCollectionViewport,
  ResourceCreateButton,
  ResourceDefinitionSection,
  ResourceDetailCollection,
  ResourceDetailPage,
  ResourceDetailStack,
  ResourceFilterMenu,
  ResourceListPanel,
  ResourceListState,
  ResourceMeta,
  ResourceOverflowMenu,
  ResourcePromptPreview,
  ResourceRow,
  ResourceRowDetailChevron,
  ResourceSortMenu,
  ResourceToolbar,
} from "@/components/ui/resource-list";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { strings } from "../../strings.js";
import { lookOfBot } from "../avatar.js";
import {
  botsRpc,
  type BotSummary,
  type RoutineDetail,
  type RoutineEvents,
  type RoutineRunSummary,
  type RoutineSummary,
} from "../contract.js";
import { Field } from "./field.js";
import { LookImage } from "./look-picker.js";
import { PANEL_PATH } from "./panel.js";
import { TEXT_ACTION_CLASS } from "./text-action.js";

const text = strings.routines;

function BotLook({ bot }: { bot: BotSummary }) {
  return <LookImage look={lookOfBot(bot)} size={16} />;
}

type StatusFilter = "active" | "paused";
type SortMode = "coworker" | "alpha";
type SortDirection = "asc" | "desc";

const STATUS_OPTIONS = [
  { id: "active", label: text.active },
  { id: "paused", label: text.paused },
] as const;

const RUN_TIME = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isOn = (routine: RoutineSummary) => routine.enabled && routine.pausedReason === null;

// What a routine is doing now, or why it is not running; null while it just
// waits for its next time.
export function routineState(routine: RoutineSummary): string | null {
  if (routine.now !== null) return text.state[routine.now];
  if (routine.inSetup) return text.settingUp;
  if (routine.proposed) return text.state.proposed;
  if (!routine.enabled) return text.state.off;
  return routine.pausedReason === null ? null : text.state[routine.pausedReason];
}

export function routineRoute(routineId: string) {
  return `routine/${routineId}`;
}

function MetadataItem({
  children,
  icon,
  iconLabel,
}: {
  children: ReactNode;
  icon?: IconName;
  iconLabel?: string;
}) {
  return (
    <span className="inline-flex h-4 min-w-0 items-center gap-1.5 whitespace-nowrap leading-4">
      {icon && iconLabel ? (
        <TooltipProvider delayDuration={250}>
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                role="img"
                aria-label={iconLabel}
                tabIndex={0}
                className="inline-flex shrink-0 items-center rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                <Icon name={icon} className="size-3.5" aria-hidden />
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom">{iconLabel}</TooltipContent>
          </Tooltip>
        </TooltipProvider>
      ) : null}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

function RoutineMetadata({ routine, coworker }: { routine: RoutineSummary; coworker: string }) {
  const state = routineState(routine);
  return (
    <ResourceMeta
      items={[
        <MetadataItem key="coworker">{coworker}</MetadataItem>,
        <MetadataItem key="project" icon="Folder" iconLabel={text.project}>
          {routine.project ?? text.noProject}
        </MetadataItem>,
        routine.onEvent ? (
          <MetadataItem key="schedule" icon="Zap" iconLabel={text.schedule}>
            {text.onEvent}
          </MetadataItem>
        ) : (
          <MetadataItem key="schedule" icon="DateTime" iconLabel={text.schedule}>
            {routine.schedule}
          </MetadataItem>
        ),
        state !== null ? (
          <span key="state" data-routine-state="">
            {state}
          </span>
        ) : routine.onEvent ? (
          routine.lastEventAt !== null ? (
            <span key="last">{text.lastEvent(RUN_TIME.format(new Date(routine.lastEventAt)))}</span>
          ) : null
        ) : routine.nextRunAt !== null ? (
          <MetadataItem key="next" icon="CalendarCheckOut02" iconLabel={text.nextRun}>
            {RUN_TIME.format(new Date(routine.nextRunAt))}
          </MetadataItem>
        ) : null,
      ]}
    />
  );
}

function LifecycleControl({
  routine,
  disabled,
  onCheckedChange,
}: {
  routine: RoutineSummary;
  disabled: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const checked = isOn(routine);
  return (
    <Switch
      checked={checked}
      disabled={disabled}
      aria-label={checked ? text.turnOff(routine.name) : text.turnOn(routine.name)}
      onCheckedChange={onCheckedChange}
    />
  );
}

function ActionsMenu({
  routine,
  pending,
  onRunNow,
  onPause,
  onDelete,
}: {
  routine: RoutineSummary;
  pending: boolean;
  onRunNow: () => void;
  onPause: () => void;
  onDelete: () => void;
}) {
  return (
    <ResourceOverflowMenu
      label={text.actions(routine.name)}
      disabled={pending}
      items={[
        ...(routine.onEvent
          ? []
          : [
              {
                label: text.runNow,
                icon: "Play",
                disabled: !isOn(routine),
                onSelect: onRunNow,
              } as const,
            ]),
        { label: text.pause, icon: "Pause", disabled: !isOn(routine), onSelect: onPause },
        { kind: "separator" },
        { label: text.remove, icon: "Trash2", tone: "destructive", onSelect: onDelete },
      ]}
    />
  );
}

// What the owner does to a routine from its row or its page.
function useRoutineActions() {
  const navigate = useBbNavigate();
  const setEnabled = useRpcMutation({ contract: botsRpc, method: "bots.v2.setRoutineEnabled" });
  const run = useRpcMutation({ contract: botsRpc, method: "bots.v2.runRoutine" });
  const remove = useRpcMutation({ contract: botsRpc, method: "bots.v2.removeRoutine" });
  const [deleteTarget, setDeleteTarget] = useState<RoutineSummary | null>(null);
  const changeEnabled = useCallback(
    async (routineId: string, enabled: boolean) => {
      try {
        await setEnabled.mutate({ routineId, enabled });
      } catch (error) {
        toast.error(errorText(error));
      }
    },
    [setEnabled],
  );
  const runNow = useCallback(
    async (routineId: string) => {
      try {
        await run.mutate({ routineId });
        toast.success(text.started);
      } catch (error) {
        toast.error(errorText(error));
      }
    },
    [run],
  );
  const confirmDelete = (onDeleted?: () => void) => {
    if (deleteTarget === null) return;
    remove.mutate({ routineId: deleteTarget.id }).then(
      ({ left }) => {
        if (left.length > 0) toast.warning(text.events.githubLeft(left));
        else toast.success(text.removed);
        setDeleteTarget(null);
        onDeleted?.();
      },
      (error: unknown) => toast.error(errorText(error)),
    );
  };
  const deleteDialog = (onDeleted?: () => void) => (
    <ConfirmDeleteDialog
      open={deleteTarget !== null}
      onOpenChange={(open) => {
        if (!open && !remove.isPending) setDeleteTarget(null);
      }}
    >
      <ConfirmDeleteDialogContent
        title={text.removeTitle}
        description={text.removeConfirm(deleteTarget?.name ?? "")}
        confirmLabel={text.remove}
        pending={remove.isPending}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => confirmDelete(onDeleted)}
      />
    </ConfirmDeleteDialog>
  );
  return {
    navigate,
    changeEnabled,
    runNow,
    requestDelete: setDeleteTarget,
    deleteDialog,
    pending: setEnabled.isPending || run.isPending || remove.isPending,
  };
}

function RoutineRow({
  routine,
  bot,
  actions,
}: {
  routine: RoutineSummary;
  bot: BotSummary | undefined;
  actions: ReturnType<typeof useRoutineActions>;
}) {
  const [togglePending, setTogglePending] = useState(false);
  const [runPending, setRunPending] = useState(false);
  return (
    <ResourceRow
      leading={bot ? <BotLook bot={bot} /> : null}
      title={routine.name}
      description={<RoutineMetadata routine={routine} coworker={bot?.name ?? routine.botId} />}
      onOpen={() =>
        actions.navigate.toPluginPanel(PANEL_PATH, { subPath: routineRoute(routine.id) })
      }
      actions={
        <ActionsMenu
          routine={routine}
          pending={runPending}
          onRunNow={() => {
            setRunPending(true);
            void actions.runNow(routine.id).finally(() => setRunPending(false));
          }}
          onPause={() => void actions.changeEnabled(routine.id, false)}
          onDelete={() => actions.requestDelete(routine)}
        />
      }
      actionsVisibility="always"
      persistentActions={
        <LifecycleControl
          routine={routine}
          disabled={togglePending}
          onCheckedChange={(enabled) => {
            setTogglePending(true);
            void actions.changeEnabled(routine.id, enabled).finally(() => setTogglePending(false));
          }}
        />
      }
      trailingVisual={<ResourceRowDetailChevron />}
    />
  );
}

export function RoutinesToolbarAndList({
  bots,
  coworker,
}: {
  bots: readonly BotSummary[];
  coworker: string | null;
}) {
  const [coworkers, setCoworkers] = useState<string[]>(coworker === null ? [] : [coworker]);
  // One coworker chosen: all of its routines, which the whole list may cut;
  // the whole list still names the coworkers to choose from.
  const only = coworkers.length === 1 ? coworkers[0]! : null;
  const all = useRpcQuery({ contract: botsRpc, method: "bots.v2.routines", input: {} });
  const own = useRpcQuery({
    contract: botsRpc,
    method: "bots.v2.routines",
    input: { botId: only ?? "" },
    enabled: only !== null,
  });
  const query = only === null ? all : own;
  const actions = useRoutineActions();
  const routines = query.data?.routines ?? null;
  const botsById = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const nameOf = useCallback(
    (routine: RoutineSummary) => botsById.get(routine.botId)?.name ?? routine.botId,
    [botsById],
  );
  const [search, setSearch] = useState("");
  const [statuses, setStatuses] = useState<StatusFilter[]>([]);
  const [sortMode, setSortMode] = useState<SortMode>("alpha");
  const [sortDirection, setSortDirection] = useState<SortDirection>("asc");

  const coworkerOptions = useMemo(() => {
    const options = new Map<string, string>();
    for (const routine of [...(all.data?.routines ?? []), ...(routines ?? [])])
      options.set(routine.botId, nameOf(routine));
    return [...options].map(([id, label]) => ({ id, label }));
  }, [all.data, routines, nameOf]);
  const normalized = search.trim().toLowerCase();
  const visible = useMemo(() => {
    const shown = (routines ?? []).filter((routine) => {
      if (coworkers.length > 0 && !coworkers.includes(routine.botId)) return false;
      if (statuses.length > 0 && !statuses.includes(isOn(routine) ? "active" : "paused"))
        return false;
      return (
        normalized === "" ||
        [
          routine.name,
          nameOf(routine),
          routine.project ?? "",
          routine.schedule,
          routineState(routine) ?? "",
        ].some((value) => value.toLowerCase().includes(normalized))
      );
    });
    const sign = sortDirection === "asc" ? 1 : -1;
    return shown.sort(
      (left, right) =>
        sign *
        (sortMode === "coworker"
          ? nameOf(left).localeCompare(nameOf(right)) || left.name.localeCompare(right.name)
          : left.name.localeCompare(right.name)),
    );
  }, [routines, coworkers, statuses, normalized, sortMode, sortDirection, nameOf]);

  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const pageSize = useResourceViewportPageSize(viewport);
  const pagination = useResourcePagination(visible, {
    pageSize,
    resetKey: [normalized, coworkers.join(","), statuses.join(","), sortMode, sortDirection].join(
      "\u0000",
    ),
  });

  let body: ReactNode;
  if (query.error) {
    body = (
      <ResourceListState state="error" message={text.failed} onRetry={() => void query.refetch()} />
    );
  } else if (routines === null) {
    body = (
      <DelayedLoading>
        <ResourceListState state="loading" message={text.loading} />
      </DelayedLoading>
    );
  } else if (routines.length === 0) {
    body = <ResourceListState state="empty" message={text.none} />;
  } else if (visible.length === 0) {
    body = <ResourceListState state="empty" message={text.noMatch(search)} />;
  } else {
    body = (
      <>
        <ResourceListPanel>
          {pagination.items.map((routine) => (
            <RoutineRow
              key={routine.id}
              routine={routine}
              bot={botsById.get(routine.botId)}
              actions={actions}
            />
          ))}
        </ResourceListPanel>
        {query.data !== undefined && query.data.total > routines.length ? (
          <p className="pt-2 text-xs text-muted-foreground">
            {text.more(routines.length, query.data.total)}
          </p>
        ) : null}
      </>
    );
  }

  return (
    <>
      <ResourceCollectionViewport
        scrollId="routines-results"
        viewportRef={setViewport}
        toolbar={
          <ResourceToolbar
            searchValue={search}
            searchPlaceholder={text.search}
            onSearchChange={setSearch}
            controls={
              <>
                <ResourceFilterMenu
                  compact
                  groups={[
                    {
                      id: "coworkers",
                      label: text.coworkers,
                      options: coworkerOptions,
                      selectedValues: coworkers,
                      onChange: setCoworkers,
                    },
                    {
                      id: "status",
                      label: text.status,
                      options: STATUS_OPTIONS,
                      selectedValues: statuses,
                      onChange: (values) =>
                        setStatuses(
                          values.filter(
                            (value): value is StatusFilter =>
                              value === "active" || value === "paused",
                          ),
                        ),
                    },
                  ]}
                />
                <ResourceSortMenu
                  value={sortMode}
                  direction={sortDirection}
                  compact
                  options={[
                    { id: "coworker", label: text.sortCoworker },
                    { id: "alpha", label: text.sortName },
                  ]}
                  onChange={(next) => {
                    if (next !== "coworker" && next !== "alpha") return;
                    if (next === sortMode) {
                      setSortDirection((current) => (current === "asc" ? "desc" : "asc"));
                      return;
                    }
                    setSortMode(next);
                    setSortDirection("asc");
                  }}
                />
              </>
            }
          />
        }
        footer={
          pagination.total > pagination.pageSize ? (
            <ResourcePagination
              page={pagination.page}
              pageSize={pagination.pageSize}
              total={pagination.total}
              visibleCount={pagination.visibleCount}
              onPageChange={pagination.setPage}
              scrollTargetId="routines-results"
            />
          ) : undefined
        }
      >
        {body}
      </ResourceCollectionViewport>
      {actions.deleteDialog()}
    </>
  );
}

// New routine: a new task with the chosen bot that asks the owner what
// to do and when; the main button leaves the bot to the task.
export function NewRoutineButton({ bots }: { bots: readonly BotSummary[] }) {
  const navigate = useBbNavigate();
  const launch = useRpcMutation({ contract: botsRpc, method: "bots.v2.launch" });
  const start = async (botId: string) => {
    try {
      const { threadId } = await launch.mutate({ botId, message: text.askWhat });
      navigate.toThread(threadId);
    } catch (error) {
      toast.error(errorText(error));
    }
  };
  return (
    <ResourceCreateButton
      label={text.newRoutine}
      shortLabel={text.newShort}
      icon="Repeat"
      templates={[]}
      templateGroups={[]}
      menuActions={bots
        .filter((bot) => !bot.hidden)
        .map((bot) => ({ label: bot.name, icon: "Bot", onSelect: () => void start(bot.id) }))}
      onCreate={() => navigate.toCompose({ focusPrompt: true, initialPrompt: text.anyCoworker })}
    />
  );
}

const RUN_VISUALS: Record<RoutineRunSummary["status"], { icon: IconName; className: string }> = {
  queued: { icon: "Clock", className: "text-muted-foreground" },
  running: { icon: "Loading", className: "animate-spin text-muted-foreground" },
  failed: { icon: "CircleX", className: "text-destructive-text" },
  timed_out: { icon: "CircleX", className: "text-destructive-text" },
  skipped: { icon: "ArrowTurnForward", className: "text-subtle-foreground" },
  succeeded: { icon: "CircleCheck", className: "text-success" },
};

function runDuration(run: RoutineRunSummary): string | null {
  if (run.finishedAt === null || run.startedAt === null) return null;
  const seconds = (run.finishedAt - run.startedAt) / 1000;
  if (seconds < 0) return null;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.round(seconds / 60)} min`;
}

function RunRow({
  run,
  onOpenThread,
}: {
  run: RoutineRunSummary;
  onOpenThread: (threadId: string) => void;
}) {
  const visual = RUN_VISUALS[run.status];
  const label = text.runStatus[run.status];
  const running = run.status === "running";
  const duration = runDuration(run);
  const note = run.skipReason ?? run.error;
  const openable = run.threadId !== null;
  const RowTag = openable ? "button" : "div";
  return (
    <div className="overflow-hidden rounded-compact">
      <RowTag
        {...(openable
          ? { type: "button" as const, onClick: () => onOpenThread(run.threadId!) }
          : {})}
        className={cn(
          "group/run flex w-full min-w-0 items-center gap-2.5 rounded-compact px-2 py-1.5 text-left",
          openable &&
            "cursor-pointer hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default",
          running && "bg-surface-recessed/40",
        )}
      >
        <span role="img" aria-label={label} className="inline-flex shrink-0">
          <Icon name={visual.icon} className={cn("size-3.5", visual.className)} aria-hidden />
        </span>
        <span
          className={cn(
            "min-w-0 shrink-0 text-sm",
            running ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {RUN_TIME.format(new Date(run.at))}
        </span>
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-xs",
            running ? "text-muted-foreground" : "text-subtle-foreground",
          )}
        >
          {running ? `${label}…` : (duration ?? label)}
          {note ? ` · ${note}` : ""}
        </span>
        {openable ? (
          <Icon
            name="ChevronRight"
            className="size-3.5 shrink-0 text-subtle-foreground opacity-0 transition-opacity group-hover/run:opacity-100 group-focus-visible/run:opacity-100"
            aria-hidden
          />
        ) : null}
      </RowTag>
    </div>
  );
}

const ev = text.events;

function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function Dot({ className }: { className: string }) {
  return <span aria-hidden className={cn("size-2 shrink-0 rounded-full", className)} />;
}

function Line({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 px-2 py-1.5 text-sm">
      {label === undefined ? null : (
        <span className="w-36 shrink-0 text-muted-foreground">{label}</span>
      )}
      {children}
    </div>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <div className="rounded-lg bg-surface-recessed px-3 py-2.5 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex min-w-0 items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-compact bg-background px-2 py-1.5 font-mono text-xs">
          {value}
        </code>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            void navigator.clipboard.writeText(value).then(
              () => toast.success(ev.copied),
              (error: unknown) => toast.error(errorText(error)),
            )
          }
        >
          <Icon name="Copy" className="size-3.5" aria-hidden />
          {ev.copy}
        </Button>
      </div>
    </div>
  );
}

function SenderKeyDialog({
  routineId,
  open,
  onOpenChange,
  onSaved,
}: {
  routineId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const save = useRpcMutation({ contract: botsRpc, method: "bots.v2.setRoutineSenderKey" });
  const [key, setKey] = useState("");
  const close = () => {
    setKey("");
    onOpenChange(false);
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !save.isPending) close();
      }}
    >
      <DialogContent>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate({ routineId, key }).then(
              () => {
                toast.success(ev.keySaved);
                onSaved();
                close();
              },
              (error: unknown) => toast.error(errorText(error)),
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>{ev.keyTitle}</DialogTitle>
            <DialogDescription>{ev.keyDescription}</DialogDescription>
          </DialogHeader>
          <Field id="routine-sender-key" label={ev.keyLabel}>
            <Input
              id="routine-sender-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              required
              maxLength={200}
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={save.isPending} onClick={close}>
              {ev.cancel}
            </Button>
            <Button type="submit" disabled={save.isPending || key.trim() === ""}>
              {ev.keySave}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// A batch's first event says what became of its run; a task opens only once
// it has one.
function eventLabel({ opened, run, batch }: RoutineEvents["recent"][number]): string {
  if (!opened) return ev.joined;
  if (run === null || run.threadId !== null) return ev.opened(batch);
  return ev.batch(text.runStatus[run.status], batch);
}

// An event routine's trigger, what came in and what it started. Its address
// and a key 1ma made are shown once, right after they are made.
function EventSections({
  routineId,
  inSetup,
  events,
  onOpenThread,
}: {
  routineId: string;
  inSetup: boolean;
  events: RoutineEvents;
  onOpenThread: (threadId: string) => void;
}) {
  const renew = useRpcMutation({ contract: botsRpc, method: "bots.v2.newRoutineAddress" });
  const [issued, setIssued] = useState<{ address: string; key: string | null } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [keyOpen, setKeyOpen] = useState(false);
  const makeAddress = () =>
    renew.mutate({ routineId }).then(
      ({ address, key, left }) => {
        if (left.length > 0) toast.warning(ev.githubLeft(left));
        setIssued(address === null ? null : { address, key });
        setConfirming(false);
      },
      (error: unknown) => toast.error(errorText(error)),
    );
  const trigger = (
    <ResourceActivitySection label={ev.whenItRuns}>
      <ResourceDetailCollection className="divide-border/60">
        {inSetup ? null : (
          <>
            <Line label={ev.conditions}>
              <span className="min-w-0 flex-1 break-words" data-event-conditions="">
                {events.conditions || ev.always}
              </span>
            </Line>
            <Line label={ev.sees}>
              <span className="min-w-0 flex-1 break-words" data-event-fields="">
                {events.fields.length === 0 ? ev.seesNothing : events.fields.join(", ")}
              </span>
            </Line>
            <Line label={ev.limit}>
              <span className="min-w-0 flex-1 truncate">{ev.perHour(events.maxPerHour)}</span>
            </Line>
          </>
        )}
        <Line label={ev.address}>
          <span className="min-w-0 flex-1 truncate">
            {events.addressIssuedAt === null
              ? ev.noAddress
              : ev.issued(RUN_TIME.format(new Date(events.addressIssuedAt)))}
          </span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={renew.isPending}
            onClick={() => (events.addressIssuedAt === null ? makeAddress() : setConfirming(true))}
          >
            {ev.newAddress}
          </Button>
        </Line>
        <Line label={ev.signature}>
          {events.github === null ? (
            <>
              <span className="min-w-0 flex-1 truncate">
                {events.signature === "github" ? null : ev.signatureOf[events.signature]}
              </span>
              <Button type="button" variant="outline" size="sm" onClick={() => setKeyOpen(true)}>
                {events.signature === "imported" ? ev.replaceKey : ev.addKey}
              </Button>
            </>
          ) : (
            <span className="min-w-0 flex-1 truncate" data-event-github="">
              {ev.github(events.github.repo, events.github.events)}
            </span>
          )}
        </Line>
      </ResourceDetailCollection>
      {issued === null ? null : (
        <div className="mt-2 flex flex-col gap-2 rounded-lg bg-surface-recessed p-3">
          <CopyField label={ev.address} value={issued.address} />
          {issued.key === null ? null : <CopyField label={ev.signingKey} value={issued.key} />}
          <span className="text-xs text-muted-foreground">{ev.shownOnce}</span>
        </div>
      )}
      <ConfirmDeleteDialog
        open={confirming}
        onOpenChange={(open) => {
          if (!open && !renew.isPending) setConfirming(false);
        }}
      >
        <ConfirmDeleteDialogContent
          title={ev.newAddressTitle}
          description={events.github === null ? ev.newAddressConfirm : ev.newAddressConfirmGitHub}
          confirmLabel={ev.newAddress}
          pending={renew.isPending}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void makeAddress()}
        />
      </ConfirmDeleteDialog>
      <SenderKeyDialog
        routineId={routineId}
        open={keyOpen}
        onOpenChange={setKeyOpen}
        onSaved={() => setIssued((shown) => (shown === null ? null : { ...shown, key: null }))}
      />
    </ResourceActivitySection>
  );
  if (inSetup)
    return (
      <>
        <Note>
          {events.setupUntil !== null
            ? ev.setup(
                events.samples.length,
                events.samplesMax,
                RUN_TIME.format(new Date(events.setupUntil)),
              )
            : ev.setupOver}
        </Note>
        {events.samples.length === 0 ? null : (
          <ResourceActivitySection label={ev.samples}>
            <ResourceDetailCollection className="divide-border/60">
              {events.samples.map((sample) => (
                <Line key={sample.id}>
                  <Dot className="bg-[var(--chart-1)]" />
                  <span className="shrink-0">{RUN_TIME.format(new Date(sample.at))}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground">
                    {ev.sample(sample.contentType, sizeOf(sample.size), sample.fields)}
                  </span>
                </Line>
              ))}
            </ResourceDetailCollection>
          </ResourceActivitySection>
        )}
        {trigger}
      </>
    );
  return (
    <>
      {trigger}
      <ResourceActivitySection label={ev.recent}>
        <ResourceDetailCollection className="divide-border/60">
          {events.recent.map((event) => {
            const threadId = event.opened ? (event.run?.threadId ?? null) : null;
            const body = (
              <>
                <Dot className={event.opened ? "bg-success" : "bg-muted-foreground/50"} />
                <span className="shrink-0 text-sm">{RUN_TIME.format(new Date(event.at))}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground">
                  {eventLabel(event)}
                </span>
              </>
            );
            return threadId === null ? (
              <div key={event.id} className="flex min-w-0 items-center gap-2.5 px-2 py-1.5">
                {body}
              </div>
            ) : (
              <button
                key={event.id}
                type="button"
                onClick={() => onOpenThread(threadId)}
                className="group/run flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-compact px-2 py-1.5 text-left hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {body}
                <Icon
                  name="ChevronRight"
                  className="size-3.5 shrink-0 text-subtle-foreground opacity-0 transition-opacity group-hover/run:opacity-100 group-focus-visible/run:opacity-100"
                  aria-hidden
                />
              </button>
            );
          })}
          {events.recent.length === 0 ? (
            <Line>
              <span className="text-muted-foreground">{ev.noEvents}</span>
            </Line>
          ) : null}
          <Line>
            <Dot className="bg-muted-foreground" />
            <span className="shrink-0">{ev.today}</span>
            <span className="min-w-0 flex-1 truncate text-xs text-subtle-foreground">
              {ev.counts(events.today.filtered, events.today.duplicate, events.today.over)}
            </span>
          </Line>
        </ResourceDetailCollection>
      </ResourceActivitySection>
    </>
  );
}

function RoutineDetailView({
  routine,
  bot,
  actions,
}: {
  routine: RoutineDetail;
  bot: BotSummary | undefined;
  actions: ReturnType<typeof useRoutineActions>;
}) {
  const coworker = bot?.name ?? routine.botId;
  return (
    <ResourceDetailPage
      leading={bot ? <BotLook bot={bot} /> : undefined}
      title={routine.name}
      metadata={<RoutineMetadata routine={routine} coworker={coworker} />}
      lifecycleControl={
        <LifecycleControl
          routine={routine}
          disabled={actions.pending}
          onCheckedChange={(enabled) => void actions.changeEnabled(routine.id, enabled)}
        />
      }
      overflowMenu={
        <ActionsMenu
          routine={routine}
          pending={actions.pending}
          onRunNow={() => void actions.runNow(routine.id)}
          onPause={() => void actions.changeEnabled(routine.id, false)}
          onDelete={() => actions.requestDelete(routine)}
        />
      }
    >
      <ResourceDetailStack>
        <ResourceDefinitionSection label={text.whatToDo}>
          <ResourcePromptPreview
            disabled
            context={[
              { label: <OptionDisplay label={text.coworker} value={coworker} /> },
              {
                label: (
                  <OptionDisplay
                    label={text.project}
                    value={routine.project ?? text.noProject}
                    leading={<Icon name="Folder" className="size-3.5 shrink-0" aria-hidden />}
                  />
                ),
              },
              { label: <OptionDisplay label={text.model} value={routine.model ?? text.noModel} /> },
              {
                label: (
                  <OptionDisplay
                    label={text.timeLimit}
                    value={text.minutes(routine.timeLimitMinutes)}
                  />
                ),
              },
            ]}
          >
            {routine.message}
          </ResourcePromptPreview>
        </ResourceDefinitionSection>
        {routine.events === null ? null : (
          <EventSections
            routineId={routine.id}
            inSetup={routine.inSetup}
            events={routine.events}
            onOpenThread={(threadId) => actions.navigate.toThread(threadId)}
          />
        )}
        <ResourceActivitySection label={text.runs}>
          {routine.runs.length === 0 ? (
            <ResourceDetailCollection>
              <div className="flex min-w-0 flex-col items-center gap-2 px-2 py-3 text-center text-sm">
                <span className="text-muted-foreground">{text.noRuns}</span>
                {routine.onEvent ? null : (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={actions.pending || !isOn(routine)}
                    onClick={() => void actions.runNow(routine.id)}
                  >
                    <Icon name="Play" className="size-3.5" aria-hidden />
                    {text.runNow}
                  </Button>
                )}
              </div>
            </ResourceDetailCollection>
          ) : (
            <ResourceDetailCollection className="divide-border/60">
              {routine.runs.map((run) => (
                <RunRow
                  key={run.id}
                  run={run}
                  onOpenThread={(threadId) => actions.navigate.toThread(threadId)}
                />
              ))}
            </ResourceDetailCollection>
          )}
        </ResourceActivitySection>
      </ResourceDetailStack>
    </ResourceDetailPage>
  );
}

export function RoutinePage({ routineId }: { routineId: string }) {
  const query = useRpcQuery({ contract: botsRpc, method: "bots.v2.routine", input: { routineId } });
  const bots = useRpcQuery({ contract: botsRpc, method: "bots.v2.list", input: {} }).data?.bots;
  const actions = useRoutineActions();
  const toList = () => actions.navigate.toPluginPanel(PANEL_PATH, { subPath: "routines" });
  if (query.error)
    return (
      <ResourceListState
        state="error"
        message={text.unavailable}
        layout="detail"
        onRetry={() => void query.refetch()}
      />
    );
  if (!query.data)
    return (
      <DelayedLoading>
        <ResourceListState state="loading" message={text.loading} layout="detail" />
      </DelayedLoading>
    );
  return (
    <>
      <RoutineDetailView
        routine={query.data}
        bot={bots?.find((bot) => bot.id === query.data!.botId)}
        actions={actions}
      />
      {actions.deleteDialog(toList)}
    </>
  );
}

// The line on a bot's page: how many routines it has, and the way to them.
export function CoworkerRoutinesLine({ botId }: { botId: string }) {
  const navigate = useBbNavigate();
  const routines = useRpcQuery({ contract: botsRpc, method: "bots.v2.routines", input: { botId } })
    .data?.routines;
  if (routines === undefined) return null;
  const count = routines.length;
  return (
    <p className="flex items-center gap-2 text-sm">
      <span>{text.ofCoworker(count)}</span>
      <Button
        type="button"
        variant="link"
        size="sm"
        className={cn("h-auto p-0", TEXT_ACTION_CLASS)}
        onClick={() => navigate.toPluginPanel(PANEL_PATH, { subPath: `routines/${botId}` })}
      >
        {text.showAll}
      </Button>
    </p>
  );
}

// The line of a routine in a task's Info: when it runs, then what it is doing
// or its next time, as on the Routines page.
function routineContext(routine: RoutineSummary): string {
  const state = routineState(routine);
  const when = routine.onEvent ? text.onEvent : routine.schedule;
  const then =
    state ??
    (routine.onEvent
      ? routine.lastEventAt === null
        ? null
        : text.lastEvent(RUN_TIME.format(new Date(routine.lastEventAt)))
      : routine.nextRunAt === null
        ? null
        : text.nextAt(RUN_TIME.format(new Date(routine.nextRunAt))));
  return then === null ? when : `${when} · ${then}`;
}

function InfoRoutineRow({
  routine,
  actions,
}: {
  routine: RoutineSummary;
  actions: ReturnType<typeof useRoutineActions>;
}) {
  const [pending, setPending] = useState(false);
  return (
    <InfoListRow
      leading={<Icon name={routine.onEvent ? "Zap" : "DateTime"} className="size-3" aria-hidden />}
      leadingLabel={routine.onEvent ? text.onEvent : text.schedule}
      name={routine.name}
      title={routine.name}
      context={routineContext(routine)}
      onSelect={() =>
        actions.navigate.toPluginPanel(PANEL_PATH, { subPath: routineRoute(routine.id) })
      }
      trailing={
        // Above the row's own full-width open button, as bb lifts its row controls.
        <span className="relative z-10 flex shrink-0">
          <LifecycleControl
            routine={routine}
            disabled={pending}
            onCheckedChange={(enabled) => {
              setPending(true);
              void actions.changeEnabled(routine.id, enabled).finally(() => setPending(false));
            }}
          />
        </span>
      }
    />
  );
}

// The routines of a task's bot, in the task's Info; nothing for a task with no
// bot or a bot with no routines.
export function ThreadRoutinesSection({ threadId }: ExperimentalThreadInfoProps) {
  const member = useRpcKeyedQuery({
    contract: botsRpc,
    method: "bots.v2.forThreads",
    keys: [threadId],
  }).data?.[threadId];
  const botId = member?.botId ?? null;
  const routines = useRpcQuery({
    contract: botsRpc,
    method: "bots.v2.routines",
    input: { botId: botId ?? "" },
    enabled: botId !== null,
  }).data?.routines;
  const actions = useRoutineActions();
  if (botId === null || routines === undefined || routines.length === 0) return null;
  return (
    <InfoSection label={text.tab} count={routines.length}>
      <InfoList
        items={routines}
        getKey={(routine) => routine.id}
        renderItem={(routine) => <InfoRoutineRow routine={routine} actions={actions} />}
      />
      <Button
        type="button"
        variant="link"
        size="sm"
        className={cn("h-auto self-start p-0", TEXT_ACTION_CLASS)}
        onClick={() => actions.navigate.toPluginPanel(PANEL_PATH, { subPath: `routines/${botId}` })}
      >
        {text.showAll}
      </Button>
    </InfoSection>
  );
}
