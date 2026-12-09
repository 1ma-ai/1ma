import { useMemo, useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { QuestionForm } from "@/components/ui/question-form";
import { strings } from "../../strings.js";
import { CARD_QUESTION, routineCardSchema } from "../routines/card.js";

// The owner's confirmation of a routine, drawn as bb's ask-user-question draws
// its cards: one question with one choice.
export function RoutineCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const parsed = useMemo(
    () => routineCardSchema.safeParse(interaction.payload),
    [interaction.payload],
  );
  const questions = useMemo(
    () =>
      parsed.success
        ? [
            {
              id: CARD_QUESTION,
              prompt: parsed.data.prompt,
              shortLabel: parsed.data.shortLabel,
              multiSelect: false,
              allowFreeText: false,
              required: true,
              options: parsed.data.options,
            },
          ]
        : [],
    [parsed],
  );
  const [busy, setBusy] = useState(false);
  if (!parsed.success) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-muted-foreground">{strings.routineCard.unreadable}</p>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            void cancel().catch(() => {});
          }}
        >
          {strings.routineCard.cancel}
        </Button>
      </div>
    );
  }
  return (
    <QuestionForm
      key={interaction.id}
      draftKey={`${interaction.threadId}:${interaction.id}`}
      questions={questions}
      disabled={busy}
      cancelDisabled={busy}
      onSubmit={(answers) => {
        setBusy(true);
        return submit({ answers }).finally(() => setBusy(false));
      }}
      onCancel={cancel}
    />
  );
}
