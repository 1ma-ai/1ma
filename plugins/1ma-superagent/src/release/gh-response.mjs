// Reading `gh api --include` output. Node built-ins only: the release plugin's host and
// scripts/release-linux.mjs share it.

const MESSAGE_LIMIT = 400;

// `gh api --include` prints the status line and headers before the body, on success and on an
// HTTP error alike. Only the final response counts when an interim one (1xx) comes first. Header
// names come back lowercased.
export function splitIncluded(stdout) {
  let rest = stdout;
  for (;;) {
    const status = /^HTTP\/[0-9.]+ ([0-9]{3})[^\n]*\n/.exec(rest);
    if (status === null) return null;
    const end = /\r?\n\r?\n/.exec(rest);
    const httpStatus = Number(status[1]);
    const head = rest.slice(status[0].length, end === null ? rest.length : end.index);
    if (end === null)
      return httpStatus >= 200 ? { httpStatus, body: "", headers: headersOf(head) } : null;
    rest = rest.slice(end.index + end[0].length);
    if (httpStatus >= 200) return { httpStatus, body: rest, headers: headersOf(head) };
  }
}

function headersOf(head) {
  const headers = Object.create(null);
  for (const line of head.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return headers;
}

// GitHub's own `message` field of a JSON body, one line and bounded; "" when there is none.
export function responseMessage(body) {
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return "";
  }
  if (typeof value !== "object" || value === null || typeof value.message !== "string") return "";
  return value.message.replace(/\s+/g, " ").trim().slice(0, MESSAGE_LIMIT);
}
