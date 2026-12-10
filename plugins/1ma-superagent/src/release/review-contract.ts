import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { targetSchema } from "./contract.js";

const location = z.object({ attemptId: z.uuid(), repoPath: targetSchema.shape.macRepoPath });
export const reviewContract = defineRpcContract({
  prepareReview: {
    input: location.extend({
      head: z.string().regex(/^[a-f0-9]{40}$/),
      pr: z.number().int().positive(),
      ownerPaths: targetSchema.shape.ownerPaths,
    }),
    output: z.object({
      path: z.string(),
      ownerNeeded: z.boolean(),
      trailers: z.array(z.string().max(2000)).max(10000),
    }),
  },
  removeReview: { input: location, output: z.null() },
});
