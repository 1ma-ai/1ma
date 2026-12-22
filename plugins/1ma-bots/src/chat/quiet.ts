// What the agent answers when it has nothing to say (LangChain's watch mode).
export const QUIET = "[quiet]";

const EDGES = /^[\s`*_"'“”«»]+|[\s`*_"'“”«».]+$/gu;
const isQuiet = (line: string) => line.replace(EDGES, "").toLowerCase() === QUIET;

// The answer without the marker, or null when the marker is all of it. Models
// also leave it on lines of its own before or after a real answer: those go.
// In a sentence it stays.
export function withoutQuiet(answer: string): string | null {
  if (isQuiet(answer)) return null;
  const lines = answer.split("\n");
  const says = (line: string) => line.trim() !== "" && !isQuiet(line);
  const kept = lines.slice(lines.findIndex(says), lines.findLastIndex(says) + 1);
  return kept.length === 0 ? null : kept.join("\n");
}
