// What the agent answers when it has nothing to say (LangChain's watch mode).
export const QUIET = "[quiet]";

const EDGES = /^[\s`*_"'“”«»]+|[\s`*_"'“”«».]+$/gu;
const isQuiet = (line: string) => line.replace(EDGES, "").toLowerCase() === QUIET;

// The answer without the marker, or null when the marker is all of it. Models
// also leave it on a line of its own beside a real answer: that line goes. In
// a sentence it stays.
export function withoutQuiet(answer: string): string | null {
  if (isQuiet(answer)) return null;
  const lines = answer.trim().split("\n");
  if (isQuiet(lines[0]!)) lines.shift();
  if (lines.length > 0 && isQuiet(lines.at(-1)!)) lines.pop();
  const rest = lines.join("\n").trim();
  return rest === "" ? null : rest;
}
