import { useMemo, useState } from "react";
import type { PluginPendingInteractionProps } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { QuestionForm } from "@/components/ui/question-form";
import { useQuestionFormHost } from "@/components/ui/question-form-host";
import { strings } from "../../strings.js";
import { CARD_QUESTION, routineCardSchema } from "../routines/card.js";

// The owner's confirmation of a routine, drawn as bb's ask-user-question draws
// its cards: one question with one choice.
export function RoutineCard({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  // A parent's card of child tasks cuts an option's details to one line; there
  // what Yes agrees to (full access too) is shown whole above the choice.
  const compact = useQuestionFormHost().density === "compact";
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
              options: compact
                ? parsed.data.options.map(({ value, label }, index) =>
                    index === 0 ? { value, label } : parsed.data.options[index]!,
                  )
                : parsed.data.options,
            },
          ]
        : [],
    [parsed, compact],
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
  const form = (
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
  if (!compact) return form;
  return (
    <div className="space-y-2">
      <p className="whitespace-pre-line break-words text-xs text-muted-foreground">
        {parsed.data.options[0].description}
      </p>
      {form}
    </div>
  );
}
