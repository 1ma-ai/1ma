import { useId, useMemo, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { DndContext, useDroppable, type DragEndEvent, type DragStartEvent } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { getEventCoordinates } from "@dnd-kit/utilities";
import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useRpcMutation as useRpcMutation,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
} from "@/components/ui/coarse-pointer-sizing";
import {
  ConfirmDeleteDialog,
  ConfirmDeleteDialogContent,
} from "@/components/ui/confirm-delete-dialog";
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { LIST_HOVER_TRANSITION } from "@/components/ui/motion";
import { RenameDialog, useNameValidation } from "@/components/ui/rename-dialog";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
  SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE,
  SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
} from "@/components/ui/sidebar-hover-actions";
import {
  SIDEBAR_CONTROL_BUTTON_CLASS,
  SIDEBAR_CONTROL_PRIMARY_BUTTON_CLASS,
  SIDEBAR_GROUP_TEXT_CLASS,
  SIDEBAR_ROW_BASE_CLASS,
  getSidebarThreadRowPaddingLeft,
} from "@/components/ui/sidebar-row-classes";
import { useSidebarSortable } from "@/components/ui/sortable-motion";
import { useSidebarReorderDnd } from "@/components/ui/use-sidebar-reorder-dnd";
import { cn } from "@/lib/utils";
import { SidebarTouchSensor } from "../app/dnd/sidebarTouchSensor.js";
import {
  NO_HIDDEN_THREADS,
  useHiddenThreadsStatus,
  usePluginThreadRowStatusForThreads,
} from "../app/list/groupRollups.js";
import { SidebarChildToggleChevron } from "../app/rows/SidebarChildToggleChevron.js";
import { SidebarRowControls } from "../app/rows/SidebarRowControls.js";
import { getMutationErrorMessage } from "../app/ui/mutation-errors.js";
import { botsRpc, type Arrangement, type BotSection, type BotSummary } from "./bots/contract.js";
import { SECTION_NAME_MAX } from "./bots/limits.js";
import {
  MAIN_DROP_ID,
  arrangementOf,
  botDragId,
  coworkerCollisions,
  coworkerGroups,
  dropMove,
  moved,
  parseDragId,
  sameArrangement,
  sectionDragId,
  type DragItem,
} from "./coworker-arrangement.js";
import { strings } from "./strings.js";
import { BOTS_PLUGIN_ID } from "./use-bots.js";

export type CoworkerSortable = ReturnType<typeof useSidebarSortable>;

// Whether a bot is dropped below the middle of the bot's own row,
// not of its whole block: either one may show its threads.
function droppedBelow({ activatorEvent, delta }: DragEndEvent, botId: string): boolean {
  const start = activatorEvent === null ? null : getEventCoordinates(activatorEvent);
  const row = [...document.querySelectorAll("[data-bot-id]")]
    .find((element) => element.getAttribute("data-bot-id") === botId)
    ?.querySelector("[data-1ma-bot-row]");
  if (start === null || row == null) return false;
  const { top, height } = row.getBoundingClientRect();
  return start.y + delta.y > top + height / 2;
}

export const sectionCollapseKey = (sectionId: string) => `section:${sectionId}`;

interface CoworkerListProps {
  bots: readonly BotSummary[];
  sections: readonly BotSection[];
  collapsed: readonly string[];
  onToggle: (key: string) => void;
  threadsOf: (bot: BotSummary) => readonly PluginSidebarThread[];
  renderBot: (bot: BotSummary, sortable: CoworkerSortable) => ReactNode;
}

// The bots shown in the sidebar: the main list without a header, then
// the sections. Bots and sections are dragged into place, and every
// drop sends the whole arrangement with the one it was made on.
export function CoworkerList({
  bots,
  sections,
  collapsed,
  onToggle,
  threadsOf,
  renderBot,
}: CoworkerListProps) {
  const arrange = useRpcMutation({
    contract: botsRpc,
    pluginId: BOTS_PLUGIN_ID,
    method: "bots.v2.arrange",
  });
  const current = useMemo(() => arrangementOf(bots, sections), [bots, sections]);
  // A drop shows at once and stays until the list reads the change.
  const [pending, setPending] = useState<{ next: Arrangement; seen: Arrangement } | null>(null);
  const waiting = pending !== null && sameArrangement(current, pending.seen);
  if (pending !== null && !waiting && !arrange.isPending) setPending(null);
  const shown = waiting ? pending.next : current;
  const visible = useMemo(() => bots.filter((bot) => !bot.hidden), [bots]);
  const groups = coworkerGroups(shown, visible, sections);
  const [dragging, setDragging] = useState<DragItem["kind"] | null>(null);

  const drop = (event: DragEndEvent) => {
    setDragging(null);
    const { active, over } = event;
    const target = parseDragId(over?.id);
    const move = dropMove(
      shown,
      active.id,
      over?.id,
      () => target?.kind === "bot" && droppedBelow(event, target.id),
    );
    if (move === null) return;
    const next = moved(shown, move);
    if (sameArrangement(next, shown)) return;
    setPending({ next, seen: current });
    arrange.mutate({ arrangement: next, seen: current }).catch((error: unknown) => {
      setPending(null);
      toast.error(getMutationErrorMessage({ error, fallbackMessage: strings.arrangeFailed }));
    });
  };
  const dnd = useSidebarReorderDnd({
    onDragStart: ({ active }: DragStartEvent) => setDragging(parseDragId(active.id)?.kind ?? null),
    onDragCancel: () => setDragging(null),
    onDragEnd: drop,
    collisionDetection: coworkerCollisions,
    touchSensor: SidebarTouchSensor,
  });
  const locked = pending !== null;
  const [main, ...rest] = groups;
  const botsOf = (group: readonly BotSummary[]) =>
    group.map((bot) => (
      <SortableCoworker key={bot.id} bot={bot} disabled={locked} render={renderBot} />
    ));
  return (
    <DndContext {...dnd.dndContextProps}>
      <div onClickCapture={dnd.onClickCapture}>
        <MainList showDrop={dragging === "bot" && main!.bots.length === 0}>
          <SortableContext
            items={main!.bots.map((bot) => botDragId(bot.id))}
            strategy={verticalListSortingStrategy}
          >
            {botsOf(main!.bots)}
          </SortableContext>
        </MainList>
        <SortableContext
          items={rest.map((group) => sectionDragId(group.section!.id))}
          strategy={verticalListSortingStrategy}
        >
          {rest.map(({ section, bots: inSection }) => (
            <CoworkerSection
              key={section!.id}
              section={section!}
              disabled={locked}
              collapsed={collapsed.includes(sectionCollapseKey(section!.id))}
              onToggle={() => onToggle(sectionCollapseKey(section!.id))}
              collapsedThreads={inSection.flatMap(threadsOf)}
            >
              <SortableContext
                items={inSection.map((bot) => botDragId(bot.id))}
                strategy={verticalListSortingStrategy}
              >
                {botsOf(inSection)}
              </SortableContext>
            </CoworkerSection>
          ))}
        </SortableContext>
      </div>
    </DndContext>
  );
}

function SortableCoworker({
  bot,
  disabled,
  render,
}: {
  bot: BotSummary;
  disabled: boolean;
  render: CoworkerListProps["renderBot"];
}) {
  const sortable = useSidebarSortable({ id: botDragId(bot.id), disabled });
  return render(bot, sortable);
}

function MainList({ showDrop, children }: { showDrop: boolean; children: ReactNode }) {
  const { setNodeRef, isOver } = useDroppable({ id: MAIN_DROP_ID });
  return (
    <div ref={setNodeRef} className="space-y-0.5" data-1ma-coworker-main="">
      {children}
      {showDrop ? (
        <div
          className={cn(
            SIDEBAR_ROW_BASE_CLASS,
            COARSE_POINTER_ROW_HEIGHT_CLASS,
            "border border-dashed border-sidebar-border text-xs",
            SIDEBAR_GROUP_TEXT_CLASS,
            isOver && "bg-sidebar-accent",
          )}
          style={{ paddingLeft: getSidebarThreadRowPaddingLeft(0) }}
        >
          {strings.outOfSections}
        </div>
      ) : null}
    </div>
  );
}

function CoworkerSection({
  section,
  disabled,
  collapsed,
  onToggle,
  collapsedThreads,
  children,
}: {
  section: BotSection;
  disabled: boolean;
  collapsed: boolean;
  onToggle: () => void;
  collapsedThreads: readonly PluginSidebarThread[];
  children: ReactNode;
}) {
  const {
    dragBindings: { attributes, listeners, setActivatorNodeRef },
    isOver,
    setNodeRef,
    style,
  } = useSidebarSortable({ id: sectionDragId(section.id), disabled });
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const rename = useRpcMutation({
    contract: botsRpc,
    pluginId: BOTS_PLUGIN_ID,
    method: "bots.v2.renameSection",
  });
  const remove = useRpcMutation({
    contract: botsRpc,
    pluginId: BOTS_PLUGIN_ID,
    method: "bots.v2.removeSection",
  });
  const pluginStatus = usePluginThreadRowStatusForThreads(collapsedThreads);
  const rollup = useHiddenThreadsStatus(
    collapsed ? collapsedThreads : NO_HIDDEN_THREADS,
    pluginStatus,
  );
  const showRollup = collapsed && (rollup.indicator !== "none" || rollup.rowStatus !== null);
  const status = <ThreadStatusGlyph indicator={rollup.indicator} rowStatus={rollup.rowStatus} />;
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="space-y-0.5"
      data-1ma-coworker-section={section.id}
    >
      <div
        ref={setActivatorNodeRef}
        {...attributes}
        {...(listeners ?? {})}
        data-sidebar-rename-row=""
        className={cn(
          SIDEBAR_HOVER_ACTIONS_ROW_CLASS,
          "relative",
          SIDEBAR_ROW_BASE_CLASS,
          LIST_HOVER_TRANSITION,
          SIDEBAR_GROUP_TEXT_CLASS,
          COARSE_POINTER_COMPACT_ROW_HEIGHT_CLASS,
          !disabled && "select-none",
          (menuOpen || isOver) && "bg-sidebar-accent text-sidebar-accent-foreground",
        )}
        style={{ paddingLeft: getSidebarThreadRowPaddingLeft(0) }}
      >
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          onClick={onToggle}
          className="absolute inset-0 rounded-compact outline-none"
        />
        <span className="pointer-events-none relative flex min-w-0 flex-1 items-center gap-1">
          <span className="min-w-0 truncate" title={section.name}>
            {section.name}
          </span>
          <span className="pointer-events-auto">
            <SidebarChildToggleChevron
              isCollapsed={collapsed}
              expandLabel={strings.expandSection(section.name)}
              collapseLabel={strings.collapseSection(section.name)}
              onToggle={onToggle}
            />
          </span>
        </span>
        {/* As in bb's section row: on hover the menu takes the status's place;
            without hover a folded section shows its status alone. */}
        {showRollup ? (
          <span
            data-sidebar-collapsed-activity-edge=""
            data-sidebar-hover-actions-open={menuOpen ? "true" : undefined}
            className={cn(
              "pointer-events-none absolute right-0 top-1/2 z-20 inline-flex -translate-y-1/2 items-center text-subtle-foreground [@media(hover:none)]:hidden",
              SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
            )}
          >
            {status}
          </span>
        ) : null}
        <span className="relative z-10 inline-flex shrink-0 items-center">
          {showRollup ? (
            <span className="pointer-events-none hidden shrink-0 items-center text-subtle-foreground [@media(hover:none)]:inline-flex">
              {status}
            </span>
          ) : null}
          <span
            data-sidebar-hover-actions-open={menuOpen ? "true" : undefined}
            data-sidebar-hover-actions-mobile={SIDEBAR_HOVER_ACTIONS_MOBILE_ALWAYS_VALUE}
            className={cn(
              SIDEBAR_HOVER_ACTIONS_CLASS,
              "inline-flex shrink-0 items-center",
              collapsed && "[@media(hover:none)]:hidden",
            )}
          >
            <SidebarRowControls primaryAction={null}>
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    aria-label={strings.sectionActions(section.name)}
                    className={SIDEBAR_CONTROL_BUTTON_CLASS}
                  >
                    <Icon name="MoreHorizontal" className={COARSE_POINTER_ICON_SIZE_CLASS} />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent side="right" align="start" sideOffset={8}>
                  <DropdownMenuItem onSelect={() => setRenaming(true)}>
                    <Icon name="Edit" />
                    {strings.renameSection}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(true)}>
                    <Icon name="Trash2" />
                    {strings.removeSection}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </SidebarRowControls>
          </span>
        </span>
      </div>
      {collapsed ? null : children}
      <SectionNameDialog
        open={renaming}
        onOpenChange={setRenaming}
        title={strings.renameSectionTitle}
        description={strings.renameSectionDescription}
        submitLabel={strings.saveSection}
        initialName={section.name}
        pending={rename.isPending}
        onSubmit={async (name) => {
          await rename.mutate({ sectionId: section.id, name });
          setRenaming(false);
        }}
      />
      <ConfirmDeleteDialog open={removing} onOpenChange={setRemoving}>
        {removing ? (
          <ConfirmDeleteDialogContent
            title={strings.removeSectionTitle}
            description={strings.removeSectionDescription(section.name)}
            confirmLabel={strings.removeSectionConfirm}
            pending={remove.isPending}
            onCancel={() => setRemoving(false)}
            onConfirm={() =>
              void remove.mutate({ sectionId: section.id }).then(
                () => setRemoving(false),
                (error: unknown) =>
                  toast.error(
                    getMutationErrorMessage({ error, fallbackMessage: strings.sectionFailed }),
                  ),
              )
            }
          />
        ) : null}
      </ConfirmDeleteDialog>
    </div>
  );
}

// The "+" of the Bots header: a new bot is made on the Bots
// page, a new section here.
export function CoworkersAddMenu({ icon, onNewBot }: { icon: IconName; onNewBot: () => void }) {
  const [creating, setCreating] = useState(false);
  const create = useRpcMutation({
    contract: botsRpc,
    pluginId: BOTS_PLUGIN_ID,
    method: "bots.v2.createSection",
  });
  return (
    <SidebarRowControls primaryAction={null}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={strings.add}
            className={SIDEBAR_CONTROL_PRIMARY_BUTTON_CLASS}
          >
            <Icon name={icon} className={COARSE_POINTER_ICON_SIZE_CLASS} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sideOffset={8}>
          <DropdownMenuItem onSelect={onNewBot}>
            <Icon name="Plus" />
            {strings.newBot}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setCreating(true)}>
            <Icon name="SectionAdd" />
            {strings.newSection}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <SectionNameDialog
        open={creating}
        onOpenChange={setCreating}
        title={strings.newSection}
        description={strings.newSectionDescription}
        submitLabel={strings.createSection}
        initialName=""
        pending={create.isPending}
        onSubmit={async (name) => {
          await create.mutate({ name });
          setCreating(false);
        }}
      />
    </SidebarRowControls>
  );
}

function SectionNameDialog({
  open,
  onOpenChange,
  ...content
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
} & SectionNameFormProps) {
  return (
    <RenameDialog open={open} onOpenChange={onOpenChange}>
      {(inputRef) => (open ? <SectionNameForm {...content} inputRef={inputRef} /> : null)}
    </RenameDialog>
  );
}

interface SectionNameFormProps {
  title: string;
  description: string;
  submitLabel: string;
  initialName: string;
  pending: boolean;
  // Throws when the name was not saved; the dialog then stays with the reason.
  onSubmit: (name: string) => Promise<void>;
}

function SectionNameForm({
  title,
  description,
  submitLabel,
  initialName,
  pending,
  onSubmit,
  inputRef,
}: SectionNameFormProps & { inputRef: RefObject<HTMLInputElement | null> }) {
  const inputId = useId();
  const [name, setName] = useState(initialName);
  const [failure, setFailure] = useState<string | null>(null);
  const { validationMessage, validate, clearMessage } = useNameValidation({
    emptyMessage: strings.sectionNameEmpty,
    maxLength: { limit: SECTION_NAME_MAX, message: strings.sectionNameTooLong(SECTION_NAME_MAX) },
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const trimmed = validate(name);
    if (trimmed === null) return;
    setFailure(null);
    onSubmit(trimmed).catch((error: unknown) =>
      setFailure(getMutationErrorMessage({ error, fallbackMessage: strings.sectionFailed })),
    );
  };
  const message = validationMessage ?? failure;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <form className="space-y-4" onSubmit={submit}>
        <div className="space-y-2">
          <Input
            ref={inputRef}
            id={inputId}
            aria-label={strings.sectionName}
            value={name}
            maxLength={SECTION_NAME_MAX}
            autoCapitalize="sentences"
            autoCorrect="off"
            spellCheck={false}
            disabled={pending}
            onChange={(event) => {
              setName(event.target.value);
              setFailure(null);
              clearMessage();
            }}
          />
          {message ? <p className="text-sm text-destructive-text">{message}</p> : null}
        </div>
        <DialogFooter>
          <Button type="submit" disabled={pending}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
