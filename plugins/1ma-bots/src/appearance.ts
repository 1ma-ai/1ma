import { COLORS, EXPRESSIONS, MOTIONS, SHAPES, type Look } from "./contract.js";

export function randomLook(random: () => number = Math.random): Look {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  return {
    shape: pick(SHAPES),
    expression: pick(EXPRESSIONS),
    color: pick(COLORS),
    motion: pick(MOTIONS),
  };
}
