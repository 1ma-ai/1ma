import { useEffect, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { releasePanelStrings as text } from "../../strings.js";
import {
  releasesRpcContract,
  type ReleaseAction,
  type ReleaseTargetView,
} from "./panel-contract.js";
import { Button } from "../../components/ui/button.js";

export const RELEASES_PANEL_PATH = "releases";

function useClock(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

function Target({
  target,
  act,
  busy,
  now,
}: {
  target: ReleaseTargetView;
  act: (action: ReleaseAction) => void;
  busy: boolean;
  now: number;
}) {
  const id = target.id;
  return (
    <section className="space-y-2 rounded-lg border p-3">
      <header className="flex flex-wrap items-center gap-2">
        <h2 className="font-medium">{target.repo}</h2>
        <span className="text-xs text-muted-foreground">
          {target.id} · {target.mode === "live" ? text.live : text.shadow}
        </span>
        {target.held ? <span className="text-xs text-destructive-text">{text.held}</span> : null}
        <span className="ml-auto flex gap-2">
          {target.held ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => act({ action: "continue", targetId: id })}
            >
              {text.continue}
            </Button>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => act({ action: "stop", targetId: id })}
            >
              {text.stop}
            </Button>
          )}
        </span>
      </header>
      {target.problem === null ? null : (
        <p className="text-xs text-destructive-text">{target.problem}</p>
      )}
      {target.holdReason === null ? null : (
        <p className="text-xs text-destructive-text">{target.holdReason}</p>
      )}
      {target.landing === "github" ? null : (
        <>
          <p className="text-xs">
            {target.run === null
              ? text.noRun
              : `${text.running(target.run.step, Math.max(0, Math.floor((now - target.run.stepStartedAt) / 60000)))} · ${target.run.prs.map((pr) => `#${pr}`).join(", ")}`}
          </p>
          {target.lastRun === null ? null : (
            <p className="flex flex-wrap items-center gap-2 text-xs">
              <span>{text.lastRun(target.lastRun.outcome ?? "", target.lastRun.detail)}</span>
              {target.lastRun.canRetry ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    target.lastRun &&
                    act({ action: "retry_run", targetId: id, attemptId: target.lastRun.attemptId })
                  }
                >
                  {text.retry}
                </Button>
              ) : null}
            </p>
          )}
          <p className="text-xs text-muted-foreground">{text.published(target.publishedSha)}</p>
        </>
      )}
      {target.waiting === null && !target.canRetryLanding ? null : (
        <p className="flex flex-wrap items-center gap-2 text-xs">
          {target.waiting === null ? null : <span>{target.waiting}</span>}
          {target.canRetryLanding ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => act({ action: "retry", targetId: id })}
            >
              {text.retry}
            </Button>
          ) : null}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{text.lastPass(target.lastPassAt)}</p>
      <h3 className="text-xs font-medium">{text.queue}</h3>
      {target.queue.length === 0 ? (
        <p className="text-xs text-muted-foreground">{text.queueEmpty}</p>
      ) : (
        <ul className="space-y-1">
          {target.queue.map((row) => {
            const ref = { targetId: id, pr: row.pr, head: row.head };
            const families = text.families(row);
            return (
              <li key={row.pr} className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-mono">
                  #{row.pr} {row.head.slice(0, 10)}
                </span>
                <span>{text.review[row.review] ?? row.review}</span>
                {families === null ? null : (
                  <span className="text-muted-foreground">{families}</span>
                )}
                {row.attention === null ? null : (
                  <span className="text-muted-foreground">{row.attention}</span>
                )}
                {row.helperThreadId === null ? null : (
                  <span className="text-muted-foreground">{text.helperStarted}</span>
                )}
                {row.canRetry ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => act({ action: "retry_review", ...ref })}
                  >
                    {text.retry}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ReleasesPanel() {
  const query = experimental_useRpcQuery({
    contract: releasesRpcContract,
    method: "releases.v1.view",
    input: {},
  });
  const mutation = experimental_useRpcMutation({
    contract: releasesRpcContract,
    method: "releases.v1.act",
  });
  const [problem, setProblem] = useState<string | null>(null);
  const [reply, setReply] = useState<string | null>(null);
  const now = useClock(30000);
  const busy = mutation.isPending;
  const act = (action: ReleaseAction) => {
    setProblem(null);
    setReply(null);
    mutation.mutate(action).then(
      (result) => {
        setProblem(result.refusal === null ? null : text.refused(result.refusal));
        setReply(result.reply ?? null);
      },
      () => setProblem(text.refused("failed")),
    );
  };
  const view = query.data;
  return (
    <div className="space-y-3 p-4 text-sm">
      <h1 className="text-base font-semibold">{text.title}</h1>
      {problem === null ? null : <p className="text-xs text-destructive-text">{problem}</p>}
      {reply === null ? null : <p className="text-xs">{reply}</p>}
      {view === undefined ? (
        query.error ? (
          <p className="text-xs text-destructive-text">{text.loadFailed}</p>
        ) : null
      ) : (
        <>
          {view.control ? null : <p className="text-xs text-muted-foreground">{text.notControl}</p>}
          {view.targets.length === 0 ? (
            <p className="text-xs text-muted-foreground">{text.empty}</p>
          ) : (
            view.targets.map((target) => (
              <Target key={target.id} target={target} act={act} busy={busy} now={now} />
            ))
          )}
        </>
      )}
    </div>
  );
}
