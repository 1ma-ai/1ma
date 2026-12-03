import { strings } from "../../1ma/strings.js";
import { useId, type FormEvent, type RefObject } from "react";
import { Button } from "./button";
import {
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./dialog";
import { Input } from "./input";
import { RenameDialog } from "./rename-dialog";
import {
  useRenameSession,
  type RenameController,
  type RenameSession,
} from "./inline-rename";

export function RenameSessionDialog({
  controller,
}: {
  controller: RenameController;
}) {
  const session = useRenameSession(controller);
  const open = session?.presentation === "dialog";
  return (
    <RenameDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) controller.cancel();
      }}
      shellClassName="max-w-[24rem] sm:gap-3 sm:p-5"
    >
      {(inputRef) =>
        session?.presentation === "dialog" ? (
          <RenameSessionDialogContent
            session={session}
            controller={controller}
            inputRef={inputRef}
          />
        ) : null
      }
    </RenameDialog>
  );
}

function RenameSessionDialogContent({
  session,
  controller,
  inputRef,
}: {
  session: RenameSession;
  controller: RenameController;
  inputRef: RefObject<HTMLInputElement | null>;
}) {
  const kindLabel = session.kind === "thread" ? strings.task : session.kind;
  const inputId = useId();
  const errorId = useId();
  const isPending = Boolean(session.pending);
  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void controller.save();
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Rename {kindLabel}</DialogTitle>
        <DialogDescription>
          Choose a new name for this {kindLabel}.
        </DialogDescription>
      </DialogHeader>
      <form className="space-y-3" onSubmit={handleSubmit}>
        <div className="space-y-1.5">
          <Input
            ref={inputRef}
            id={inputId}
            aria-label={session.label}
            aria-invalid={Boolean(session.error)}
            aria-describedby={session.error ? errorId : undefined}
            value={session.draft}
            placeholder={session.placeholder}
            autoCapitalize="sentences"
            autoCorrect="off"
            spellCheck={false}
            readOnly={isPending || session.cannotRetry}
            onChange={(event) => controller.change(event.target.value)}
          />
          {session.error ? (
            <p id={errorId} role="alert" className="text-sm text-destructive">
              {session.error}
            </p>
          ) : null}
        </div>
        <DialogFooter>
          {session.onClear && session.name ? (
            <Button
              type="button"
              variant="outline"
              disabled={isPending || session.cannotRetry}
              onClick={() => void controller.save(true)}
            >
              Clear custom name
            </Button>
          ) : null}
          <Button type="submit" disabled={isPending || session.cannotRetry}>
            Rename {kindLabel}
          </Button>
        </DialogFooter>
      </form>
    </>
  );
}
