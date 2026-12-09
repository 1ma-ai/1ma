import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./src/host-contract.js";
import { ghMerge, ghRead } from "./src/host-gh.js";
import { readTrainJournal } from "./src/host-journal.js";

import { inspectCheckout, checkoutOrigins } from "./src/host-checkouts.js";
import { releaseCommandStatus, releaseStartCommand } from "./src/release/host-command.js";
import {
  releaseChain,
  releaseContains,
  releaseDeployStart,
  releaseInstalled,
  releaseRange,
} from "./src/release/host-landing.js";
import {
  releaseCleanup,
  releasePrepare,
  releasePush,
  releaseReadRemote,
  releaseRevertCommit,
} from "./src/release/host-git.js";

import { reviewContract } from "./src/release/review-contract.js";
import { prepareReview, removeReview } from "./src/release/review-host.js";

export default experimental_defineHostEntry({
  contract: { ...hostContract, ...reviewContract },
  handlers: {
    prepareReview: (input, ctx) => prepareReview(input, ctx.signal),
    removeReview: (input, ctx) => removeReview(input, ctx.signal),
    inspectCheckout: ({ environmentPath, checkout }, ctx) =>
      inspectCheckout(environmentPath, checkout, ctx.signal),
    checkoutOrigins: ({ environmentPath }, ctx) => checkoutOrigins(environmentPath, ctx.signal),
    gh: (request, context) => ghRead(request, context.signal),
    ghMerge: (input, context) => ghMerge(input, context.signal),
    readJournal: async (_input, context) => readTrainJournal(context.experimental_paths.dataDir),
    releasePrepare: (input, context) =>
      releasePrepare(context.experimental_paths.dataDir, input, context.signal),
    releaseStartCommand: (input, context) =>
      releaseStartCommand(context.experimental_paths.dataDir, input),
    releaseCommandStatus: (input, context) =>
      releaseCommandStatus(context.experimental_paths.dataDir, input),
    releaseReadRemote: (input, context) => releaseReadRemote(input, context.signal),
    releasePush: (input, context) => releasePush(input, context.signal),
    releaseRevertCommit: (input, context) =>
      releaseRevertCommit(context.experimental_paths.dataDir, input, context.signal),
    releaseCleanup: (input, context) =>
      releaseCleanup(context.experimental_paths.dataDir, input, context.signal),
    releaseChain: (input, context) => releaseChain(input, context.signal),
    releaseContains: (input, context) => releaseContains(input, context.signal),
    releaseRange: (input, context) => releaseRange(input, context.signal),
    releaseInstalled: (input, context) => releaseInstalled(input, context.signal),
    releaseDeployStart: (input, context) =>
      releaseDeployStart(context.experimental_paths.dataDir, input, context.signal),
  },
});
