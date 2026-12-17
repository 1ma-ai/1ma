import { spawnSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = path.dirname(fileURLToPath(import.meta.url));
export const REBRAND_DIR = path.resolve(here, "../rebrand");

const WORD = /(?<![\p{L}\p{N}_@./\\-])bb(?![\p{L}\p{N}_-])/giu;
const LINK = /getbb\.app|github\.com\/get-bb/iu;
const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_PATH =
  /(?:\.test\.|\.spec\.|\.stories\.|\/test\/|\/tests\/|\/__tests__\/|\/\.ladle\/|^tests\/)/;
const CODE_KEYWORDS = new Set([
  "const",
  "var",
  "return",
  "typeof",
  "await",
  "yield",
  "instanceof",
  "void",
]);
const VISIBLE_ATTRIBUTES = new Set([
  "title",
  "label",
  "alt",
  "aria-label",
  "placeholder",
  "description",
]);
const DISPLAY_NOUN_CALLS = /^plural(?:i[sz]e)?$/u;
const VISIBLE_PROPERTIES = new Set([
  "title",
  "label",
  "description",
  "placeholder",
  "heading",
  "ariaLabel",
  "tooltip",
]);

export function loadRules(directory = REBRAND_DIR) {
  return JSON.parse(readFileSync(path.join(directory, "rules.json"), "utf8"));
}

const ONE_MA_COMMIT = "<oneMaCommit>";

// A testReplace rule may expect a value prepare pins to the 1ma commit the tree
// is prepared from; <oneMaCommit> in its replacement stands for that commit.
export function withOneMaCommit(rules, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`testReplace rules take a full 1ma commit, not ${JSON.stringify(commit)}`);
  }
  return {
    ...rules,
    testReplace: rules.testReplace.map((entry) => ({
      ...entry,
      replace: entry.replace.replaceAll(ONE_MA_COMMIT, commit),
    })),
  };
}

// The code span around index: the text between an odd backtick before it and
// the next backtick (or the end of the text).
function codeSpan(text, index) {
  let ticks = 0;
  let open = -1;
  for (let i = 0; i < index; i += 1)
    if (text[i] === "`") {
      ticks += 1;
      open = i;
    }
  if (ticks % 2 === 0) return null;
  const close = text.indexOf("`", index);
  return { start: open + 1, end: close === -1 ? text.length : close };
}

function bareWord(token) {
  return token
    .replace(/^[("'`*]+/, "")
    .replace(/[.,;:!?)"'`\]…*]+$/, "")
    .replace(/['’]s$/, "");
}

export const PLACEHOLDER = "\uE000";

// Code (a code span or a line of a fenced block) keeps bb unless it is a
// command line: the rules find a command in it, it starts with bb and an
// argument (a cloud service with its subcommand too: `bb connect servers`),
// or it is the bare bb that the words around it call a command or the
// executable.
export function decideCode(code, index, after, rules, before = "") {
  const kind = decideOccurrence(code, index, rules);
  const lineStart = /^\s*(?:\$\s+)?$/.test(code.slice(0, index));
  if (kind === "cloud" && lineStart && /^ +\S+ +[a-z<[-]/.test(code.slice(index + 2)))
    return "command";
  if (kind === "command" || kind === "cloud" || kind === "package") return kind;
  if (kind !== "product") return "code";
  if (lineStart && /^ +[^\s|&;)]/.test(code.slice(index + 2))) return "command";
  if (code.trim() === "bb") {
    const next = bareWord(/^\s*(\S*)/.exec(after)[1]);
    const previous = bareWord(/(\S*)\s*$/.exec(before)[1]).toLowerCase();
    if (
      rules.commandMarkers.includes(next) ||
      rules.bareCommand.after.includes(next) ||
      rules.bareCommand.before.includes(previous) ||
      /^\s+(?:is\s+(?:not\s+)?)?on (?:your )?PATH\b/.test(after)
    )
      return "command";
  }
  return "code";
}

// npx and the other package runners start the bin of an npm package: their bb
// is the bin of the bb-app package, which stays bb (there is no npm package 1ma).
const runnerPatterns = new WeakMap();
function packageRunner(head, rules) {
  if (!runnerPatterns.has(rules.packageRunners))
    runnerPatterns.set(
      rules.packageRunners,
      new RegExp(
        `(?:^|[\\s"'\`(])(?:${rules.packageRunners.map((runner) => runner.replaceAll(" ", "\\s+")).join("|")})(?:\\s+--?[\\w-]+(?:[= ][^\\s-]\\S*)?)*\\s+$`,
        "u",
      ),
    );
  return runnerPatterns.get(rules.packageRunners).test(head);
}

export function decideOccurrence(text, index, rules) {
  const end = index + 2;
  const word = text.slice(index, end);
  const span = codeSpan(text, index);
  if (span)
    return decideCode(
      text.slice(span.start, span.end),
      index - span.start,
      text.slice(span.end + 1),
      rules,
      text.slice(0, Math.max(0, span.start - 1)),
    );
  if (word === "Bb") return "identifier";
  const next = text[end] ?? "";
  const previous = text[index - 1] ?? "";
  if (previous === "[") return "identifier";
  if (previous === "(" && /[\p{L}\p{N}_$]/u.test(text[index - 2] ?? "")) return "identifier";
  if (previous === "(" && next === ",") return "identifier";
  if (next === ")" && /^\)\s*=>/.test(text.slice(end))) return "identifier";
  if (/["'`]/.test(previous) && next === previous) return "identifier";
  if (next === "(" || next === "[") return "identifier";
  const rest = text.slice(end);
  if (/^\s*(?:===?|!==?|&&|\|\||\?\?|=>|[+\-*/%]=|\?\.|=(?!=))/.test(rest)) return "identifier";
  const head = text.slice(0, index);
  if (packageRunner(head, rules)) return "package";
  if (/(?:===?\s*|!==?\s*|(?<![=!<>])=\s*|&&\s*|\|\|\s*|!)$/.test(head)) return "identifier";
  const keyword = /([A-Za-z_$][\w$]*)\s+$/.exec(head)?.[1];
  if (keyword && CODE_KEYWORDS.has(keyword)) return "identifier";
  const rawLead = /(?:^|\s)(\S+)\s+$/.exec(head)?.[1] ?? "";
  if (/^--?[A-Za-z][\w-]*$/.test(rawLead)) return "identifier";
  if (next === "/") return "identifier";
  if (next === ":" && text[end + 1] !== undefined && !/\s/.test(text[end + 1])) return "identifier";
  if (next === "." && /\p{L}/u.test(text[end + 1] ?? "")) return "identifier";
  const after = /^\s+([^\s]+)(?:\s+([^\s]+))?(?:\s+([^\s]+))?/.exec(rest);
  const first = after ? bareWord(after[1]) : "";
  const second = after && after[2] ? after[2] : "";
  const third = after && after[3] ? after[3] : "";
  const before = head.replace(/["'`(]+$/, "");
  const leading = /(?:^|\s)([^\s]+)\s+$/.exec(before);
  const lead = leading ? bareWord(leading[1]).toLowerCase() : "";
  const lineStart = /(?:^|\n|\\n)[ \t]*["'`]?[ \t]*$/.test(head);
  if (rules.cloudWords.includes(first.toLowerCase())) return "cloud";
  if (rules.strongCommandLeads.includes(lead)) return "command";
  if (rules.commandMarkers.includes(first)) return "command";
  if (word === "BB") return "product";
  if (lineStart && (rest === " " || rest.startsWith(` ${PLACEHOLDER}`))) return "command";
  const vocabulary = rules.vocabulary ?? new Map();
  const command = Object.hasOwn(rules.cli, first) || vocabulary.has(first);
  if (command) {
    const sub = bareWord(second);
    if (
      /^(?:-|<|\[|…|\.\.\.)/.test(second) ||
      /^[a-z-]+\|/.test(second) ||
      /^\((?:\?:)?[^)]*\|/.test(second) ||
      rules.commandMarkers.includes(sub)
    )
      return "command";
    if (rules.determiners.includes(lead)) return "product";
    if (/^[—–]$/.test(second) || /^(?:-|<|\[)/.test(third)) return "command";
    if (
      (Object.hasOwn(rules.cli, first) && rules.cli[first].includes(sub)) ||
      vocabulary.get(first)?.has(sub)
    )
      return "command";
    if (rules.commandLeads.includes(lead)) return "command";
    if (lineStart && /^ [^\s]+[ \t]*(?:\n|$)/.test(rest)) return "command";
    if (lineStart && after[1] === first && second.startsWith(PLACEHOLDER)) return "command";
    return "product";
  }
  if (lead === "$") return "command";
  return "product";
}

function occurrences(text) {
  const found = [];
  WORD.lastIndex = 0;
  for (let match = WORD.exec(text); match; match = WORD.exec(text)) found.push(match.index);
  return found;
}

// Overrides are texts the rules decide by hand: replace swaps the text, keep
// leaves its bb alone, product renames every bb inside it. An entry with a file
// applies only in that file; with exact, only to a literal that is the text
// once surrounding whitespace is trimmed. ${…} in a text stands for a template
// value. The longest text claims a range first.
function overrideRanges(text, rules, file) {
  const ranges = [];
  const claim = (start, end, range) => {
    if (ranges.some((other) => start < other.end && other.start < end)) return false;
    ranges.push({ start, end, ...range });
    return true;
  };
  const entries = [
    ...rules.replace.map((entry) => ({ entry, kind: "replace" })),
    ...(rules.product ?? []).map((entry) => ({ entry, kind: "product" })),
    ...rules.keep.map((entry) => ({ entry, kind: "keep" })),
  ]
    .filter(({ entry }) => entry.file === undefined || entry.file === file)
    .toSorted((a, b) => b.entry.text.length - a.entry.text.length);
  for (const { entry, kind } of entries) {
    const needle = entry.text.replaceAll("${…}", PLACEHOLDER);
    if (entry.exact && text.trim() !== needle) continue;
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      if (claim(at, at + needle.length, { kind, to: entry.to })) rules.used?.add(entry);
    }
  }
  return ranges;
}

function compose(text, decisions, replacement) {
  let result = text;
  const edits = decisions
    .filter((decision) => ["product", "command", "replace", "name"].includes(decision.kind))
    .toSorted((a, b) => b.index - a.index);
  for (const edit of edits) {
    const word = edit.kind === "product" || edit.kind === "command";
    const length = word ? 2 : edit.length;
    const value = word ? replacement : edit.to;
    result = result.slice(0, edit.index) + value + result.slice(edit.index + length);
  }
  return result;
}

export function rebrandProse(text, rules) {
  const decisions = occurrences(text).map((index) => ({
    index,
    kind: decideOccurrence(text, index, rules),
  }));
  return { result: compose(text, decisions, rules.replacement), decisions };
}

// Renamed names (skills, the Claude skill plugin) change wherever one stands
// whole: a string equal to it, a path segment, plugin:skill, a mention in a text.
// A rename's suffix is a pattern for what the code appends to the name to derive
// another one (a hash); the name changes there too and the suffix stays.
const renamePatterns = new WeakMap();
export function renameDecisions(text, rules) {
  const renames = rules.renames ?? [];
  if (renames.length === 0) return [];
  if (!renamePatterns.has(renames))
    renamePatterns.set(
      renames,
      new RegExp(
        `(?<![\\p{L}\\p{N}_.@-])(?:${renames.map(({ name, suffix }) => `(${name})${suffix ? `(?:${suffix})?` : ""}`).join("|")})(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}])`,
        "gu",
      ),
    );
  const pattern = renamePatterns.get(renames);
  pattern.lastIndex = 0;
  return [...text.matchAll(pattern)].map((match) => {
    const which = match.slice(1).findIndex((group) => group !== undefined);
    return {
      index: match.index,
      length: match[which + 1].length,
      kind: "name",
      to: renames[which].to,
    };
  });
}

export function withRenames(text, outcome, rules) {
  const overlaps = (a, b) => a.index < b.index + b.length && b.index < a.index + a.length;
  const extra = renameDecisions(text, rules).filter(
    (name) => !outcome.decisions.some((other) => other.length && overlaps(name, other)),
  );
  if (extra.length === 0) return outcome;
  const decisions = [...outcome.decisions, ...extra];
  return { result: compose(text, decisions, rules.replacement), decisions };
}

const PRODUCT_TEXT = /bb|\bthreads?\b|\btasks?\b/iu;
const CONVERSATION_WORD = /\b([Tt])hread(s?)\b/gu;
const ID_PLACEHOLDER = /(?<=[<[])(?:source-)?thread(?:Id|-id)(?=[>\]])/gu;

function conversationDecisions(text, context, rules, ranges) {
  if (context.file?.startsWith("plugins/tasks/") || !PRODUCT_TEXT.test(text)) return [];
  const visible =
    context.kind === "jsx-text" ||
    context.kind === "display-noun" ||
    (context.kind === "property" && VISIBLE_PROPERTIES.has(context.name)) ||
    (context.kind === "jsx-attribute" && VISIBLE_ATTRIBUTES.has(context.name));
  const prose = visible || /^Threads?$/u.test(text) || /\s/u.test(text.trim());
  const sql =
    /^\s*(?:SELECT|INSERT|UPDATE|REPLACE|CREATE|ALTER|DELETE|DROP|PRAGMA)\b/u.test(text) ||
    /\b(?:FROM|JOIN|INTO|TABLE|UPDATE|REFERENCES)\s+["`]?threads?\b/u.test(text);
  const decisions = [];
  for (const match of text.matchAll(CONVERSATION_WORD)) {
    const index = match.index;
    if (ranges.some((range) => range.start <= index && index < range.end)) continue;
    const before = text.slice(0, index);
    const after = text.slice(index + match[0].length);
    const compound = before.endsWith("-") || after.startsWith("-");
    const adjective =
      /(?:^|\s)(?:per|new|in|non|single|sub|child|parent|fresh|completed|failed|interrupted)-$/iu.test(
        before,
      ) || /^-(?:scoped|management|only|relative)\b/u.test(after);
    if (/[@./\\]$/u.test(before) || /^(?:[/]|\.\w)/u.test(after)) continue;
    const span = codeSpan(text, index);
    const subcommand = firstWord(after.trimStart() || context.followingLine?.trimStart() || "");
    const command =
      /(?:\b(?:bb|1ma)(?: guide(?: commands)?| push-notifications)?|\$BB_CLI"?) $/u.test(before) ||
      (span?.start === index &&
        (rules.cli.thread?.includes(subcommand) ||
          rules.vocabulary?.get("task")?.has(subcommand) ||
          /^ [a-z-]+\|[a-z-]+/u.test(after) ||
          /^thread [a-z][a-z-]*$/u.test(text.slice(span.start, span.end)))) ||
      (before.endsWith("<") && /^(?: id)?>/iu.test(after)) ||
      /push-notifications [^\n`]*\|$/u.test(before);
    const quotedKey = match[1] === "t" && /["']$/u.test(before) && /^["']/u.test(after);
    const objectField =
      after.startsWith(":%") ||
      (match[0] === "threads" && after.startsWith(`.${PLACEHOLDER}`)) ||
      (before.lastIndexOf("{") > before.lastIndexOf("}") && /^\s*[:,}]/u.test(after)) ||
      (/[,{]\s*$/u.test(before) && /^\s*:/u.test(after)) ||
      after.startsWith("={") ||
      (/^\s*\/\/\s*$/u.test(before) && /^:\s*[A-Z]/u.test(after));
    const exampleProse =
      context.prose ||
      /(?:^|\s)\/\/\s+[^\n]*$/u.test(before) ||
      /^\s*(?:title|description|summary|label|placeholder):\s*["'][^"']*$/u.test(before) ||
      /^\s*--[a-z-]+\s+["']<[^>]*$/u.test(before);
    const code = (context.kind === "code-block" && !exampleProse) || span !== null;
    const rename =
      prose && (!compound || adjective) && !sql && !quotedKey && !objectField && (!code || command);
    decisions.push(
      rename
        ? {
            index,
            length: match[0].length,
            kind: "replace",
            to: (match[1] === "T" ? "Task" : "task") + match[2],
          }
        : { index, kind: "identifier" },
    );
  }
  if (prose && !sql && !text.includes("bb tasks ")) {
    for (const match of [
      ...text.matchAll(
        /--(?:parent-|clear-parent-|source-|lifecycle-owner-|target-)?thread\b|--confirm-child-threads\b|(?<![\w/.-])thread-(?:inspection|lifecycle|messaging)\b|(?<![\w/.-])[Cc]lear-thread(?![\w-])/gu,
      ),
      ...text.matchAll(ID_PLACEHOLDER),
    ]) {
      if (ranges.some((range) => range.start <= match.index && match.index < range.end)) continue;
      if (
        text[match.index - 1] === "[" &&
        !/\b(?:bb|1ma) [^\n`]*\[$/u.test(text.slice(0, match.index))
      )
        continue;
      const name = /threads?/u.exec(match[0]);
      decisions.push({
        index: match.index + name.index,
        kind: "replace",
        length: name[0].length,
        to: name[0].replace("thread", "task"),
      });
    }
  }
  return decisions;
}

export function rebrandString(text, context, rules) {
  const ranges = overrideRanges(text, rules, context.file);
  const decisions = ranges.flatMap((range) => {
    if (range.kind === "replace")
      return [
        { index: range.start, length: range.end - range.start, kind: "replace", to: range.to },
      ];
    if (range.kind === "product")
      return occurrences(text)
        .filter((index) => range.start <= index && index < range.end)
        .map((index) => ({ index, kind: "product" }));
    return [{ index: range.start, length: range.end - range.start, kind: "keep" }];
  });
  decisions.push(...conversationDecisions(text, context, rules, ranges));
  if (LINK.test(text)) decisions.push({ kind: "link" });
  const found = occurrences(text).filter(
    (index) => !ranges.some((range) => range.start <= index && index < range.end),
  );
  if (found.length > 0) {
    const code = context.kind === "code-block";
    const prose = code || /\s/.test(text.trim()) || context.kind === "jsx-text";
    const visibleToken =
      (context.kind === "jsx-attribute" && VISIBLE_ATTRIBUTES.has(context.name)) ||
      (context.kind === "property" && VISIBLE_PROPERTIES.has(context.name));
    if (!prose && !visibleToken) decisions.push({ kind: "identifier" });
    else
      for (const index of found)
        decisions.push({
          index,
          kind: code ? decideCode(text, index, "", rules) : decideOccurrence(text, index, rules),
        });
  }
  return withRenames(
    text,
    { result: compose(text, decisions, rules.replacement), decisions },
    rules,
  );
}
// Where each cooked unit of a literal starts and ends in its raw text, read as
// TypeScript's scanner reads it; a line continuation belongs to neither
// neighbour. A template turns a line break into one \n, and a tagged template
// keeps an escape it cannot read as written.
function cookedToRaw(raw, { template = false, tagged = false } = {}) {
  const starts = [];
  const ends = [];
  const unit = (start, end) => {
    starts.push(start);
    ends.push(end);
  };
  const digits = (from, pattern, limit) => {
    let at = from;
    while (at < limit && pattern.test(raw[at] ?? "")) at += 1;
    return at;
  };
  let i = 0;
  while (i < raw.length) {
    if (template && raw[i] === "\r") {
      const length = raw[i + 1] === "\n" ? 2 : 1;
      unit(i, i + length);
      i += length;
      continue;
    }
    if (raw[i] !== "\\") {
      unit(i, i + 1);
      i += 1;
      continue;
    }
    const next = raw[i + 1];
    if (next === "\r" && raw[i + 2] === "\n") {
      i += 3;
      continue;
    }
    if (next === "\n" || next === "\r" || next === "\u2028" || next === "\u2029") {
      i += 2;
      continue;
    }
    let end = i + 2;
    let units = 1;
    let asWritten = false;
    if (/[0-7]/.test(next)) {
      end = digits(i + 2, /[0-7]/, i + (next <= "3" ? 4 : 3));
      asWritten = tagged && !(next === "0" && !/[0-9]/.test(raw[i + 2] ?? ""));
    } else if (next === "8" || next === "9") asWritten = tagged;
    else if (next === "x") {
      end = digits(i + 2, /[0-9a-f]/i, i + 4);
      asWritten = end !== i + 4;
    } else if (next === "u" && raw[i + 2] === "{") {
      const close = raw.indexOf("}", i);
      end = close === -1 ? raw.length : close + 1;
      units = Number.parseInt(raw.slice(i + 3, close), 16) > 0xffff ? 2 : 1;
    } else if (next === "u") {
      end = digits(i + 2, /[0-9a-f]/i, i + 6);
      asWritten = end !== i + 6;
    }
    if (asWritten) for (let at = i; at < end; at += 1) unit(at, at + 1);
    else for (let count = 0; count < units; count += 1) unit(i, end);
    i = end;
  }
  starts.push(raw.length);
  return { starts, ends, end: i };
}

function calleeName(call) {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  if (ts.isPropertyAccessExpression(call.expression)) return call.expression.name.text;
  return "";
}

// A literal a test asserts the absence of: expect(x).not.toContain("…"),
// expect.not.stringContaining("…") or a queryBy… lookup, also inside an options
// object ({ name: /…/ }).
function negativeAssertion(node) {
  let current = node;
  while (
    current.parent &&
    (ts.isPropertyAssignment(current.parent) ||
      ts.isObjectLiteralExpression(current.parent) ||
      ts.isArrayLiteralExpression(current.parent))
  )
    current = current.parent;
  const call = current.parent;
  if (!call || !ts.isCallExpression(call) || !call.arguments.includes(current)) return false;
  if (/^query(?:All)?By/u.test(calleeName(call))) return true;
  for (
    let callee = call.expression;
    ts.isPropertyAccessExpression(callee);
    callee = callee.expression
  )
    if (callee.name.text === "not") return true;
  return false;
}

// The strings an expression can evaluate to, when each branch is a literal.
function knownStrings(node) {
  if (ts.isParenthesizedExpression(node)) return knownStrings(node.expression);
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (!ts.isConditionalExpression(node)) return null;
  const [whenTrue, whenFalse] = [knownStrings(node.whenTrue), knownStrings(node.whenFalse)];
  return whenTrue && whenFalse ? [...whenTrue, ...whenFalse] : null;
}

// A literal shown as it is: a JSX child, possibly through conditional branches,
// a branch whose other branch is prose or the same noun in the other number, or
// the noun a plural helper counts.
function displayed(node) {
  let current = node;
  let sibling = null;
  for (
    let parent = current.parent;
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      (ts.isConditionalExpression(parent) && parent.condition !== current));
    parent = current.parent
  ) {
    if (ts.isConditionalExpression(parent))
      sibling ??= parent.whenTrue === current ? parent.whenFalse : parent.whenTrue;
    current = parent;
  }
  const holder = current.parent;
  if (
    holder &&
    ts.isJsxExpression(holder) &&
    holder.parent &&
    (ts.isJsxElement(holder.parent) || ts.isJsxFragment(holder.parent))
  )
    return true;
  if (
    sibling &&
    (ts.isStringLiteralLike(sibling) || ts.isTemplateExpression(sibling)) &&
    /\S\s+\S/u.test(sibling.getText())
  )
    return true;
  if (
    sibling &&
    ts.isStringLiteralLike(sibling) &&
    ts.isStringLiteralLike(node) &&
    (sibling.text === `${node.text}s` || node.text === `${sibling.text}s`)
  )
    return true;
  return (
    ts.isCallExpression(node.parent) &&
    DISPLAY_NOUN_CALLS.test(calleeName(node.parent)) &&
    node.parent.arguments[1] === node
  );
}

function contextOf(node) {
  const parent = node.parent;
  if (ts.isJsxText(node)) return { kind: "jsx-text" };
  if (!parent) return { kind: "value" };
  if (displayed(node)) return { kind: "display-noun" };
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return { kind: "module" };
  if (ts.isExternalModuleReference(parent)) return { kind: "module" };
  if (ts.isLiteralTypeNode(parent) && parent.parent && ts.isImportTypeNode(parent.parent))
    return { kind: "module" };
  if (
    ts.isCallExpression(parent) &&
    (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(parent.expression) && parent.expression.text === "require"))
  )
    return { kind: "module" };
  if (ts.isPropertyAssignment(parent) && parent.name === node) return { kind: "key" };
  if (ts.isPropertySignature(parent) && parent.name === node) return { kind: "key" };
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node)
    return { kind: "key" };
  if (ts.isJsxAttribute(parent)) return { kind: "jsx-attribute", name: parent.name.getText() };
  if (ts.isPropertyAssignment(parent)) return { kind: "property", name: parent.name.getText() };
  return { kind: "value" };
}

// The raw range that length cooked units from an index cover. A map that does
// not read the literal to its end with as many units as TypeScript gives it is
// refused rather than used.
function rawOffsets(file, segment) {
  const map = segment.escapes ? cookedToRaw(segment.raw, segment) : null;
  if (map && (map.ends.length !== segment.cooked.length || map.end !== segment.raw.length))
    throw new Error(`${file}: cannot map the literal at ${segment.rawStart}`);
  const start = (index) => segment.rawStart + (map ? map.starts[index] : index);
  const end = (index) => segment.rawStart + (map ? map.ends[index] : index + 1);
  return (at, length) => [start(at), length === 0 ? start(at) : end(at + length - 1)];
}

function editsFor(file, text, segment, decisions, replacement) {
  const range = rawOffsets(file, segment);
  const edits = [];
  for (const decision of decisions) {
    if (decision.kind === "product" || decision.kind === "command") {
      const [start, end] = range(decision.index, 2);
      const found = text.slice(start, end);
      if (found.toLowerCase() !== "bb")
        throw new Error(`${file}: cannot map "bb" at ${start} (found ${JSON.stringify(found)})`);
      edits.push({ start, end, text: replacement });
    } else if (decision.kind === "replace" || decision.kind === "name") {
      const [start, end] = range(decision.index, decision.length);
      if (end - start !== decision.length)
        throw new Error(`${file}: an override covers escaped text at ${start}`);
      const unsafe = segment.regex ? /(?<!\\)\/|[\n\r]/u : /["'`\\$]/u;
      if (
        unsafe.test(decision.to) &&
        !(
          segment.escapes &&
          ['"', "'"].includes(text[segment.rawStart - 1]) &&
          /^[^"'\\$\r\n]+$/u.test(decision.to)
        )
      )
        throw new Error(`${file}: an override result needs escaping: ${decision.to}`);
      edits.push({ start, end, text: decision.to });
    }
  }
  return edits;
}

function taggedTemplate(node) {
  let current = node.parent;
  if (current && ts.isTemplateSpan(current)) current = current.parent;
  if (current && ts.isTemplateExpression(current)) current = current.parent;
  return Boolean(current && ts.isTaggedTemplateExpression(current));
}

function literalSegment(node, source, text) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    const rawStart = node.getStart(source) + 1;
    return {
      cooked: node.text,
      rawStart,
      raw: text.slice(rawStart, node.end - 1),
      escapes: !(node.parent && ts.isJsxAttribute(node.parent)),
      template: ts.isNoSubstitutionTemplateLiteral(node),
      tagged: taggedTemplate(node),
    };
  }
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
    const rawStart = node.getStart(source) + 1;
    return {
      cooked: node.text,
      rawStart,
      raw: text.slice(rawStart, node.end - (ts.isTemplateTail(node) ? 1 : 2)),
      escapes: true,
      template: true,
      tagged: taggedTemplate(node),
    };
  }
  if (ts.isJsxText(node))
    return {
      cooked: node.text,
      rawStart: node.pos,
      raw: text.slice(node.pos, node.end),
      escapes: false,
    };
  return null;
}

// Source files: every string, whole template and JSX text goes through the rules.
// Test files: string parts follow the source through the propagation index, and
// regular expression literals do too; nothing in a test is decided by the rules.
function literalEdits(file, text, options) {
  const { rules, record, learn, learnTemplate, decide, regexes, wholeTemplates } = options;
  const kind = /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const edits = [];
  const handle = (segments, context, display) => {
    const full = segments.map((segment) => segment.cooked).join(PLACEHOLDER);
    if (!PRODUCT_TEXT.test(full)) return;
    if (context.kind === "module" || context.kind === "key") return;
    let offset = 0;
    const local = segments.map((segment) => {
      const start = offset;
      offset += segment.cooked.length + PLACEHOLDER.length;
      return { segment, start, end: start + segment.cooked.length, decisions: [] };
    });
    const { result, decisions } = decide(full, { ...context, file });
    record?.(
      file,
      display ? full.replaceAll(PLACEHOLDER, "${…}") : full,
      display ? result.replaceAll(PLACEHOLDER, "${…}") : result,
      decisions,
    );
    for (const decision of decisions) {
      if (decision.index === undefined) continue;
      const part = local.find((item) => item.start <= decision.index && decision.index < item.end);
      if (!part) throw new Error(`${file}: a decision falls on a template placeholder`);
      if (decision.kind === "replace" && decision.index + decision.length > part.end)
        throw new Error(`${file}: an override spans a template placeholder`);
      part.decisions.push({ ...decision, index: decision.index - part.start });
    }
    for (const part of local) {
      learn?.(part.segment.cooked, part.decisions);
      edits.push(...editsFor(file, text, part.segment, part.decisions, rules.replacement));
    }
    if (local.length > 1)
      learnTemplate?.(
        local.map((part) => ({ text: part.segment.cooked, decisions: part.decisions })),
      );
  };
  const visit = (node) => {
    if (wholeTemplates && /^packages\/(?:plugin-sdk|sdk)\/src\//u.test(file)) {
      for (const comment of node.jsDoc ?? []) {
        let start = comment.pos;
        let fenced = false;
        for (const raw of text.slice(start, comment.end).split("\n")) {
          const line = raw.replace(/^\s*(?:\/\*\*|\*) ?/u, "");
          const prefix = raw.length - line.length;
          if (/^\s*```/u.test(line)) fenced = !fenced;
          else if (!fenced && /\bthreads?\b/iu.test(line)) {
            const { result, decisions } = rebrandString(line, { file, kind: "jsx-text" }, rules);
            record?.(file, line, result, decisions);
            learn?.(line, decisions);
            if (result !== line)
              edits.push({ start: start + prefix, end: start + raw.length, text: result });
          }
          start += raw.length + 1;
        }
      }
    }
    if (wholeTemplates && ts.isTemplateExpression(node)) {
      const parts = [node.head, ...node.templateSpans.map((span) => span.literal)];
      handle(
        parts.map((part) => literalSegment(part, source, text)),
        contextOf(node),
        true,
      );
      for (const span of node.templateSpans) visit(span.expression);
      return;
    }
    if (regexes && node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const literal = node.getText(source);
      const pattern = literal.slice(1, literal.lastIndexOf("/"));
      if (PRODUCT_TEXT.test(pattern)) {
        const segment = {
          cooked: pattern,
          rawStart: node.getStart(source) + 1,
          raw: pattern,
          escapes: false,
          regex: true,
        };
        const { decisions } = regexes(pattern, { negative: negativeAssertion(node) });
        edits.push(...editsFor(file, text, segment, decisions, rules.replacement));
      }
      return;
    }
    const segment = literalSegment(node, source, text);
    if (segment) {
      if (!segment.escapes && segment.raw !== segment.cooked)
        throw new Error(`${file}: literal text differs from its source at ${segment.rawStart}`);
      handle(
        [segment],
        {
          ...contextOf(node),
          negative: negativeAssertion(node),
          continued: ts.isTemplateHead(node) || ts.isTemplateMiddle(node),
          lead:
            node.parent && ts.isTemplateSpan(node.parent)
              ? knownStrings(node.parent.expression)
              : null,
        },
        false,
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return edits;
}

const EDGE = /[\s"'`.,;:!?()[\]{}…—–-]/u;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\/]/;

function collapsed(text) {
  let out = "";
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    if (/\s/.test(text[i])) {
      if (out.endsWith(" ")) continue;
      map.push(i);
      out += " ";
    } else {
      map.push(i);
      out += text[i];
    }
  }
  return { text: out, map };
}

function trimmed(text) {
  let start = 0;
  let end = text.length;
  while (start < end && EDGE.test(text[start]) && !/bb/i.test(text.slice(start, start + 2)))
    start += 1;
  while (end > start && EDGE.test(text[end - 1])) end -= 1;
  return {
    text: text.slice(start, end),
    map: Array.from({ length: end - start }, (_, i) => start + i),
  };
}

function escapedRegex(text) {
  let out = "";
  const map = [];
  for (let i = 0; i < text.length; i += 1) {
    if (REGEX_SPECIAL.test(text[i])) {
      map.push(i);
      out += "\\";
    }
    map.push(i);
    out += text[i];
  }
  return { text: out, map };
}

function terminologyOffsets(text) {
  return [
    ...occurrences(text),
    ...Array.from(
      text.matchAll(/\bthreads?\b|(?<=[<[])thread(?=Id[>\]])/giu),
      (match) => match.index,
    ),
  ];
}

function wordLength(text, index) {
  return /^threads?/iu.exec(text.slice(index, index + 7))?.[0].length ?? 2;
}

function anchorKeys(text) {
  const keys = new Set();
  for (const index of terminologyOffsets(text)) {
    const previous = /([\p{L}\p{N}']+)[^\p{L}\p{N}]*$/u.exec(
      text.slice(Math.max(0, index - 40), index),
    );
    const following = /^[^\p{L}\p{N}]*([\p{L}\p{N}']+)/u.exec(
      text.slice(index + wordLength(text, index), index + 42),
    );
    const before = previous ? previous[1].toLowerCase() : "";
    const after = following ? following[1].toLowerCase() : "";
    const noun = text.slice(index, index + wordLength(text, index)).toLowerCase();
    keys.add(`${noun}:${before}>${after}`);
    keys.add(`${noun}:>${after}`);
    keys.add(`${noun}:${before}>`);
    if (/^threads?$/u.test(noun) && /(?:^|(?<![\w:.])\d+)\s*$/u.test(text.slice(0, index)))
      keys.add("counted conversation");
    if (
      /^threads?$/u.test(noun) &&
      /^:\s|^\s+(?:thread[-_]|thr_|th_)/u.test(text.slice(index + noun.length))
    )
      keys.add(`${noun}:>`);
  }
  return keys;
}

// The part of text[start, end) without surrounding whitespace.
function core(text, start, end) {
  return text.slice(start, end).trim();
}

function wordCount(text) {
  return text.match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
}

// Source offsets let tests follow the same product and conversation wording.
function marked(text, decisions) {
  const product = decisions
    .filter(
      (d) =>
        d.kind === "product" ||
        d.kind === "command" ||
        (d.kind === "replace" &&
          /^[Tt]hreads?$/u.test(text.slice(d.index, d.index + d.length)) &&
          /^tasks?$/iu.test(d.to)),
    )
    .map((d) => d.index);
  const replaced = decisions.filter((d) => d.kind === "replace" || d.kind === "name");
  const kept = terminologyOffsets(text).filter(
    (offset) =>
      !product.includes(offset) &&
      !replaced.some((d) => d.index <= offset && offset < d.index + d.length),
  );
  // A word a keep rule holds stays only within the rule's whole phrase.
  const held = decisions
    .filter((d) => d.kind === "keep" && d.length !== undefined)
    .map((d) => [d.index, Math.min(text.length, d.index + d.length)]);
  return { product, kept, replaced, held };
}

// A span of original offsets in a form that drops or moves some characters.
function movedSpan(position, [start, end]) {
  const inside = [];
  for (let offset = start; offset < end; offset += 1)
    if (position.has(offset)) inside.push(position.get(offset));
  return inside.length === 0 ? null : [Math.min(...inside), Math.max(...inside) + 1];
}

// Whether a kept word counts for a match of start..end shifted by shift: a word
// a keep rule holds counts only when the match covers the rule's phrase.
function heldOutside(held, offset, shift, start, end) {
  return held.some(
    ([from, to]) => from <= offset && offset < to && (from + shift < start || to + shift > end),
  );
}

// Matching ignores case: a component may capitalise the text a test passes in.
function lowered(text) {
  let out = "";
  for (const char of text) {
    const lower = char.toLowerCase();
    out += lower.length === char.length ? lower : char;
  }
  return out;
}

// The same text as a regular expression would spell it, with the bb offsets moved.
function escapedForm(text, product, kept, held = []) {
  const escaped = escapedRegex(text);
  const position = new Map();
  escaped.map.forEach((original, index) => {
    if (!position.has(original) && escaped.text[index] !== "\\") position.set(original, index);
  });
  return {
    match: lowered(escaped.text),
    product: product.map((offset) => position.get(offset)),
    kept: kept.map((offset) => position.get(offset)),
    held: held.map((span) => movedSpan(position, span)).filter(Boolean),
  };
}

// The index of source strings that tests may repeat. Each entry remembers the
// package of its source (scope), whether the rebrand renamed that source or
// left it alone, where the rules changed bb (product) and where bb stays (kept).
// Overrides are indexed for the packages where they were applied; keep rules
// from rules.json are explicit and win over learned entries.
// At least 8 characters and two words once surrounding whitespace is gone:
// enough text for a test to share with a source by more than chance.
function followable(text) {
  const body = text.trim();
  return body.length >= 8 && /\S\s+\S/u.test(body);
}

export function createIndex(rules) {
  const byKey = new Map();
  const seen = new Set();
  const add = (entry) => {
    const id = [
      entry.scope ?? "*",
      entry.explicit ? "!" : "",
      entry.match,
      entry.product.join(","),
      entry.kept.join(","),
      (entry.held ?? []).join(";"),
      entry.rebranded ? "r" : "",
      entry.docs ? "d" : "",
    ].join("\u0001");
    if (seen.has(id)) return;
    seen.add(id);
    for (const key of anchorKeys(entry.match)) {
      const list = byKey.get(key) ?? [];
      list.push(entry);
      byKey.set(key, list);
    }
  };
  const variants = (
    text,
    product,
    kept,
    scope,
    explicit,
    rebranded,
    rule = null,
    docs = false,
    held = [],
  ) => {
    const base = { text, map: Array.from({ length: text.length }, (_, i) => i) };
    const squashed = collapsed(text);
    const cut = trimmed(squashed.text);
    const forms = [base, squashed, { text: cut.text, map: cut.map.map((i) => squashed.map[i]) }];
    for (const form of forms) {
      if (!/^Threads?$/u.test(form.text) && (form.text.length < 8 || !/\s/.test(form.text.trim())))
        continue;
      const position = new Map(form.map.map((original, index) => [original, index]));
      const move = (offsets) =>
        offsets.filter((offset) => position.has(offset)).map((offset) => position.get(offset));
      const entry = {
        scope,
        explicit,
        rebranded,
        rule,
        docs,
        match: lowered(form.text),
        product: move(product),
        kept: move(kept),
        held: held.map((span) => movedSpan(position, span)).filter(Boolean),
      };
      entry.escaped = escapedForm(form.text, entry.product, entry.kept, entry.held);
      add(entry);
    }
  };
  const replaces = [];
  const replaceIds = new Set();
  const replaceEntry = (text, to, scope, encode = true) => {
    const id = `${scope ?? "*"}\u0001${text}\u0001${to}`;
    if (replaceIds.has(id)) return;
    replaceIds.add(id);
    const encoded = encodeURIComponent(text);
    if (encode && encoded !== text) replaceEntry(encoded, encodeURIComponent(to), scope, false);
    const escaped = escapedRegex(text).text;
    replaces.push({
      scope,
      forms: [
        { match: lowered(text), length: text.length, to },
        { match: lowered(escaped), length: escaped.length, to: escapedRegex(to).text, regex: true },
      ],
    });
  };
  const templateKeys = new Map();
  const template = (parts, scope, rebranded) => {
    const forms = parts.map(({ text, product, kept, held = [] }) => ({
      match: lowered(text),
      product,
      kept,
      held,
      escaped: escapedForm(text, product, kept, held),
    }));
    const entry = {
      scope,
      rebranded,
      parts: forms.map(({ match, product, kept, held }) => ({ match, product, kept, held })),
      escaped: forms.map((form) => form.escaped),
    };
    const keys = new Set();
    for (const part of entry.parts) for (const key of anchorKeys(part.match)) keys.add(key);
    for (const key of keys) {
      const list = templateKeys.get(key) ?? [];
      list.push(entry);
      templateKeys.set(key, list);
    }
  };
  const index = {
    replacement: rules.replacement,
    byKey,
    templateKeys,
    replaces,
    learnTemplate(parts, scope = null) {
      template(
        parts.map(({ text, decisions }) => ({ text, ...marked(text, decisions) })),
        scope,
        true,
      );
    },
    keepTemplate(parts, scope = null) {
      template(
        parts.map(({ text }) => ({ text, product: [], kept: terminologyOffsets(text) })),
        scope,
        false,
      );
    },
    learn(text, decisions, scope = null) {
      const { product, kept, replaced, held } = marked(text, decisions);
      variants(text, product, kept, scope, false, true, null, false, held);
      // A replaced text reaches tests as a plain substring, so only a phrase
      // may: a two-letter override would rewrite every bb of those tests.
      for (const decision of replaced) {
        const from = text.slice(decision.index, decision.index + decision.length);
        if (followable(from)) replaceEntry(from, decision.to, scope);
      }
    },
    keep(text, scope = null, explicit = false, rule = null, docs = false) {
      variants(text, [], terminologyOffsets(text), scope, explicit, false, rule, docs);
    },
    used: rules.used,
  };
  for (const entry of rules.keep)
    if (entry.file === undefined)
      index.keep(entry.text.replaceAll("${…}", PLACEHOLDER), null, true, entry);
  return index;
}

// Decides each product or conversation word from the source strings the test shares text with.
// A source text and the test string are aligned on a bb they share; the overlap
// must read the same and, without surrounding whitespace, span two words and at
// least 8 characters, so a test can repeat a source text, quote part of it, or cut
// through a template value. When neither string contains the other, the overlap
// rests on where both happen to end and needs three words. Only sources of the test's package and its
// dependencies count (scope). Explicit rules win; then the longest overlap; then,
// for an overlap of three words or more, sources treated like the test's own
// package (renamed or left alone); then a source the test repeats in full, over
// one that merely contains the same characters (a label "bb update" beside a
// command line "bb updates app …"); a remaining tie keeps bb. A keep rule
// counts as used when the result without it would differ. A bb the rules
// would keep in the test itself (code, an npm package bin, an identifier, a bb
// cloud service) is never changed (veto). A bb no source speaks for, or only a
// doc the rebrand leaves alone (a README describes a command, it does not print
// it), becomes 1ma where the rules read a command in the test itself, as they
// do in the CLI that prints it (command). The relaxed mode, used only to flag suspicious
// negative assertions, accepts two-word partial overlaps, puts a
// renamed source the test repeats in full before the test's own kind, and lets
// a renamed source win a tie.
export function propagate(text, index, options = {}) {
  const {
    regex = false,
    scope = null,
    veto = null,
    command = null,
    home = null,
    keep = [],
    rebranded = true,
    relaxed = false,
    without = null,
  } = options;
  const haystack = lowered(text);
  const marks = terminologyOffsets(haystack);
  const evidence = new Map();
  const partialWords = relaxed ? 2 : 3;
  const rank = (found) => [
    found.explicit ? 1 : 0,
    found.length,
    relaxed && found.repeated && found.kind === "product" && found.rebranded ? 1 : 0,
    found.explicit || (found.words >= 3 && found.rebranded === rebranded) ? 1 : 0,
    found.repeated ? 1 : 0,
    (found.kind === "kept") !== relaxed ? 1 : 0,
  ];
  const consider = (offset, found) => {
    const current = evidence.get(offset);
    if (!current) {
      evidence.set(offset, found);
      return;
    }
    const [a, b] = [rank(found), rank(current)];
    const first = a.findIndex((value, position) => value !== b[position]);
    if (first !== -1 && a[first] > b[first]) evidence.set(offset, found);
  };
  for (const phrase of keep) {
    const needle = lowered(phrase);
    for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1))
      for (const offset of terminologyOffsets(needle))
        consider(at + offset, { length: needle.length, kind: "kept", explicit: true });
  }
  const replaces = [];
  const visible = (entry) => entry.scope === null || scope === null || scope.has(entry.scope);
  for (const [label, offsets] of options.fixtureLabels ?? []) {
    for (let at = text.indexOf(label); at >= 0; at = text.indexOf(label, at + label.length)) {
      if (/[\w./-]/u.test(text[at - 1] ?? "") || /[\w/-]/u.test(text[at + label.length] ?? ""))
        continue;
      for (const offset of offsets)
        consider(at + offset, {
          kind: "product",
          length: label.length,
          repeated: true,
          words: wordCount(label),
          rebranded,
        });
    }
  }
  const candidates = new Set();
  for (const key of anchorKeys(haystack))
    for (const entry of index.byKey.get(key) ?? [])
      if (visible(entry) && (without === null || entry.rule !== without)) candidates.add(entry);
  for (const entry of index.replaces) {
    if (!visible(entry)) continue;
    for (const form of entry.forms) {
      if (form.regex && !regex) continue;
      for (
        let at = haystack.indexOf(form.match);
        at !== -1;
        at = haystack.indexOf(form.match, at + 1)
      ) {
        const value = text.slice(at, at + form.length);
        const nounChange = form.match.replace(/\bthreads?\b/gu, (word) =>
          word.replace("thread", "task"),
        );
        const to =
          nounChange !== form.match && nounChange === lowered(form.to)
            ? value.replace(/\b([Tt])hread(s?)\b/gu, "$1ask$2")
            : form.to;
        replaces.push({ index: at, length: form.length, to });
      }
    }
  }
  for (const entry of candidates) {
    for (const form of regex ? [entry, entry.escaped] : [entry]) {
      const needle = form.match;
      const own = [
        ...form.product.map((offset) => [offset, "product"]),
        ...form.kept.map((offset) => [offset, "kept"]),
      ];
      const shifts = new Set();
      for (const mark of marks) for (const [offset] of own) shifts.add(mark - offset);
      for (const shift of shifts) {
        let start = Math.max(0, shift);
        let end = Math.min(haystack.length, shift + needle.length);
        if (entry.explicit && end - start !== needle.length) continue;
        if (haystack.slice(start, end) !== needle.slice(start - shift, end - shift)) continue;
        const whole = end - start === needle.length || end - start === haystack.length;
        const repeated = end - start === needle.length && end - start === haystack.length;
        while (start < end && /\s/u.test(haystack[start])) start += 1;
        while (end > start && /\s/u.test(haystack[end - 1])) end -= 1;
        const overlap = haystack.slice(start, end);
        if (!followable(overlap) && !(entry.match === haystack && /^Threads?$/u.test(text)))
          continue;
        const words = wordCount(overlap);
        if (!whole && words < partialWords) continue;
        for (const [offset, kind] of own) {
          const at = offset + shift;
          if (at < start || at + wordLength(haystack, at) > end) continue;
          if (kind === "kept" && heldOutside(form.held, offset, shift, start, end)) continue;
          consider(at, {
            length: overlap.length,
            words,
            kind,
            repeated,
            explicit: entry.explicit,
            rebranded: entry.rebranded,
            rule: entry.rule,
            docs: entry.docs,
          });
        }
      }
    }
  }
  const templates = new Set();
  for (const key of anchorKeys(haystack))
    for (const entry of index.templateKeys.get(key) ?? []) if (visible(entry)) templates.add(entry);
  for (const entry of templates)
    for (const parts of regex ? [entry.parts, entry.escaped] : [entry.parts])
      parts.forEach((part, at) => {
        for (const found of templateEvidence(
          haystack,
          marks,
          parts,
          at,
          partialWords,
          home !== null && entry.scope === home,
        ))
          consider(found.offset, { ...found, explicit: false, rebranded: entry.rebranded });
      });
  const chosen = [];
  for (const replace of replaces.toSorted((a, b) => a.index - b.index)) {
    if (chosen.some((other) => replace.index < other.index + other.length)) continue;
    const covered = [...evidence].some(
      ([offset, found]) =>
        found.explicit &&
        found.kind === "kept" &&
        replace.index <= offset &&
        offset < replace.index + replace.length,
    );
    if (!covered) chosen.push({ ...replace, kind: "replace" });
  }
  const decisions = [...chosen];
  for (const [offset, found] of evidence) {
    if (found.kind !== "product") continue;
    if (!marks.includes(offset)) continue;
    if (
      chosen.some((replace) => replace.index <= offset && offset < replace.index + replace.length)
    )
      continue;
    const word = text.slice(offset, offset + wordLength(text, offset));
    if (/^[Tt]hreads?$/u.test(word)) {
      const placeholder = [...text.matchAll(ID_PLACEHOLDER)].some(
        (match) => match.index + match[0].indexOf("thread") === offset,
      );
      if (/^(?:\\?\/|-[a-z])/u.test(text.slice(offset + word.length)) && !placeholder) continue;
      decisions.push({
        index: offset,
        length: word.length,
        kind: "replace",
        to: word.replace(/([Tt])hread/u, "$1ask"),
      });
    } else if (word.toLowerCase() === "bb" && !veto?.(text, offset)) {
      decisions.push({ index: offset, kind: "product" });
    }
  }
  if (command)
    for (const offset of occurrences(text))
      if (
        (!evidence.has(offset) || evidence.get(offset).docs) &&
        !chosen.some(
          (replace) => replace.index <= offset && offset < replace.index + replace.length,
        ) &&
        command(text, offset)
      )
        decisions.push({ index: offset, kind: "command" });
  if (options.taskCommand)
    for (const match of text.matchAll(/\b(bb|1ma)(\s+)thread\b/gu)) {
      const brand = match.index;
      const noun = brand + match[1].length + match[2].length;
      const probe = match[1] === "bb" ? text : text.slice(0, brand) + "bb" + text.slice(brand + 3);
      if (!command?.(probe, brand) || evidence.get(brand)?.explicit || evidence.get(noun)?.explicit)
        continue;
      const covered = (offset) =>
        decisions.some(
          (decision) =>
            decision.index <= offset && offset < decision.index + (decision.length ?? 2),
        );
      if (!covered(noun)) decisions.push({ index: noun, length: 6, kind: "replace", to: "task" });
      if (match[1] === "bb" && !covered(brand) && !veto?.(text, brand))
        decisions.push({ index: brand, kind: "command" });
    }
  const result = compose(text, decisions, index.replacement);
  if (without === null)
    for (const rule of new Set([...evidence.values()].map((found) => found.rule)))
      if (rule && propagate(text, index, { ...options, without: rule }).result !== result)
        index.used?.add(rule);
  return { result, decisions };
}

// A template part aligned on a bb of the test string, with the template parts
// around it found in order on either side: a placeholder may stand for any text,
// and the test string may start or end inside a part.
function templateEvidence(haystack, marks, parts, at, minWords, fill) {
  const part = parts[at];
  const own = [
    ...part.product.map((offset) => [offset, "product"]),
    ...part.kept.map((offset) => [offset, "kept"]),
  ];
  const found = [];
  if (own.length === 0) return found;
  // Count templates may interpolate the plural suffix or the following verb.
  if (at > 0 && /^\s+threads?\b/u.test(part.match)) {
    for (const [offset, kind] of own) {
      if (!/^threads?\b/u.test(part.match.slice(offset))) continue;
      if (kind === "kept" && part.held.some(([from, to]) => from <= offset && offset < to))
        continue;
      for (const match of haystack.matchAll(/(?<![\w:.])\d+\s+(threads?)\b/gu))
        found.push({
          offset: match.index + match[0].length - match[1].length,
          length: match[0].length,
          words: 2,
          kind,
        });
    }
  }
  if (
    parts.length === 2 &&
    at === 1 &&
    parts[0].match.trim() &&
    part.match.trim() &&
    haystack.startsWith(parts[0].match) &&
    haystack.endsWith(part.match) &&
    haystack.length > parts[0].match.length + part.match.length
  ) {
    for (const [offset, kind] of own)
      found.push({
        offset: haystack.length - part.match.length + offset,
        length: haystack.length,
        words: wordCount(haystack),
        kind,
      });
  }
  const shifts = new Set();
  for (const mark of marks) for (const [offset] of own) shifts.add(mark - offset);
  for (const shift of shifts) {
    const start = Math.max(0, shift);
    const end = Math.min(haystack.length, shift + part.match.length);
    if (start >= end) continue;
    if (haystack.slice(start, end) !== part.match.slice(start - shift, end - shift)) continue;
    if (
      fill &&
      at === 0 &&
      shift === 0 &&
      /^\s*thread:?\s+$/u.test(part.match) &&
      /^(?:thread[-_]|thr_|th_)[\w-]+(?:\s|$)/u.test(haystack.slice(end))
    ) {
      for (const offset of part.product)
        found.push({ offset, length: end, words: 2, kind: "product" });
    }
    const pieces = [core(haystack, start, end)];
    const covered = [[start, end]];
    let ends = 0;
    let left = shift;
    for (let index = at - 1; index >= 0 && left > 0; index -= 1) {
      const before = parts[index].match;
      if (before.length === 0) {
        if (fill && index === 0 && /^\S+$/u.test(haystack.slice(0, left).trim())) {
          covered.push([0, 0]);
          ends += 1;
        }
        continue;
      }
      const position = haystack.lastIndexOf(before, left - before.length);
      if (position !== -1 && position + before.length <= left) {
        pieces.push(core(before, 0, before.length));
        covered.push([position, position + before.length]);
        left = position;
        continue;
      }
      for (let size = Math.min(left, before.length - 1); size > 0; size -= 1)
        if (before.endsWith(haystack.slice(0, size))) {
          pieces.push(core(haystack, 0, size));
          covered.push([0, size]);
          break;
        }
      break;
    }
    let right = shift + part.match.length;
    for (let index = at + 1; index < parts.length && right < haystack.length; index += 1) {
      const after = parts[index].match;
      if (after.length === 0) {
        if (fill && index === parts.length - 1 && /^\S+$/u.test(haystack.slice(right).trim())) {
          covered.push([haystack.length, haystack.length]);
          ends += 1;
        }
        continue;
      }
      const position = haystack.indexOf(after, right);
      if (position !== -1) {
        pieces.push(core(after, 0, after.length));
        covered.push([position, position + after.length]);
        right = position + after.length;
        continue;
      }
      for (let size = Math.min(haystack.length - right, after.length - 1); size > 0; size -= 1)
        if (after.startsWith(haystack.slice(haystack.length - size))) {
          pieces.push(core(haystack, haystack.length - size, haystack.length));
          covered.push([haystack.length - size, haystack.length]);
          break;
        }
      break;
    }
    const context = pieces.filter((piece) => piece.length > 0);
    if (context.length + ends < 2) continue;
    const fixed = context.reduce((sum, piece) => sum + wordCount(piece), 0);
    if (ends > 0 && fixed < 2) continue;
    const span = fill ? (filledSpan(haystack, covered) ?? "") : "";
    const length = Math.max(
      span.length,
      context.reduce((sum, piece) => sum + piece.length, 0),
    );
    const words = Math.max(wordCount(span), fixed);
    if (length < 8) continue;
    if (words < minWords) continue;
    for (const [offset, kind] of own) {
      const position = offset + shift;
      if (kind === "kept" && heldOutside(part.held, offset, shift, start, end)) continue;
      if (position >= start && position + wordLength(haystack, position) <= end)
        found.push({ offset: position, length, words, kind });
    }
  }
  return found;
}

// The test text from the first matched template part to the last, when every
// value between them is one word: "bb scoped list" fills `bb ${…} list`, and a
// value at either end of the template runs to that end of the test text as one
// word ("bb plugin install docs" fills `bb plugin install ${…}`) when the
// template's own text has two words or more. Only a template of the test's own
// package fills it: from elsewhere, `bb ${…} list` would speak for any bb X list.
function filledSpan(haystack, covered) {
  const sorted = covered.toSorted((a, b) => a[0] - b[0]);
  for (let at = 1; at < sorted.length; at += 1)
    if (/\s/u.test(haystack.slice(sorted[at - 1][1], sorted[at][0]).trim())) return null;
  return core(haystack, sorted[0][0], Math.max(...sorted.map(([, end]) => end)));
}

// The top-level alternatives of a regular expression pattern: each is its own
// text ("Copy the command|Relaunch bb|Download").
export function alternatives(pattern) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "\\") {
      i += 1;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") inClass = true;
    else if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    else if (char === "|" && depth === 0) {
      parts.push({ start, text: pattern.slice(start, i) });
      start = i + 1;
    }
  }
  parts.push({ start, text: pattern.slice(start) });
  return parts;
}

// Lines of files the rebrand leaves alone (scripts, docs, skills): split where
// a script substitutes a value or a string starts or ends.
const SCRIPT_BREAK = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][\w]*|["'`]/u;
const TEXT_FILE = /\.(?:sh|bash|zsh|ps1|psm1|cmd|bat|md|mdx|txt|ya?ml|toml|html?)$/i;
const DOCS_FILE = /\.(?:md|mdx|txt)$/i;

export function keptPhrases(text) {
  const phrases = [];
  for (const line of text.split("\n")) {
    if (!PRODUCT_TEXT.test(line)) continue;
    for (const piece of line.split(SCRIPT_BREAK))
      if (PRODUCT_TEXT.test(piece) && /\s/.test(piece.trim())) phrases.push(piece);
  }
  return phrases;
}

// The workspace packages and what each depends on, so a test only follows the
// sources it can reach.
export function packageGraph(root, files) {
  const manifests = new Map();
  for (const file of files) {
    if (path.posix.basename(file) !== "package.json") continue;
    if (/\/(?:test|tests|__tests__|fixtures|__fixtures__)\//.test(file)) continue;
    try {
      manifests.set(
        path.posix.dirname(file),
        JSON.parse(readFileSync(path.join(root, file), "utf8")),
      );
    } catch {
      // not a manifest
    }
  }
  const directoryOf = new Map();
  for (const [directory, manifest] of manifests)
    if (typeof manifest.name === "string") directoryOf.set(manifest.name, directory);
  const direct = new Map();
  for (const [directory, manifest] of manifests) {
    const dependencies = new Set();
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ])
      for (const name of Object.keys(manifest[field] ?? {}))
        if (directoryOf.has(name) && directoryOf.get(name) !== directory)
          dependencies.add(directoryOf.get(name));
    direct.set(directory, dependencies);
  }
  const packageOf = (file) => {
    for (let directory = path.posix.dirname(file); ; directory = path.posix.dirname(directory)) {
      if (manifests.has(directory)) return directory;
      if (directory === "." || directory === "/") return ".";
    }
  };
  const scopes = new Map();
  const scopeOf = (file) => {
    const start = packageOf(file);
    if (scopes.has(start)) return scopes.get(start);
    const scope = new Set([start]);
    const queue = [start];
    while (queue.length > 0)
      for (const dependency of direct.get(queue.pop()) ?? [])
        if (!scope.has(dependency)) {
          scope.add(dependency);
          queue.push(dependency);
        }
    scopes.set(start, scope);
    return scope;
  };
  return { packageOf, scopeOf };
}

// Fenced examples distinguish commands, prose and code on each line.
function markdownEdits(file, text, rules, record, learn) {
  const edits = [];
  let fenced = false;
  let textFence = false;
  // A code span may go on past a line break, but not past the paragraph.
  let spanTicks = 0;
  let offset = 0;
  const lines = text.split("\n");
  for (const [position, line] of lines.entries()) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      textFence = fenced && /^\s*(?:```|~~~)(?:text|plaintext)\s*$/iu.test(line);
      spanTicks = 0;
    } else if (line.trim() === "") spanTicks = 0;
    else {
      if (PRODUCT_TEXT.test(line)) {
        const kind = fenced ? "code-block" : "jsx-text";
        const lead = !fenced && spanTicks !== 0 ? "`" : "";
        const prose = textFence || /^\s*(?:\/\/|\/\*\*?|\*) ?/u.test(line);
        const decided = rebrandString(
          lead + line,
          { kind, file, prose, followingLine: lines[position + 1] },
          rules,
        );
        const result = decided.result.slice(lead.length);
        const decisions = decided.decisions.map((decision) =>
          decision.index === undefined
            ? decision
            : { ...decision, index: decision.index - lead.length },
        );
        record(file, line, result, decisions);
        const previous = lines[position - 1]
          ?.trim()
          .split(/\b(?:bb|threads?)\b/iu)
          .at(-1)
          ?.trim();
        if (!fenced && previous && /^\s+\S/u.test(line) && result !== line) {
          const prefix = previous + " ";
          const leading = line.length - line.trimStart().length;
          learn(
            prefix + line.trimStart(),
            decisions
              .filter((d) => d.index >= leading)
              .map((d) => ({ ...d, index: prefix.length + d.index - leading })),
          );
        }
        if (result !== line) edits.push({ start: offset, end: offset + line.length, text: result });
      }
      if (!fenced)
        for (const [ticks] of line.matchAll(/`+/gu)) {
          if (spanTicks === 0) spanTicks = ticks.length;
          else if (spanTicks === ticks.length) spanTicks = 0;
        }
    }
    offset += line.length + 1;
  }
  return edits;
}

function manifestEdits(file, text, rules, record) {
  const manifest = JSON.parse(text).bb;
  if (!manifest) return [];
  const edits = [];
  for (const key of ["name", "description"]) {
    const value = manifest[key];
    if (typeof value !== "string") continue;
    const { result, decisions } = rebrandString(value, { kind: "jsx-text", file }, rules);
    record(file, value, result, decisions);
    if (result === value) continue;
    const needle = `${JSON.stringify(key)}: ${JSON.stringify(value)}`;
    const section = text.indexOf('"bb": {');
    const at = section === -1 ? -1 : text.indexOf(needle, section);
    if (at === -1) throw new Error(`${file}: cannot locate bb.${key}`);
    edits.push({
      start: at,
      end: at + needle.length,
      text: `${JSON.stringify(key)}: ${JSON.stringify(result)}`,
    });
  }
  return edits;
}

function firstWord(value) {
  return /^[a-z][a-z0-9-]*/.exec(value)?.[0];
}

function commandCall(expression) {
  let current = expression;
  while (
    current &&
    ts.isCallExpression(current) &&
    ts.isPropertyAccessExpression(current.expression)
  ) {
    const [argument] = current.arguments;
    if (current.expression.name.text === "command" && argument && ts.isStringLiteralLike(argument))
      return { receiver: current.expression.expression, name: firstWord(argument.text) };
    current = current.expression.expression;
  }
  return null;
}

export function collectVocabulary(root, files) {
  const tree = new Map();
  const add = (command, subcommand) => {
    if (!tree.has(command)) tree.set(command, new Set());
    if (subcommand) tree.get(command).add(subcommand);
  };
  const nestedKeys = (object, command) => {
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const key =
        ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
          ? property.name.text
          : null;
      if (key) add(command, key);
      const value = property.initializer;
      if (
        ts.isCallExpression(value) &&
        value.arguments[0] &&
        ts.isObjectLiteralExpression(value.arguments[0])
      )
        for (const inner of value.arguments[0].properties)
          if (
            ts.isPropertyAssignment(inner) &&
            ts.isIdentifier(inner.name) &&
            inner.name.text === "commands" &&
            ts.isObjectLiteralExpression(inner.initializer)
          )
            nestedKeys(inner.initializer, command);
    }
  };
  const unresolved = [];
  for (const file of files) {
    if (!SOURCE.test(file) || TEST_PATH.test(file)) continue;
    const text = readFileSync(path.join(root, file), "utf8");
    if (!text.includes(".command(") && !text.includes("defineCli(")) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const owners = new Map();
    const ownerOf = (receiver) => {
      if (!ts.isIdentifier(receiver)) return null;
      if (receiver.text === "program") return "";
      return owners.get(receiver.text) ?? null;
    };
    const visit = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const call = commandCall(node.initializer);
        if (call && call.name) {
          const owner = ownerOf(call.receiver);
          if (owner === "") owners.set(node.name.text, call.name);
          else if (owner) owners.set(node.name.text, owner);
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const [argument] = node.arguments;
        if (
          node.expression.name.text === "command" &&
          argument &&
          ts.isStringLiteralLike(argument)
        ) {
          const receiver = node.expression.expression;
          const owner = ownerOf(receiver);
          const name = firstWord(argument.text);
          if (owner === "" && name) add(name);
          else if (owner && name) add(owner, name);
          else if (owner === null && name) {
            const directory = /^apps\/cli\/src\/commands\/([a-z][a-z0-9-]*)\//.exec(file)?.[1];
            if (directory) unresolved.push([directory, name]);
            else if (ts.isIdentifier(receiver)) unresolved.push([receiver.text, name]);
          }
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "defineCli"
      ) {
        const [argument] = node.arguments;
        if (argument && ts.isObjectLiteralExpression(argument)) {
          let name = null;
          let commands = null;
          for (const property of argument.properties) {
            if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) continue;
            if (property.name.text === "name" && ts.isStringLiteralLike(property.initializer))
              name = property.initializer.text;
            if (
              property.name.text === "commands" &&
              ts.isObjectLiteralExpression(property.initializer)
            )
              commands = property.initializer;
          }
          if (name) {
            add(name);
            if (commands) nestedKeys(commands, name);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const [receiver, name] of unresolved) {
    const group = receiver === "thread" && tree.has("task") ? "task" : receiver;
    if (tree.has(group)) add(group, name);
  }
  return tree;
}

// A test that defines a CLI of its own (defineCli, cli.register) prints its
// commands as the CLI does, so their names count as commands in that test,
// even one named like a bb cloud service.
const LOCAL_CLI = /(?:defineCli|cli\.register)\(\s*\{\s*name:\s*["'`]([a-z][a-z0-9-]*)["'`]/gu;
function withLocalCommands(text, rules) {
  const names = new Set([...text.matchAll(LOCAL_CLI)].map((match) => match[1]));
  if (names.size === 0) return rules;
  const vocabulary = new Map(rules.vocabulary);
  for (const name of names) if (!vocabulary.has(name)) vocabulary.set(name, new Set());
  const cloudWords = rules.cloudWords.filter((word) => !names.has(word));
  return { ...rules, vocabulary, cloudWords };
}

export function walk(root, relative, skip, out) {
  for (const entry of readdirSync(path.join(root, relative), { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(root, child, skip, out);
    else if (entry.isFile()) out.push(child);
  }
}

function kindOf(file, rules) {
  if (SOURCE.test(file)) return "source";
  const { names, prefixes, segments } = rules.markdown;
  if (
    file.endsWith(".md") &&
    (names.includes(path.posix.basename(file)) ||
      prefixes.some((prefix) => file.startsWith(prefix)) ||
      segments.some((segment) => file.includes(segment)))
  )
    return "markdown";
  if (/^plugins\/[^/]+\/package\.json$/.test(file)) return "manifest";
  return null;
}

export function excluded(file, rules) {
  return (
    rules.exclude.some((prefix) => file.startsWith(prefix)) ||
    rules.excludeSegments.some((segment) => file.includes(segment))
  );
}

export function rebrandTree(root, rules, { write = false } = {}) {
  for (const entry of rules.testReplace)
    if (entry.replace.includes(ONE_MA_COMMIT))
      throw new Error(
        `${entry.file}: a testReplace rule expects ${ONE_MA_COMMIT}; prepare the tree with withOneMaCommit`,
      );
  const files = [];
  const skip = new Set(rules.skipDirectories);
  for (const top of rules.roots) {
    try {
      if (statSync(path.join(root, top)).isDirectory()) walk(root, top, skip, files);
    } catch {
      // a root bb does not have
    }
  }
  rules = { ...rules, vocabulary: collectVocabulary(root, files), used: new Set() };
  const inventory = new Map();
  const changed = [];
  const testsChanged = [];
  const counts = {
    product: 0,
    replace: 0,
    keep: 0,
    code: 0,
    command: 0,
    package: 0,
    cloud: 0,
    identifier: 0,
    link: 0,
    name: 0,
  };
  const record = (file, text, result, decisions) => {
    for (const decision of decisions) counts[decision.kind] += 1;
    if (decisions.length === 0) return;
    const key = JSON.stringify(result === text ? [text] : [text, result]);
    const sources = inventory.get(key) ?? new Set();
    sources.add(file);
    inventory.set(key, sources);
  };
  const rewrite = (file, edits, text, list) => {
    if (edits.length === 0) return text;
    let next = text;
    for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
      next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
    }
    list.push(file);
    if (write) writeFileSync(path.join(root, file), next);
    return next;
  };
  const index = createIndex(rules);
  const note = (scope) => (file, original, result, decisions) => {
    record(file, original, result, decisions);
    index.learn(original, decisions, scope);
    if (file.startsWith("packages/templates/src/templates/")) {
      const variables = [...original.matchAll(/\{\{\w+\}\}/gu)];
      if (variables.length === 0) return;
      const starts = [0, ...variables.map((variable) => variable.index + variable[0].length)];
      const ends = [...variables.map((variable) => variable.index), original.length];
      index.learnTemplate(
        starts.map((start, part) => ({
          text: original.slice(start, ends[part]),
          decisions: decisions
            .filter((decision) => decision.index >= start && decision.index < ends[part])
            .map((decision) => ({ ...decision, index: decision.index - start })),
        })),
        scope,
      );
    }
  };
  const graph = packageGraph(root, files);
  const shipped = (file) => !rules.notShipped.some((prefix) => file.startsWith(prefix));
  const sorted = files.toSorted();
  // A renamed plugin name changes wherever a string is exactly that name, in
  // code the rebrand otherwise leaves alone and in JSON too: those strings refer
  // to the plugin (first-party tables, "used by" lists) and must keep matching.
  const names = new Map();
  for (const file of sorted.filter((name) => kindOf(name, rules) === "manifest")) {
    if (excluded(file, rules) || !shipped(file)) continue;
    const value = JSON.parse(readFileSync(path.join(root, file), "utf8")).bb?.name;
    if (typeof value !== "string") continue;
    const { result } = rebrandString(value, { kind: "jsx-text", file }, rules);
    if (result !== value) names.set(value, result);
  }
  const named = (cooked) => {
    const to = names.get(cooked);
    if (to === undefined) return null;
    return { result: to, decisions: [{ index: 0, length: cooked.length, kind: "name", to }] };
  };
  for (const file of sorted.filter((name) => !TEST_PATH.test(name))) {
    const kind = kindOf(file, rules);
    const leftAlone = excluded(file, rules) || !shipped(file);
    if (!kind && !TEXT_FILE.test(file)) continue;
    const text = readFileSync(path.join(root, file), "utf8");
    if (!PRODUCT_TEXT.test(text)) continue;
    const scope = graph.packageOf(file);
    if (kind !== "source" && (leftAlone || !kind)) {
      const docs = DOCS_FILE.test(file);
      for (const phrase of keptPhrases(text)) index.keep(phrase, scope, false, null, docs);
      continue;
    }
    if (leftAlone) {
      const edits = literalEdits(file, text, {
        rules,
        record,
        decide: (cooked) =>
          named(cooked) ?? withRenames(cooked, { result: cooked, decisions: [] }, rules),
        learn: (cooked) => {
          if (/\s/.test(cooked.trim()) && !names.has(cooked)) index.keep(cooked, scope);
        },
        learnTemplate: (parts) => index.keepTemplate(parts, scope),
        wholeTemplates: true,
      });
      rewrite(file, edits, text, changed);
      continue;
    }
    const edits =
      kind === "source"
        ? literalEdits(file, text, {
            rules,
            record,
            learn: (cooked, decisions) => index.learn(cooked, decisions, scope),
            learnTemplate: (parts) => index.learnTemplate(parts, scope),
            decide: (cooked, context) => named(cooked) ?? rebrandString(cooked, context, rules),
            wholeTemplates: true,
          })
        : kind === "markdown"
          ? markdownEdits(file, text, rules, note(scope), (line, decisions) =>
              index.learn(line, decisions, scope),
            )
          : manifestEdits(file, text, rules, note(scope));
    rewrite(file, edits, text, changed);
  }
  for (const file of sorted.filter((name) => name.endsWith(".json"))) {
    const text = readFileSync(path.join(root, file), "utf8");
    let next = text;
    if (path.posix.basename(file) !== "package.json")
      for (const [from, to] of names) {
        const needle = JSON.stringify(from);
        if (!next.includes(needle)) continue;
        next = next.replaceAll(needle, JSON.stringify(to));
        if (!TEST_PATH.test(file)) record(file, from, to, [{ kind: "name" }]);
      }
    next = next.replace(/"(?:[^"\\\n]|\\.)*"/gu, (literal) => {
      const value = JSON.parse(literal);
      const cooked = renameDecisions(value, rules);
      if (cooked.length === 0) return literal;
      const raw = renameDecisions(literal, rules);
      if (raw.length !== cooked.length)
        throw new Error(`${file}: cannot rename inside the escaped string ${literal}`);
      const result = compose(literal, raw, rules.replacement);
      if (!TEST_PATH.test(file)) record(file, value, JSON.parse(result), cooked);
      return result;
    });
    if (next !== text) {
      (TEST_PATH.test(file) ? testsChanged : changed).push(file);
      if (write) writeFileSync(path.join(root, file), next);
    }
  }
  const testEdits = new Map(rules.testReplace.map((entry) => [entry.file, []]));
  for (const entry of rules.testReplace) testEdits.get(entry.file).push(entry);
  const testKeeps = new Map();
  for (const entry of rules.testKeep ?? [])
    testKeeps.set(entry.file, [...(testKeeps.get(entry.file) ?? []), entry.text]);
  const kept = new Set(["code", "package", "cloud", "identifier"]);
  const veto = (text, offset) => kept.has(decideOccurrence(text, offset, rules));
  const suspicious = [];
  for (const file of sorted.filter((name) => TEST_PATH.test(name) && SOURCE.test(name))) {
    let text = readFileSync(path.join(root, file), "utf8");
    if (!PRODUCT_TEXT.test(text) && !testEdits.has(file) && !testKeeps.has(file)) continue;
    const keep = testKeeps.get(file) ?? [];
    for (const phrase of keep)
      if (!text.includes(phrase))
        throw new Error(`${file}: testKeep "${phrase}" no longer matches; review it`);
    const scope = graph.scopeOf(file);
    const rebranded = !excluded(file, rules) && shipped(file);
    const own = withLocalCommands(text, rules);
    // A template part followed by a value reads on into it: "\\n  bb " before
    // ${path} is a command line, the same text alone is an input of one word.
    const commandIn = (continued) =>
      rebranded
        ? (literal, offset) => {
            const whole = continued ? literal + PLACEHOLDER : literal;
            return (
              /^\s+\S/u.test(whole.slice(offset + 2)) &&
              decideOccurrence(whole, offset, own) === "command"
            );
          }
        : null;
    const options = {
      scope,
      home: graph.packageOf(file),
      keep: rebranded && !file.startsWith("plugins/tasks/") ? keep : [...keep, "thread", "threads"],
      rebranded,
      veto: (literal, offset) => kept.has(decideOccurrence(literal, offset, own)),
      command: commandIn(false),
      taskCommand: rebranded && own.vocabulary.has("task"),
    };
    const continuedOptions = { ...options, command: commandIn(true) };
    const byAlternative = (pattern, more) => {
      const decisions = [];
      for (const { start, text: part } of alternatives(pattern))
        for (const decision of propagate(part, index, { ...options, regex: true, ...more })
          .decisions)
          decisions.push({ ...decision, index: decision.index + start });
      return { result: compose(pattern, decisions, rules.replacement), decisions };
    };
    // Text after an interpolation of known strings renders after each of them; it
    // follows the source only where every rendering agrees.
    const afterKnown = (cooked, values, chosen) => {
      const outcomes = values.map((value) => {
        const decisions = propagate(value + cooked, index, chosen)
          .decisions.filter((decision) => decision.index >= value.length)
          .map((decision) => ({ ...decision, index: decision.index - value.length }));
        return { result: compose(cooked, decisions, rules.replacement), decisions };
      });
      return outcomes.every((outcome) => outcome.result === outcomes[0].result)
        ? outcomes[0]
        : propagate(cooked, index, chosen);
    };
    // A rendered name can include a fixture title or label that followed a source.
    const fixtureLabels = new Map();
    literalEdits(file, text, {
      rules,
      decide: (literal, context) => {
        if (
          rebranded &&
          /\b[Tt]hreads?\b/u.test(literal) &&
          (/^(?:title|displayTitle|label|message)$/u.test(context.name ?? "") ||
            /^Threads?$/u.test(literal) ||
            /^[A-Z][\w-]*(?: [\w-]+)+$/u.test(literal))
        ) {
          const outcome = propagate(literal, index, options);
          const nouns = outcome.decisions.filter(
            (decision) =>
              decision.kind === "replace" &&
              /^[Tt]hreads?$/u.test(
                literal.slice(decision.index, decision.index + decision.length),
              ) &&
              /^tasks?$/iu.test(decision.to),
          );
          if (nouns.length && compose(literal, nouns, rules.replacement) === outcome.result)
            fixtureLabels.set(
              literal,
              nouns.map((decision) => decision.index),
            );
        }
        return { result: literal, decisions: [] };
      },
    });
    options.fixtureLabels = fixtureLabels;
    continuedOptions.fixtureLabels = fixtureLabels;
    const edits = literalEdits(file, text, {
      rules,
      decide: (cooked, context) => {
        const chosen = context.continued ? continuedOptions : options;
        return (
          named(cooked) ??
          withRenames(
            cooked,
            context.lead
              ? afterKnown(cooked, context.lead, chosen)
              : propagate(cooked, index, chosen),
            rules,
          )
        );
      },
      regexes: (pattern) => withRenames(pattern, byAlternative(pattern, {}), rules),
    });
    text = rewrite(file, edits, text, testsChanged);
    const rewritten = text;
    for (const entry of testEdits.get(file) ?? []) {
      if (entry.find === "")
        throw new Error(
          `${file}: a testReplace rule has an empty find; give it the text to change`,
        );
      if (!text.includes(entry.find))
        throw new Error(`${file}: testReplace "${entry.find}" no longer matches; review it`);
      text = text.replaceAll(entry.find, () => entry.replace);
      if (!testsChanged.includes(file)) testsChanged.push(file);
    }
    if (write && text !== rewritten) writeFileSync(path.join(root, file), text);
    // A negative assertion is checked on the text the test will run, by value:
    // a testReplace rule counts only by what it leaves there.
    const check = (literal, relaxed) => {
      if (relaxed.result !== literal)
        suspicious.push(
          `${file}: ${JSON.stringify(literal)} stays as is, but a renamed source suggests ${JSON.stringify(relaxed.result)}`,
        );
    };
    literalEdits(file, text, {
      rules,
      decide: (cooked, context) => {
        if (context.negative && !named(cooked))
          check(cooked, propagate(cooked, index, { ...options, relaxed: true }));
        return { result: cooked, decisions: [] };
      },
      regexes: (pattern, context) => {
        if (context.negative) check(pattern, byAlternative(pattern, { relaxed: true }));
        return { decisions: [] };
      },
    });
  }
  for (const file of [...testEdits.keys(), ...testKeeps.keys()])
    if (!files.includes(file)) throw new Error(`a test rule names a missing file: ${file}`);
  // Renamed directories move last: every edit above names files where bb has them.
  const moved = [];
  for (const { name, to, directories = [] } of rules.renames ?? [])
    for (const directory of directories) {
      if (path.posix.basename(directory) !== name)
        throw new Error(`a rename of ${name} names the directory ${directory}`);
      const target = path.posix.join(path.posix.dirname(directory), to);
      if (!files.some((file) => file.startsWith(`${directory}/`)))
        throw new Error(`a rename names a missing directory: ${directory}`);
      if (write) renameSync(path.join(root, directory), path.join(root, target));
      moved.push(directory, target);
    }
  // Build files outside the walked roots name the moved folders by their paths.
  for (const file of rules.renameFiles ?? []) {
    const full = path.join(root, file);
    if (!existsSync(full)) throw new Error(`a renameFiles entry names a missing file: ${file}`);
    const text = readFileSync(full, "utf8");
    if (renameDecisions(text, rules).length === 0)
      throw new Error(`${file} names no renamed name any more; update "renameFiles"`);
    const edits = [];
    let offset = 0;
    for (const line of text.split("\n")) {
      const decisions = renameDecisions(line, rules);
      if (decisions.length > 0) {
        const result = compose(line, decisions, rules.replacement);
        record(file, line, result, decisions);
        edits.push({ start: offset, end: offset + line.length, text: result });
      }
      offset += line.length + 1;
    }
    rewrite(file, edits, text, changed);
  }
  for (const kind of ["replace", "product", "keep"])
    for (const entry of rules[kind] ?? []) {
      if (entry.file === undefined) continue;
      if (!files.includes(entry.file))
        throw new Error(`a ${kind} rule names a missing file: ${entry.file}`);
      if (!rules.used.has(entry))
        throw new Error(`${entry.file}: ${kind} rule "${entry.text}" no longer matches; review it`);
    }
  if (suspicious.length > 0)
    throw new Error(
      `These negative assertions in bb's tests may check text the rebrand renamed, so they could pass without testing anything. Add a testReplace or testKeep entry with a reason for each:\n${suspicious.join("\n")}`,
    );
  const unmatched = ["replace", "product", "keep"].flatMap((kind) =>
    (rules[kind] ?? [])
      .filter((entry) => entry.file === undefined && !rules.used.has(entry))
      .map((entry) => ({ kind, text: entry.text })),
  );
  return {
    context: { index, graph, rules, veto },
    unmatched,
    inventory,
    changed: [...changed, ...testsChanged, ...moved],
    sourcesChanged: changed,
    moved,
    testsChanged,
    counts,
  };
}

// A rule without a file is checked against the whole of bb: when bb rewords or
// drops the text, the decision the rule recorded stops applying without a sign.
export function requireEveryRuleMatches(unmatched) {
  if (unmatched.length === 0) return;
  throw new Error(
    `These rules in desktop/rebrand/rules.json match nothing in bb any more. Find what bb says there now and move or remove each rule:\n${unmatched
      .map(({ kind, text }) => `${kind}: ${JSON.stringify(text)}`)
      .join("\n")}`,
  );
}

export function formatInventory(inventory) {
  const rows = [...inventory.keys()].toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `[\n${rows.join(",\n")}\n]\n`;
}

export function diffInventory(expected, actual) {
  const before = new Set(expected.split("\n"));
  const after = new Set(actual.split("\n"));
  const removed = [...before].filter((line) => !after.has(line) && line.length > 1);
  const added = [...after].filter((line) => !before.has(line) && line.length > 1);
  return { added, removed };
}

function main(argv) {
  const [command, tree] = argv;
  if (!["apply", "check", "update"].includes(command) || !tree) {
    throw new Error(
      "usage: node desktop/scripts/rebrand.mjs apply|check|update <prepared bb tree>",
    );
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: REBRAND_DIR, encoding: "utf8" });
  const rules = withOneMaCommit(loadRules(), head.stdout.trim());
  const lockPath = path.join(REBRAND_DIR, "inventory.json");
  const { inventory, changed, counts, unmatched } = rebrandTree(path.resolve(tree), rules, {
    write: command === "apply",
  });
  requireEveryRuleMatches(unmatched);
  const actual = formatInventory(inventory);
  if (command === "update") {
    writeFileSync(lockPath, actual);
    console.log(`wrote ${lockPath}: ${inventory.size} texts`);
    return;
  }
  const { added, removed } = diffInventory(readFileSync(lockPath, "utf8"), actual);
  if (added.length > 0 || removed.length > 0) {
    console.error(
      `bb strings differ from desktop/rebrand/inventory.json (${added.length} new or changed, ${removed.length} gone).`,
    );
    for (const line of removed.slice(0, 40)) console.error(`- ${line}`);
    for (const line of added.slice(0, 40)) console.error(`+ ${line}`);
    console.error("Review them, adjust desktop/rebrand/rules.json if needed, then run `update`.");
    process.exitCode = 1;
    return;
  }
  console.log(
    `rebrand ${command}: ${changed.length} files, ${counts.product} product mentions -> ${rules.replacement}, ${counts.replace} overrides, ${counts.command} commands, ${counts.name} name references; kept ${counts.package} npm package bins, ${counts.code} code spans, ${counts.cloud} bb cloud mentions, ${counts.identifier} identifiers, ${counts.keep} kept by rule, ${counts.link} links`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main(process.argv.slice(2));
}
