// Reading `gh api --include` output. Node built-ins only: the release plugin's host and
// scripts/release-linux.mjs share it.

const MESSAGE_LIMIT = 400;

// `gh api --include` prints the status line and headers before the body, on success and on an
// HTTP error alike. Only the final response counts when an interim one (1xx) comes first.
export function splitIncluded(stdout) {
  let rest = stdout;
  for (;;) {
    const status = /^HTTP\/[0-9.]+ ([0-9]{3})[^\n]*\n/.exec(rest);
    if (status === null) return null;
    const end = /\r?\n\r?\n/.exec(rest);
    const httpStatus = Number(status[1]);
    if (end === null) return httpStatus >= 200 ? { httpStatus, body: "" } : null;
    rest = rest.slice(end.index + end[0].length);
    if (httpStatus >= 200) return { httpStatus, body: rest };
  }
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
