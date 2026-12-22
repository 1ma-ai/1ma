// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import type { QuestionFormHost } from "@/components/ui/question-form-host";
import { RoutineCard } from "./routine-card.js";

const host = vi.hoisted(() => ({
  density: "default" as "compact" | "default",
  promptShownAbove: null as string | null,
}));
// Only bb's host is a stand-in: the rule that shows a question once is the real one.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_useQuestionFormHost: (): QuestionFormHost => ({
    density: host.density,
    promptShownAbove: host.promptShownAbove,
    isPlainText: () => true,
    shortcuts: new Map(),
    actionShortcuts: new Map() as never,
    registerChoiceHandler: () => () => {},
    registerActionHandler: () => () => {},
  }),
}));
installTestPluginRuntime();
afterEach(() => {
  cleanup();
  host.promptShownAbove = null;
});

const DETAILS =
  "Marketer · Site · gpt · full\nTasks with full access: they run commands without asking.\nAt most 10 times an hour.";

function card() {
  const props = {
    interaction: {
      id: "int_1",
      threadId: "thr_setup",
      payload: {
        prompt: "Turn on «New leads»?",
        shortLabel: "Event",
        options: [
          { value: "yes", label: "Turn on", description: DETAILS },
          { value: "no", label: "Keep off", description: "Nothing changes." },
        ],
      },
    },
    submit: vi.fn(async () => {}),
    cancel: vi.fn(async () => {}),
  } as unknown as PluginSdkApp.PluginPendingInteractionProps;
  render(<RoutineCard {...props} />);
}

describe("a routine's card", () => {
  it.each(["default", "compact"] as const)(
    "shows in full what Yes agrees to, in %s density",
    (density) => {
      host.density = density;
      card();
      const shown = screen.getByText(/Tasks with full access/u);
      expect(shown.textContent).toContain("At most 10 times an hour.");
      expect(shown.className).not.toContain("truncate");
      expect(screen.getAllByText(/Tasks with full access/u)).toHaveLength(1);
    },
  );

  it("asks its question once when the card's header already shows it", () => {
    host.density = "default";
    host.promptShownAbove = "Turn on «New leads»?";
    card();
    expect(screen.getAllByText("Turn on «New leads»?")).toHaveLength(1);
    expect(screen.getByText(/Tasks with full access/u)).toBeTruthy();
    cleanup();

    host.promptShownAbove = "Routine";
    card();
    expect(screen.getAllByText("Turn on «New leads»?")).toHaveLength(2);
  });
});
