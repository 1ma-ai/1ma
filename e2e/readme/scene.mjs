// The invented work the README picture shows. The agents' answers are written
// here and played by agent.mjs; no real task, person or company is used.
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

export const BOTS = [
  {
    key: "assistant",
    name: "Chief of Staff",
    role: "Briefings and follow-ups",
    look: { shape: "hexagon", expression: "curious", color: "#3b93f0", motion: "still" },
  },
  {
    key: "legal",
    name: "Legal",
    role: "Contracts and claims",
    look: { shape: "squircle", expression: "neutral", color: "#7c6cf0", motion: "still" },
  },
  {
    key: "accountant",
    name: "Accountant",
    role: "Invoices and closings",
    look: { shape: "pebble", expression: "happy", color: "#3ecf8e", motion: "still" },
  },
  {
    key: "sales",
    name: "Sales",
    role: "Leads and proposals",
    look: { shape: "circle", expression: "curious", color: "#f08a24", motion: "still" },
  },
  {
    key: "marketing",
    name: "Marketing",
    role: "Ads and analytics",
    look: { shape: "droplet", expression: "surprised", color: "#e152b0", motion: "still" },
  },
];

export const DOCUMENT = "Supply agreement.html";

// `task` is how the scene finds the answer in the prompt it is sent.
export const TASKS = {
  prices: {
    project: "Procurement",
    provider: "claude",
    title: "Compare supplier prices",
    task: "Compare the prices of our five suppliers for the next quarter.",
    reply: "The comparison is ready.",
  },
  delivery: {
    parent: "prices",
    project: "Procurement",
    provider: "codex",
    title: "Delivery times by region",
    task: "Collect the delivery times by region.",
    hold: true,
  },
  agreement: {
    bot: "legal",
    project: "Procurement",
    provider: "claude",
    title: "Alder supply agreement",
    task: "Review the supply agreement with Alder from the buyer's side. Mark up the changes we should ask for.",
    steps: ["Read Supply agreement.docx", "Compare with our standard terms", `Write ${DOCUMENT}`],
    // Seconds after each step: the page says how long the agent worked.
    pause: 24,
    reply: [
      "The redline is ready. I suggest three changes.",
      "",
      "**4.1. Delivery date.** Alder can move the date only with your consent.",
      "",
      "**6.2. Late delivery.** Raise the penalty from 0.01% to 0.1% for each day.",
      "",
      "**9.1. Disputes.** Settle them in the buyer's courts, not the supplier's.",
      "",
      `[${DOCUMENT}](<./${DOCUMENT}>)`,
    ].join("\n"),
  },
  terms: {
    parent: "agreement",
    project: "Procurement",
    provider: "codex",
    title: "Check the payment terms",
    task: "Check the payment terms against our last three supply agreements.",
    hold: true,
  },
  report: {
    project: "Sales",
    provider: "claude",
    title: "Weekly sales report",
    task: "Prepare the weekly sales report.",
    reply: "The report is ready.",
  },
  unanswered: {
    project: "Sales",
    provider: "codex",
    title: "Orders without a reply",
    task: "Find the orders nobody has answered yet.",
    hold: true,
  },
  invoices: {
    bot: "accountant",
    project: "Sales",
    provider: "claude",
    title: "Overdue invoices",
    task: "Who still owes us for May? Get the reminders ready.",
    steps: ["Read invoices.csv", "Match payments"],
    reply: [
      "Three clients are late, **$18,400** in total:",
      "",
      "- **Birch Studio**: $9,200, 12 days",
      "- **Harbor Foods**: $6,100, 8 days",
      "- **Lumen Dental**: $3,100, 5 days",
      "",
      "The reminders are written.",
      // The page holds back an unfinished last line while the agent works.
      "",
      "",
    ].join("\n"),
    ask: "Send 3 reminders",
  },
  landing: {
    project: "Website",
    provider: "claude",
    title: "New pricing page",
    task: "Build the new pricing page.",
    hold: true,
  },
  tests: {
    project: "Website",
    provider: "codex",
    title: "Fix the checkout tests",
    task: "Fix the checkout tests.",
    reply: "All tests pass.",
  },
};
export const PROJECTS = ["Procurement", "Sales", "Website"];

export const DOCUMENT_HTML = `<!doctype html>
<html lang="en"><meta charset="utf-8"><title>Supply agreement</title>
<style>
:root{color-scheme:light dark}
body{margin:0;padding:28px 30px;font:14px/1.62 Inter,ui-sans-serif,system-ui,sans-serif;color:light-dark(#2a2a2c,#c9c9cd);background:transparent}
h1{font-size:20px;line-height:1.3;margin:0 0 8px;color:light-dark(#111,#f1f1f3)}
.meta{display:flex;justify-content:space-between;font-size:12px;opacity:.62;margin-bottom:22px}
p{margin:0 0 13px}b{color:light-dark(#111,#ececef)}
del{color:light-dark(#c4323a,#f2777c)}ins{color:light-dark(#157f4b,#58c98f);text-decoration:none}
</style>
<h1>Supply Agreement No. 14</h1>
<div class="meta"><span>Version 2 · redline by Legal</span><span>June 2, 2026</span></div>
<p>Supplier: Alder Supply Ltd.<br>Buyer: Vector Goods Inc.</p>
<p><b>1. Subject.</b> The Supplier delivers the goods listed in Schedule 1 to the Buyer.</p>
<p><b>2. Payment.</b> The Buyer pays for the goods within five business days of delivery.</p>
<p><b>3. Acceptance.</b> The parties sign a delivery note when the goods are handed over.</p>
<p><b>4. Delivery</b><br>4.1. The Supplier may change the delivery date <del>at its own discretion</del> <ins>with the Buyer's written consent</ins>.</p>
<p><b>5. Quality.</b> The goods must meet the requirements of the specification.</p>
<p><b>6. Liability</b><br>6.1. If delivery is late, the Supplier pays the Buyer a penalty on the value of the goods not delivered.</p>
<p>6.2. The penalty for late delivery is <del>0.01%</del> <ins>0.1%</ins> per day.</p>
<p><b>7. Notices.</b> The parties send notices by email.</p>
<p><b>8. Term.</b> The agreement stays in force until both parties have met their obligations.</p>
<p><b>9. Disputes</b><br>9.1. Disputes are settled by the courts at the place of the <del>Supplier</del> <ins>Buyer</ins>.</p>
</html>
`;
