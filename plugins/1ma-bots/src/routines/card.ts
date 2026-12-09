import { z } from "zod";

// The owner's confirmation of a routine an agent set up, drawn in the task
// that asked by the app's pendingInteraction slot of this id.
export const ROUTINE_CARD = "routine-confirmation";
export const CARD_QUESTION = "routine";
export const CARD_YES = "yes";
export const CARD_NO = "no";

const optionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
});

export const routineCardSchema = z.object({
  prompt: z.string().min(1),
  shortLabel: z.string().min(1),
  options: z.tuple([optionSchema, optionSchema]),
});
export type RoutineCard = z.infer<typeof routineCardSchema>;

export const routineAnswerSchema = z.object({
  answers: z.record(
    z.string(),
    z.object({ selected: z.array(z.string()), freeText: z.string().optional() }),
  ),
});

export const isConfirmed = (value: unknown) =>
  routineAnswerSchema.safeParse(value).data?.answers[CARD_QUESTION]?.selected[0] === CARD_YES;
