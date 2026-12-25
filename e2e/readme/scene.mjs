// The invented work the README pictures show, in the language given on the command
// line. The agents' answers are written in scene.<language>.mjs and played by
// agent.mjs; no real task, person or company is used.
export const LANGUAGE = process.argv[2] === "ru" ? "ru" : "en";

const work = await import(`./scene.${LANGUAGE}.mjs`);
export const { DOCUMENT, PROJECTS, TASKS } = work;

export const MODEL = {
  id: "claude-opus-5-6",
  model: "claude-opus-5-6",
  displayName: "Opus 5.6",
  description: "For complex work and everyday tasks",
  reasoningDiscovery: "known",
  supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({
    reasoningEffort,
    description: `${reasoningEffort} reasoning effort`,
  })),
  defaultReasoningEffort: "high",
  isDefault: true,
};

export const PROVIDERS = {
  claude: "claude-code",
  codex: "codex",
};

const LOOKS = {
  assistant: { shape: "hexagon", expression: "curious", color: "#3b93f0", motion: "still" },
  legal: { shape: "squircle", expression: "neutral", color: "#7c6cf0", motion: "still" },
  accountant: { shape: "pebble", expression: "happy", color: "#3ecf8e", motion: "still" },
  sales: { shape: "circle", expression: "curious", color: "#f08a24", motion: "still" },
  marketing: { shape: "droplet", expression: "surprised", color: "#e152b0", motion: "still" },
};

export const BOTS = Object.entries(work.BOTS).map(([key, bot]) => ({
  key,
  ...bot,
  look: LOOKS[key],
}));

export const DOCUMENT_HTML = `<!doctype html>
<html lang="${LANGUAGE}"><meta charset="utf-8"><title>${DOCUMENT}</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:28px 30px;font:14px/1.62 Inter,ui-sans-serif,system-ui,sans-serif;color:light-dark(#2a2a2c,#c9c9cd);background:transparent}
h1{font-size:20px;line-height:1.3;margin:0 0 8px;color:light-dark(#111,#f1f1f3)}
.meta{display:flex;justify-content:space-between;font-size:12px;opacity:.62;margin-bottom:22px}
p{margin:0 0 13px}b{color:light-dark(#111,#ececef)}
del{color:light-dark(#c4323a,#f2777c)}ins{color:light-dark(#157f4b,#58c98f);text-decoration:none}
</style>
${work.DOCUMENT_BODY}
</html>
`;
