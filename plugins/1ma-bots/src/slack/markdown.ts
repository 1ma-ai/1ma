// Slack takes at most this much Markdown in one message's markdown blocks.
export const MARKDOWN_MAX = 12_000;
// More parts than this go as one file (Telegram's rule).
export const PARTS_MAX = 3;

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
// A closing fence has nothing after its marker but spaces (CommonMark).
const CLOSING = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u;

// A cut never leaves half of a surrogate pair at its end.
const cutAt = (text: string, at: number) =>
  /[\uD800-\uDBFF]/u.test(text[at - 1] ?? "") ? at - 1 : at;

// Markdown in parts of at most `max` characters, cut at a line's end where
// one fits. A code block cut in two is closed at the end of one part and
// opened again, with its language, at the start of the next. Null when a
// fence line does not fit a part whole, or a reopened block would leave no
// room for a whole character: such Markdown goes as a file.
export function chunkMarkdown(markdown: string, max = MARKDOWN_MAX): string[] | null {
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
  const closes = (line: string) => {
    const marker = CLOSING.exec(line)?.[1];
    return (
      fence !== null &&
      marker !== undefined &&
      marker[0] === fence.marker[0] &&
      marker.length >= fence.marker.length
    );
  };
  for (const whole of text.split("\n")) {
    let line = whole;
    // A line too long for any part is cut where it must be. The line that
    // closes the open block takes the place of the closing this part keeps;
    // a line that opens one keeps room for its own. Neither is ever cut.
    for (;;) {
      const opens = fence === null ? FENCE.exec(line)?.[1] : undefined;
      const fenceLine = opens !== undefined || closes(line);
      const reserve = closes(line) ? 0 : opens !== undefined ? opens.length + 1 : closing().length;
      const used = current === "" ? 0 : current.length + 1;
      const room = max - reserve - used;
      if (line.length <= room) break;
      const empty = current === "" || current === fence?.line;
      if (!empty) {
        flush();
        continue;
      }
      if (fenceLine) return null;
      const at = room > 0 ? cutAt(line, room) : 0;
      if (at === 0) return null;
      add(line.slice(0, at));
      line = line.slice(at);
      flush();
    }
    const closed = closes(line);
    add(line);
    const marker = FENCE.exec(line)?.[1];
    if (closed) fence = null;
    else if (fence === null && marker !== undefined) fence = { marker, line };
  }
  if (current.trim() !== "" && current !== fence?.line) parts.push(`${current}${closing()}`);
  return parts;
}
