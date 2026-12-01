// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Look } from "./bots/contract.js";
import {
  ASLEEP_AFTER,
  BORED_AFTER,
  GLANCE_EVERY,
  GLANCE_FOR,
  activeAt,
  glanceExpression,
  nextRestingChange,
  restingExpression,
  useCoworkerExpression,
} from "./coworker-mood.js";

const START = 1_000_000_000_000;
const look = (motion: Look["motion"] = "calm"): Look => ({
  shape: "circle",
  expression: "proud",
  color: "#3b93f0",
  motion,
});
const first = () => 0;

describe("resting expression", () => {
  it("keeps the chosen face for half an hour, then gets bored, then sleepy at two hours", () => {
    expect(restingExpression("proud", BORED_AFTER - 1)).toBe("proud");
    expect(restingExpression("proud", BORED_AFTER)).toBe("unimpressed");
    expect(restingExpression("proud", ASLEEP_AFTER - 1)).toBe("unimpressed");
    expect(restingExpression("proud", ASLEEP_AFTER)).toBe("sleepy");
  });

  it("changes next at the bored mark, then the asleep mark, then never", () => {
    expect(nextRestingChange(0, 0)).toBe(BORED_AFTER);
    expect(nextRestingChange(0, BORED_AFTER)).toBe(ASLEEP_AFTER);
    expect(nextRestingChange(0, ASLEEP_AFTER)).toBe(Infinity);
  });

  it("glances with a face other than the one it rests with", () => {
    expect(glanceExpression("curious", 0, first)).toBe("neutral");
    expect(glanceExpression("proud", BORED_AFTER, first)).toBe("sleepy");
    expect(glanceExpression("proud", ASLEEP_AFTER, () => 0.99)).toBe("unimpressed");
  });

  it("is active at the latest update or attention", () => {
    expect(activeAt([])).toBeNull();
    expect(
      activeAt([
        { updatedAt: 10, latestAttentionAt: 30 },
        { updatedAt: 20, latestAttentionAt: 0 },
      ]),
    ).toBe(30);
    expect(activeAt([{ updatedAt: 80, latestAttentionAt: Number.NaN }])).toBe(80);
  });
});

describe("the face over time", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(document, "visibilityState");
  });

  const advance = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  const show = (props: Parameters<typeof useCoworkerExpression>[0]) =>
    renderHook(
      (current: Parameters<typeof useCoworkerExpression>[0]) => useCoworkerExpression(current),
      { initialProps: props },
    );

  it("idle gets bored at 30 minutes and sleepy at 2 hours", () => {
    const { result } = show({ look: look("still"), awake: false, lastActive: START });
    expect(result.current).toBe("proud");
    advance(BORED_AFTER - 1);
    expect(result.current).toBe("proud");
    advance(1);
    expect(result.current).toBe("unimpressed");
    advance(ASLEEP_AFTER - BORED_AFTER);
    expect(result.current).toBe("sleepy");
  });

  it("long idle on arrival is sleepy at once", () => {
    const { result } = show({ look: look(), awake: false, lastActive: START - ASLEEP_AFTER });
    expect(result.current).toBe("sleepy");
  });

  it("glances now and then for a few seconds unless its look is still", () => {
    const calm = show({ look: look(), awake: false, lastActive: START, random: first });
    advance(GLANCE_EVERY.min - 1);
    expect(calm.result.current).toBe("proud");
    advance(1);
    expect(calm.result.current).toBe("curious");
    advance(GLANCE_FOR.min);
    expect(calm.result.current).toBe("proud");
    calm.unmount();

    const still = show({
      look: look("still"),
      awake: false,
      lastActive: Date.now(),
      random: first,
    });
    advance(GLANCE_EVERY.min);
    expect(still.result.current).toBe("proud");
  });

  it("does not glance when the system asks for reduced motion", () => {
    vi.stubGlobal(
      "matchMedia",
      (query: string) =>
        ({
          matches: query === "(prefers-reduced-motion: reduce)",
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
        }) as unknown as MediaQueryList,
    );
    const { result } = show({ look: look(), awake: false, lastActive: START, random: first });
    advance(GLANCE_EVERY.min);
    expect(result.current).toBe("proud");
    advance(BORED_AFTER);
    expect(result.current).toBe("unimpressed");
  });

  it("awake shows the chosen face, and the idle clock starts again when it ends", () => {
    const { result, rerender } = show({
      look: look("still"),
      awake: true,
      lastActive: START - ASLEEP_AFTER,
    });
    expect(result.current).toBe("proud");
    advance(ASLEEP_AFTER);
    expect(result.current).toBe("proud");
    rerender({ look: look("still"), awake: false, lastActive: START - ASLEEP_AFTER });
    expect(result.current).toBe("proud");
    advance(BORED_AFTER);
    expect(result.current).toBe("unimpressed");
  });

  it("wakes up with its chosen face when it starts working", () => {
    const { result, rerender } = show({
      look: look("still"),
      awake: false,
      lastActive: START - ASLEEP_AFTER,
    });
    expect(result.current).toBe("sleepy");
    rerender({ look: look("still"), awake: true, lastActive: START - ASLEEP_AFTER });
    expect(result.current).toBe("proud");
  });

  it("does not get sleepy at once when its latest thread goes away", () => {
    const { result, rerender } = show({ look: look("still"), awake: false, lastActive: START });
    rerender({ look: look("still"), awake: false, lastActive: START - ASLEEP_AFTER });
    expect(result.current).toBe("proud");
    rerender({ look: look("still"), awake: false, lastActive: null });
    expect(result.current).toBe("proud");
  });

  it("reads a reported time in the future as now", () => {
    const { result } = show({
      look: look("still"),
      awake: false,
      lastActive: START + ASLEEP_AFTER,
    });
    advance(BORED_AFTER);
    expect(result.current).toBe("unimpressed");
  });

  it("keeps no timer while the page is hidden", () => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    const { result } = show({ look: look(), awake: false, lastActive: START, random: first });
    expect(vi.getTimerCount()).toBe(0);
    advance(ASLEEP_AFTER);
    expect(result.current).toBe("proud");
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(result.current).toBe("sleepy");
  });
});
