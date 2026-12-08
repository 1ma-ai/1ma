import { execFile } from "node:child_process";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import {
  GH_OUTPUT_LIMIT,
  type GhRequest,
  type GhResult,
  ghArgs,
  hostContract,
  splitIncluded,
} from "./src/host-contract.js";
import { readTrainJournal } from "./src/host-journal.js";

import { inspectCheckout, checkoutOrigins } from "./src/host-checkouts.js";
import { releaseCommandStatus, releaseStartCommand } from "./src/release/host-command.js";
import {
  releaseCleanup,
  releasePrepare,
  releasePush,
  releaseReadRemote,
  releaseRevertCommit,
} from "./src/release/host-git.js";

import { reviewContract } from "./src/release/review-contract.js";
import { prepareReview, removeReview } from "./src/release/review-host.js";

const GH_TIMEOUT_MS = 20_000;

function gh(request: GhRequest, signal: AbortSignal): Promise<GhResult> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      ghArgs(request),
      {
        signal,
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_OUTPUT_LIMIT,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      },
      (error, stdout, stderr) => {
        const included = splitIncluded(`${stdout}`);
        if (error || included === null || included.httpStatus >= 300) {
          const detail = `${stderr}`.trim().split("\n").slice(-3).join(" ").slice(0, 400);
          const head = error ? error.message.split("\n")[0] : "unexpected gh output";
          resolve({
            status: "error",
            message: `${head} ${detail}`.trim(),
            httpStatus: included?.httpStatus,
          });
          return;
        }
        resolve({ status: "ok", body: included.body, httpStatus: included.httpStatus });
      },
    );
  });
}

export default experimental_defineHostEntry({
  contract: { ...hostContract, ...reviewContract },
  handlers: {
    prepareReview: (input, ctx) => prepareReview(input, ctx.signal),
    removeReview: (input, ctx) => removeReview(input, ctx.signal),
    inspectCheckout: ({ environmentPath, checkout }, ctx) =>
      inspectCheckout(environmentPath, checkout, ctx.signal),
    checkoutOrigins: ({ environmentPath }, ctx) => checkoutOrigins(environmentPath, ctx.signal),
    gh: async (request, context) => gh(request, context.signal),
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
  },
});
