import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { targetFields } from "./contract.js";
import { MODEL_FAMILIES } from "./families.js";

const location = z.object({ attemptId: z.uuid(), repoPath: targetFields.repoPath });
export const reviewContract = defineRpcContract({
  prepareReview: {
    input: location.extend({
      head: z.string().regex(/^[a-f0-9]{40}$/),
      pr: z.number().int().positive(),
      ownerPaths: targetFields.ownerPaths,
    }),
    output: z.object({
      path: z.string(),
      ownerNeeded: z.boolean(),
      families: z.array(z.enum(MODEL_FAMILIES)).max(MODEL_FAMILIES.length),
    }),
  },
  removeReview: { input: location, output: z.null() },
});
