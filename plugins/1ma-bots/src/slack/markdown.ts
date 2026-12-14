// Slack takes at most this much Markdown in one message's markdown blocks.
export const MARKDOWN_MAX = 12_000;
// More parts than this go as one file (Telegram's rule).
export const PARTS_MAX = 3;

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;

// A cut never leaves half of a surrogate pair at its end.
const cutAt = (text: string, at: number) =>
  /[\uD800-\uDBFF]/u.test(text[at - 1] ?? "") ? at - 1 : at;

// Markdown in parts of at most `max` characters, cut at a line's end where
// one fits. A code block cut in two is closed at the end of one part and
// opened again, with its language, at the start of the next.
export function chunkMarkdown(markdown: string, max = MARKDOWN_MAX): string[] {
  const text = markdown.replace(/\r\n?/gu, "\n").trim();
  if (text === "") return [];
  const parts: string[] = [];
  let current = "";
  let fence: { marker: string; line: string } | null = null;
  const closing = () => (fence === null ? "" : `\n${fence.marker}`);
  const flush = () => {
    if (current.trim() !== "") parts.push(`${current}${closing()}`);
    current = fence === null ? "" : fence.line;
  };
  const add = (line: string) => {
    current = current === "" ? line : `${current}\n${line}`;
  };
  for (const whole of text.split("\n")) {
    let line = whole;
    // A line too long for any part is cut where it must be.
    for (;;) {
      const room = max - closing().length - (current === "" ? 0 : current.length + 1);
      if (line.length <= room) break;
      const empty = current === "" || current === fence?.line;
      if (!empty) {
        flush();
        continue;
      }
      const at = cutAt(line, Math.max(1, room));
      add(line.slice(0, at));
      line = line.slice(at);
      flush();
    }
    add(line);
    const marker = FENCE.exec(line)?.[1];
    if (marker !== undefined) {
      if (fence === null) fence = { marker, line };
      else if (marker[0] === fence.marker[0] && marker.length >= fence.marker.length) fence = null;
    }
  }
  if (current.trim() !== "" && current !== fence?.line) parts.push(`${current}${closing()}`);
  return parts;
}
